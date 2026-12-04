import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { GLOBAL_CONFIG } from './types.ts';

const PING_GAP_MS = 50;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export interface ParsedTestUrl {
  scheme: 'http' | 'https';
  host: string;
  path: string;
}

export interface PingConfig {
  tlsPort: number;
  httpPort: number;
  host: string;
  scheme: 'http' | 'https';
  path: string;
  timeoutMs: number;
  coloFilter: string[] | null;
}

export interface PingOptions {
  pingTimes?: number;
  gapMs?: number;
  failFast?: boolean;
  timeoutMs?: number;
}

export interface PingResultDetail {
  ip: string;
  port: number;
  delay: number;
  colo: string | null;
  successCount: number;
  probeCount: number;
  coloMismatch: boolean;
}

export function parseTestUrl(rawUrl: string): ParsedTestUrl | null {
  try {
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    const scheme = parsed.protocol === 'https:' ? 'https' : 'http';
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    return { scheme, host: parsed.hostname, path };
  } catch {
    return null;
  }
}

function extractColo(headers: http.IncomingHttpHeaders): string | null {
  const cfRay = headers['cf-ray'];
  const val = Array.isArray(cfRay) ? cfRay[0] : cfRay;
  if (!val) return null;
  const idx = val.lastIndexOf('-');
  if (idx < 0 || idx === val.length - 1) return null;
  return val.slice(idx + 1).trim();
}

function singlePing(
  ip: string,
  port: number,
  config: PingConfig,
  timeoutOverrideMs?: number,
  signal?: AbortSignal,
): Promise<{ delay: number; colo: string | null } | null> {
  if (signal?.aborted) return Promise.resolve(null);

  const timeoutMs = timeoutOverrideMs ?? config.timeoutMs;
  return new Promise((resolve) => {
    let settled = false;
    const start = performance.now();

    const finish = (res: { delay: number; colo: string | null } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };

    const reqOptions: https.RequestOptions = {
      host: ip,
      port,
      path: config.path,
      method: 'HEAD',
      headers: {
        Host: config.host,
        'User-Agent': USER_AGENT,
        Connection: 'close',
      },
      agent: false,
      timeout: timeoutMs,
      ...(config.scheme === 'https'
        ? {
            servername: config.host,
            rejectUnauthorized: false,
          }
        : {}),
    };

    const req =
      config.scheme === 'https'
        ? https.request(reqOptions, (res) => {
            const delay = performance.now() - start;
            const colo = extractColo(res.headers);
            res.resume();
            res.destroy();
            finish({ delay, colo });
          })
        : http.request(reqOptions, (res) => {
            const delay = performance.now() - start;
            const colo = extractColo(res.headers);
            res.resume();
            res.destroy();
            finish({ delay, colo });
          });

    const onAbort = () => {
      req.destroy();
      finish(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });

    req.on('error', () => {
      finish(null);
    });

    req.end();
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function httpPingMulti(
  ip: string,
  config: PingConfig,
  signal?: AbortSignal,
  options?: PingOptions,
): Promise<PingResultDetail | null> {
  const port = config.scheme === 'https' ? config.tlsPort : config.httpPort;
  const probeCount = options?.pingTimes ?? GLOBAL_CONFIG.pingTimes;
  const gapMs = options?.gapMs ?? PING_GAP_MS;
  const failFast = options?.failFast ?? false;
  const timeoutMs = options?.timeoutMs ?? config.timeoutMs;

  let totalDelay = 0;
  let successCount = 0;
  let colo: string | null = null;
  let coloMismatch = false;

  for (let i = 0; i < probeCount; i++) {
    if (signal?.aborted || coloMismatch) break;

    const res = await singlePing(ip, port, config, timeoutMs, signal);
    if (signal?.aborted) return null;

    if (res) {
      totalDelay += res.delay;
      successCount += 1;

      if (colo === null) {
        if (config.coloFilter && config.coloFilter.length > 0) {
          if (res.colo) {
            const dcLower = res.colo.toLowerCase();
            if (!config.coloFilter.some((f) => f.toLowerCase() === dcLower)) {
              coloMismatch = true;
            }
          } else {
            coloMismatch = true;
          }
        }
        colo = res.colo;
      }

      if (!coloMismatch && i + 1 < probeCount) {
        await sleep(gapMs, signal);
      }
    } else if (failFast) {
      return null;
    }
  }

  if (successCount === 0) return null;

  return {
    ip,
    port,
    delay: totalDelay / successCount,
    colo,
    successCount,
    probeCount,
    coloMismatch,
  };
}

export function httpPingFast(
  ip: string,
  config: PingConfig,
  delayLimit: number,
  signal?: AbortSignal,
  singleProbe = false,
): Promise<PingResultDetail | null> {
  const minForScheme = config.scheme === 'https'
    ? Math.max(1800, delayLimit * 3 + 500)
    : Math.max(1200, delayLimit * 2 + 400);
  const fastTimeoutMs = Math.min(Math.max(config.timeoutMs, minForScheme), 4000);
  return httpPingMulti(ip, config, signal, {
    pingTimes: singleProbe ? 1 : 2,
    gapMs: 30,
    failFast: true,
    timeoutMs: fastTimeoutMs,
  });
}
