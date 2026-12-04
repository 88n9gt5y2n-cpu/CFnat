import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { performance } from 'node:perf_hooks';

const SITE_TEST_TIMEOUT_MS = 5000;
const MAX_PREVIEW_BYTES = 16 * 1024;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export interface SiteTestResult {
  success: boolean;
  url: string;
  ip: string;
  port: number;
  statusCode: number | null;
  statusMessage: string | null;
  latencyMs: number | null;
  colo: string | null;
  server: string | null;
  contentType: string | null;
  headers: Record<string, string>;
  bodyPreview: string;
  error?: string;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const ver = net.isIP(ip);
  if (ver === 4) return isPrivateOrReservedIpv4(ip);
  if (ver === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) {
      return true;
    }
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIpv4(lower.slice(7));
    }
    return false;
  }
  return true;
}

export function validatePublicSiteUrl(
  rawUrl: string,
): { ok: true; parsed: URL } | { ok: false; error: string } {
  try {
    const trimmed = rawUrl.trim();
    if (!trimmed) return { ok: false, error: '请输入网站地址' };
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '仅支持 http:// 或 https:// 协议' };
    }
    const host = parsed.hostname.toLowerCase();
    if (!host) return { ok: false, error: '网站地址缺少主机名' };
    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return { ok: false, error: '不允许访问本地或内网地址' };
    }
    if (net.isIP(host) !== 0 && isPrivateOrReservedIp(host)) {
      return { ok: false, error: '不允许访问私有或保留 IP 地址' };
    }
    return { ok: true, parsed };
  } catch {
    return { ok: false, error: '网站地址格式无效' };
  }
}

export function validatePublicIp(ip: string): boolean {
  const trimmed = ip.trim();
  if (net.isIP(trimmed) === 0) return false;
  return !isPrivateOrReservedIp(trimmed);
}

function extractColo(headers: http.IncomingHttpHeaders): string | null {
  const cfRay = headers['cf-ray'];
  const val = Array.isArray(cfRay) ? cfRay[0] : cfRay;
  if (!val) return null;
  const idx = val.lastIndexOf('-');
  if (idx < 0 || idx === val.length - 1) return null;
  return val.slice(idx + 1).trim();
}

export function testWebsiteThroughIp(
  parsedUrl: URL,
  targetIp: string,
  portOverride?: number,
): Promise<SiteTestResult> {
  const isHttps = parsedUrl.protocol === 'https:';
  const explicitPort = parsedUrl.port ? Number(parsedUrl.port) : null;
  const port = explicitPort ?? portOverride ?? (isHttps ? 443 : 80);
  const pathWithQuery = `${parsedUrl.pathname || '/'}${parsedUrl.search || ''}`;

  return new Promise((resolve) => {
    let settled = false;
    const start = performance.now();

    const finish = (result: SiteTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const reqOptions: https.RequestOptions = {
      host: targetIp,
      port,
      path: pathWithQuery,
      method: 'GET',
      headers: {
        Host: parsedUrl.host,
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/json,text/plain,*/*',
        'Accept-Encoding': 'identity',
        Connection: 'close',
      },
      agent: false,
      timeout: SITE_TEST_TIMEOUT_MS,
      ...(isHttps
        ? {
            servername: parsedUrl.hostname,
            rejectUnauthorized: false,
          }
        : {}),
    };

    const handleResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer) => {
        if (totalBytes < MAX_PREVIEW_BYTES) {
          const remaining = MAX_PREVIEW_BYTES - totalBytes;
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += chunk.length;
        } else {
          res.destroy();
        }
      });

      const done = () => {
        const latencyMs = Math.round(performance.now() - start);
        const flatHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined) {
            flatHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
          }
        }
        const rawBody = Buffer.concat(chunks).toString('utf-8');
        const bodyPreview =
          totalBytes > MAX_PREVIEW_BYTES ? `${rawBody}\n...(内容已截断)` : rawBody;

        finish({
          success: true,
          url: parsedUrl.toString(),
          ip: targetIp,
          port,
          statusCode: res.statusCode ?? null,
          statusMessage: res.statusMessage ?? null,
          latencyMs,
          colo: extractColo(res.headers),
          server: flatHeaders['server'] ?? null,
          contentType: flatHeaders['content-type'] ?? null,
          headers: flatHeaders,
          bodyPreview,
        });
      };

      res.on('end', done);
      res.on('close', done);
    };

    const req = isHttps
      ? https.request(reqOptions, handleResponse)
      : http.request(reqOptions, handleResponse);

    const timer = setTimeout(() => {
      req.destroy();
      finish({
        success: false,
        url: parsedUrl.toString(),
        ip: targetIp,
        port,
        statusCode: null,
        statusMessage: null,
        latencyMs: null,
        colo: null,
        server: null,
        contentType: null,
        headers: {},
        bodyPreview: '',
        error: '请求超时 (5000ms)',
      });
    }, SITE_TEST_TIMEOUT_MS);

    req.on('timeout', () => {
      req.destroy();
    });

    req.on('error', (err) => {
      finish({
        success: false,
        url: parsedUrl.toString(),
        ip: targetIp,
        port,
        statusCode: null,
        statusMessage: null,
        latencyMs: null,
        colo: null,
        server: null,
        contentType: null,
        headers: {},
        bodyPreview: '',
        error: err.message,
      });
    });

    req.end();
  });
}
