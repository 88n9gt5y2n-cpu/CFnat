import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SERVICE_CONFIG,
  GLOBAL_CONFIG,
} from './types.ts';
import type { ServiceConfig, StartRequest, StatusInfo } from './types.ts';
import { IpPool } from './ip.ts';
import { httpPingFast, parseTestUrl } from './httping.ts';
import type { PingConfig } from './httping.ts';
import { LoadBalancer } from './loadbalancer.ts';
import { ForwardServer, parseSocketAddr } from './forward.ts';
import { clearLogs, pushLog, resetStartTime } from './log.ts';

const CONFIG_FILE_PATH = path.join(process.cwd(), '.cfnat-config.json');

function loadPersistedConfig(): ServiceConfig {
  try {
    if (!fs.existsSync(CONFIG_FILE_PATH)) return { ...DEFAULT_SERVICE_CONFIG };
    const raw = fs.readFileSync(CONFIG_FILE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ServiceConfig>;
    return {
      ip_file: typeof parsed.ip_file === 'string' ? parsed.ip_file : DEFAULT_SERVICE_CONFIG.ip_file,
      http: typeof parsed.http === 'string' ? parsed.http : DEFAULT_SERVICE_CONFIG.http,
      delay_limit:
        typeof parsed.delay_limit === 'number'
          ? clamp(Math.round(parsed.delay_limit), 1, 2000)
          : DEFAULT_SERVICE_CONFIG.delay_limit,
      tlr:
        typeof parsed.tlr === 'number'
          ? clamp(parsed.tlr, 0.0, 1.0)
          : DEFAULT_SERVICE_CONFIG.tlr,
      ips:
        typeof parsed.ips === 'number'
          ? clamp(Math.round(parsed.ips), 1, 128)
          : DEFAULT_SERVICE_CONFIG.ips,
      threads:
        typeof parsed.threads === 'number'
          ? clamp(Math.round(parsed.threads), 1, 1024)
          : DEFAULT_SERVICE_CONFIG.threads,
      tls_port:
        typeof parsed.tls_port === 'number'
          ? Math.round(parsed.tls_port)
          : DEFAULT_SERVICE_CONFIG.tls_port,
      http_port:
        typeof parsed.http_port === 'number'
          ? Math.round(parsed.http_port)
          : DEFAULT_SERVICE_CONFIG.http_port,
      colo: Array.isArray(parsed.colo)
        ? parsed.colo.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        : null,
      addr: typeof parsed.addr === 'string' ? parsed.addr : DEFAULT_SERVICE_CONFIG.addr,
      max_sticky_slots:
        typeof parsed.max_sticky_slots === 'number'
          ? clamp(Math.round(parsed.max_sticky_slots), 1, 32)
          : DEFAULT_SERVICE_CONFIG.max_sticky_slots,
    };
  } catch {
    return { ...DEFAULT_SERVICE_CONFIG };
  }
}

function savePersistedConfig(cfg: ServiceConfig): void {
  try {
    fs.writeFileSync(CONFIG_FILE_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
  } catch {
    // ignore write errors
  }
}

type ServicePhase = 'stopped' | 'starting' | 'running' | 'stopping';

interface RunningInstance {
  abortController: AbortController;
  lb: LoadBalancer;
  forwardServer: ForwardServer;
  startTimeMs: number;
  scanPaused: boolean;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function emptyStatus(): StatusInfo {
  return {
    running: false,
    scan_paused: false,
    uptime_secs: 0,
    health_check_interval: Math.floor(GLOBAL_CONFIG.healthCheckIntervalMs / 1000),
    next_health_check: 0,
    primary_count: 0,
    primary_target: 0,
    backup_count: 0,
    backup_target: 0,
    primary_ips: [],
    backup_ips: [],
    sticky_ips: [],
  };
}

export class ServiceState {
  private phase: ServicePhase = 'stopped';
  private instance: RunningInstance | null = null;
  private config: ServiceConfig = loadPersistedConfig();
  private resumeResolvers: Array<() => void> = [];
  private statusListeners = new Set<() => void>();

  onStatusChange(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private notifyStatusChange(): void {
    for (const listener of this.statusListeners) {
      listener();
    }
  }

  getConfig(): ServiceConfig {
    return {
      ...this.config,
      colo: this.config.colo ? [...this.config.colo] : null,
    };
  }

  applyOverrides(req: StartRequest): void {
    if (typeof req.ip_file === 'string') this.config.ip_file = req.ip_file;
    if (typeof req.http === 'string') this.config.http = req.http;
    if (typeof req.delay_limit === 'number' && Number.isFinite(req.delay_limit)) {
      this.config.delay_limit = clamp(Math.round(req.delay_limit), 1, 2000);
    }
    if (typeof req.tlr === 'number' && Number.isFinite(req.tlr)) {
      this.config.tlr = clamp(req.tlr, 0.0, 1.0);
    }
    if (typeof req.ips === 'number' && Number.isFinite(req.ips)) {
      this.config.ips = clamp(Math.round(req.ips), 1, 128);
    }
    if (typeof req.threads === 'number' && Number.isFinite(req.threads)) {
      this.config.threads = clamp(Math.round(req.threads), 1, 1024);
    }
    if (typeof req.tls_port === 'number' && Number.isFinite(req.tls_port)) {
      this.config.tls_port = Math.round(req.tls_port);
    }
    if (typeof req.http_port === 'number' && Number.isFinite(req.http_port)) {
      this.config.http_port = Math.round(req.http_port);
    }
    if (req.colo !== undefined) {
      if (Array.isArray(req.colo)) {
        const cleaned = req.colo.map((c) => c.trim()).filter(Boolean);
        this.config.colo = cleaned.length > 0 ? cleaned : null;
      } else {
        this.config.colo = null;
      }
    } else if (!('colo' in req)) {
      // keep existing if omitted; if explicitly empty array passed, handled above
    }
    if (typeof req.addr === 'string') this.config.addr = req.addr;
    if (typeof req.max_sticky_slots === 'number' && Number.isFinite(req.max_sticky_slots)) {
      this.config.max_sticky_slots = clamp(Math.round(req.max_sticky_slots), 1, 32);
    }
  }

  private validateConfig(cfg: ServiceConfig): string | null {
    if (cfg.tls_port < 1 || cfg.tls_port > 65535 || cfg.http_port < 1 || cfg.http_port > 65535) {
      return `端口必须为 1..=65535（tls_port=${cfg.tls_port}, http_port=${cfg.http_port}）`;
    }
    if (!parseTestUrl(cfg.http)) {
      return `测速地址无效（需包含 scheme 与 host）: ${cfg.http}`;
    }
    if (!parseSocketAddr(cfg.addr)) {
      return `本地服务地址无效: ${cfg.addr}`;
    }
    return null;
  }

  buildFullStatus(): StatusInfo {
    if (this.phase !== 'running' || !this.instance) {
      return emptyStatus();
    }
    if (this.instance.forwardServer.fault !== null) {
      return emptyStatus();
    }
    return this.instance.lb.toStatusInfo(
      this.instance.startTimeMs,
      this.instance.scanPaused,
    );
  }

  setScanPaused(paused: boolean): { success: boolean; paused: boolean; message: string } {
    if (this.phase !== 'running' || !this.instance) {
      return { success: false, paused: false, message: '服务未运行' };
    }
    if (this.instance.scanPaused === paused) {
      return {
        success: true,
        paused,
        message: paused ? '优选已处于暂停状态' : '优选已在运行中',
      };
    }
    this.instance.scanPaused = paused;
    if (paused) {
      pushLog('INFO', '优选 IP 扫描已暂停，当前优选节点继续保持转发');
    } else {
      pushLog('INFO', '已恢复优选 IP 扫描');
      this.notifyResume();
    }
    this.notifyStatusChange();
    return {
      success: true,
      paused,
      message: paused ? '优选已暂停' : '优选已恢复',
    };
  }

  private notifyResume(): void {
    const resolvers = this.resumeResolvers.splice(0);
    for (const r of resolvers) r();
  }

  private waitForResumeOrTimeout(signal: AbortSignal, timeoutMs: number): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      signal.addEventListener('abort', done, { once: true });
      this.resumeResolvers.push(done);
    });
  }

  async startWithIps(req: StartRequest): Promise<{ success: boolean; message: string }> {
    if (this.phase === 'starting') return { success: false, message: '服务正在启动' };
    if (this.phase === 'running') return { success: false, message: '服务已在运行' };
    if (this.phase === 'stopping') return { success: false, message: '服务正在停止' };

    this.phase = 'starting';
    try {
      // Allow clearing colo when user clears the input and sends colo: []
      this.applyOverrides(req);
      const cfg = this.getConfig();
      const validationErr = this.validateConfig(cfg);
      if (validationErr) {
        this.phase = 'stopped';
        return { success: false, message: validationErr };
      }

      const allIps: string[] = [];
      const ipFile = req.ip_file?.trim();
      if (ipFile) {
        try {
          if (fs.existsSync(ipFile) && fs.statSync(ipFile).isFile()) {
            const content = fs.readFileSync(ipFile, 'utf-8');
            for (const line of content.split(/\r?\n/)) {
              const trimmed = line.trim();
              if (trimmed) allIps.push(trimmed);
            }
          }
        } catch (err) {
          pushLog('WARN', `IP 文件打开失败: ${ipFile} (${err instanceof Error ? err.message : String(err)})`);
        }
      }

      if (Array.isArray(req.ip_content) && req.ip_content.length > 0) {
        for (const line of req.ip_content) {
          const trimmed = line.trim();
          if (trimmed) allIps.push(trimmed);
        }
      }

      let ipPool = new IpPool(allIps);
      if (ipPool.totalCount() === 0) {
        if (ipFile && !req.ip_content?.length) {
          // Fallback: if user didn't upload file bytes and file doesn't exist on disk, check default cfg.ip_file only when ip_file wasn't explicitly set
          this.phase = 'stopped';
          return { success: false, message: `IP 文件 ${ipFile} 未提供有效 IP` };
        }
        if (req.ip_content && req.ip_content.length > 0) {
          this.phase = 'stopped';
          return { success: false, message: '填入的 IP 中没有有效条目' };
        }
        ipPool = IpPool.fromFile(cfg.ip_file);
        if (ipPool.totalCount() === 0) {
          this.phase = 'stopped';
          return { success: false, message: '未找到有效的 IP（请上传测速文件或展开手动输入 IP/CIDR）' };
        }
      }

      const parsedUrl = parseTestUrl(cfg.http)!;
      const pingConfig: PingConfig = {
        tlsPort: cfg.tls_port,
        httpPort: cfg.http_port,
        host: parsedUrl.host,
        scheme: parsedUrl.scheme,
        path: parsedUrl.path,
        timeoutMs: GLOBAL_CONFIG.requestTimeoutMs,
        coloFilter: cfg.colo,
      };

      const cooldownUntil = new Map<string, number>();
      const markCooldown = (ip: string, ms: number) => {
        const now = Date.now();
        if (cooldownUntil.size >= 2000) {
          for (const [k, exp] of cooldownUntil) {
            if (exp <= now) cooldownUntil.delete(k);
          }
          if (cooldownUntil.size >= 2000) {
            cooldownUntil.clear();
          }
        }
        cooldownUntil.set(ip, now + ms);
      };

      const lb = new LoadBalancer({
        primaryTarget: cfg.ips,
        delayThreshold: cfg.delay_limit,
        lossThreshold: cfg.tlr,
        pingConfig,
        maxStickySlots: cfg.max_sticky_slots,
        onResume: () => this.notifyResume(),
        onChange: () => this.notifyStatusChange(),
        onIpRemoved: (ip) => markCooldown(ip, 20_000),
      });

      const forwardServer = new ForwardServer();
      try {
        await forwardServer.start(cfg.addr, lb, cfg.tls_port, cfg.http_port);
      } catch (err) {
        this.phase = 'stopped';
        return {
          success: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }

      resetStartTime();
      clearLogs();
      pushLog('INFO', '极速测速启动（边扫边用、动态更新模式）...');
      pushLog('INFO', `转发服务 ${cfg.addr} (TLS:${cfg.tls_port}, HTTP:${cfg.http_port})`);

      const abortController = new AbortController();
      const startTimeMs = Date.now();
      const inst: RunningInstance = {
        abortController,
        lb,
        forwardServer,
        startTimeMs,
        scanPaused: false,
      };
      this.instance = inst;
      this.phase = 'running';
      savePersistedConfig(cfg);
      this.notifyStatusChange();

      lb.startBackgroundTasks(abortController.signal);
      void this.runContinuousHttping(
        ipPool,
        lb,
        pingConfig,
        cfg.delay_limit,
        cfg.threads,
        cooldownUntil,
        markCooldown,
        () => inst.scanPaused,
        abortController.signal,
      );

      return { success: true, message: '服务已启动' };
    } catch (err) {
      this.phase = 'stopped';
      return {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async runContinuousHttping(
    ipPool: IpPool,
    lb: LoadBalancer,
    pingConfig: PingConfig,
    delayLimit: number,
    concurrency: number,
    cooldownUntil: Map<string, number>,
    markCooldown: (ip: string, ms: number) => void,
    isScanPaused: () => boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const resultCache: Array<{ ip: string; port: number; delay: number; colo: string | null; cachedAt: number }> = [];
    const maxCache = 50;

    const tryFillFromCache = () => {
      const now = Date.now();
      while (resultCache.length > 0 && now - resultCache[0].cachedAt > 60_000) {
        resultCache.shift();
      }
      while (resultCache.length > 0) {
        const item = resultCache.shift()!;
        if (now - item.cachedAt > 60_000) continue;
        const res = lb.tryAddBackend(item.ip, item.port, item.delay, item.colo, true);
        if (res === 'full') {
          resultCache.unshift(item);
          return;
        }
      }
    };

    const inFlight = new Set<Promise<void>>();
    const burstConcurrency = Math.min(Math.max(concurrency * 2, 32), 256);
    const bgConcurrency = Math.max(2, Math.min(8, Math.floor(concurrency / 2)));

    while (!signal.aborted) {
      if (isScanPaused()) {
        if (inFlight.size > 0) {
          await Promise.allSettled(inFlight);
        }
        await this.waitForResumeOrTimeout(signal, 60_000);
        continue;
      }

      tryFillFromCache();

      const needFill = !lb.shouldPause();
      const targetConcurrency = !lb.primaryFull()
        ? burstConcurrency
        : needFill
          ? concurrency
          : bgConcurrency;

      const sweepLimit = Math.max(1, ipPool.totalCount());
      let skippedInSweep = 0;
      const now = Date.now();

      while (inFlight.size < targetConcurrency && !signal.aborted && !isScanPaused()) {
        const ip = ipPool.pop();
        if (!ip) break;

        const cdExp = cooldownUntil.get(ip);
        if (cdExp !== undefined && cdExp <= now) {
          cooldownUntil.delete(ip);
        }

        const isCooling = cdExp !== undefined && cdExp > now;
        if (lb.contains(ip) || isCooling) {
          skippedInSweep += 1;
          if (skippedInSweep >= sweepLimit) break;
          continue;
        }

        skippedInSweep = 0;
        const singleProbe = !lb.primaryFull();
        const p = httpPingFast(ip, pingConfig, delayLimit, signal, singleProbe)
          .then((res) => {
            if (signal.aborted || isScanPaused()) return;
            if (!res || res.coloMismatch) {
              markCooldown(ip, 20_000);
              return;
            }
            if (res.delay <= delayLimit) {
              const allowUpgrade = lb.primaryFull();
              const addRes = lb.tryAddBackend(res.ip, res.port, res.delay, res.colo, allowUpgrade);
              if (addRes === 'full') {
                if (!lb.shouldPause() && resultCache.length < maxCache) {
                  resultCache.push({
                    ip: res.ip,
                    port: res.port,
                    delay: res.delay,
                    colo: res.colo,
                    cachedAt: Date.now(),
                  });
                  resultCache.sort((a, b) => a.delay - b.delay);
                } else {
                  markCooldown(ip, 30_000);
                }
              }
            } else {
              markCooldown(ip, 20_000);
            }
          })
          .catch(() => {
            markCooldown(ip, 20_000);
          })
          .finally(() => {
            inFlight.delete(p);
          });

        inFlight.add(p);
      }

      if (inFlight.size === 0) {
        // Small pool where every IP is currently in primary/backup or cooldown: wait briefly or until resume
        await this.waitForResumeOrTimeout(signal, needFill ? 1_000 : 2_000);
        continue;
      }

      await Promise.race(inFlight);

      // Gentle pacing only during steady-state background optimization ("边用边扫")
      if (!needFill && !signal.aborted && lb.shouldPause()) {
        await this.waitForResumeOrTimeout(signal, 250);
      }
    }

    await Promise.allSettled(inFlight);
  }

  async stop(): Promise<{ success: boolean; message: string }> {
    if (this.phase === 'stopping') return { success: false, message: '服务正在停止' };
    if (this.phase === 'starting') return { success: false, message: '服务正在启动' };
    if (this.phase !== 'running' || !this.instance) {
      return { success: false, message: '服务未运行' };
    }

    const inst = this.instance;
    this.phase = 'stopping';
    this.instance = null;

    inst.abortController.abort();
    inst.lb.stop();
    this.notifyResume();

    await inst.forwardServer.stop();
    this.phase = 'stopped';
    this.notifyStatusChange();
    pushLog('INFO', '服务已停止');
    return { success: true, message: '服务已停止' };
  }
}
