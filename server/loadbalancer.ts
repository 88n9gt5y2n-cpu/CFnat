import { GLOBAL_CONFIG } from './types.ts';
import type { IpInfo, StatusInfo } from './types.ts';
import { httpPingMulti } from './httping.ts';
import type { PingConfig, PingResultDetail } from './httping.ts';
import { pushLog } from './log.ts';

type BackendStateKind = 'warming' | 'active' | 'isolated' | 'removed';

const DELAY_COMPARE_THRESHOLD = 20.0;
const LOSS_COMPARE_THRESHOLD = 0.01;
const MAX_CONSECUTIVE_FAILURES = 3;
const PRIMARY_CHECK_INTERVAL_MULT = 4;
const MIN_BACKUP_TARGET = 2;

export class Backend {
  readonly ip: string;
  readonly port: number;
  colo: string | null;
  connections = 0;
  private avgDelay: number;
  private avgLoss: number;
  private sampleCount = 1;
  private state: BackendStateKind = 'warming';
  private enteredStateAt = Date.now();
  private _consecutiveFailures = 0;
  private _fastFailCount = 0;

  constructor(ip: string, port: number, initialDelay: number, initialLoss: number, colo: string | null) {
    this.ip = ip;
    this.port = port;
    this.avgDelay = initialDelay;
    this.avgLoss = initialLoss;
    this.colo = colo;
  }

  get label(): string {
    return this.ip.includes(':') ? `[${this.ip}]:${this.port}` : `${this.ip}:${this.port}`;
  }

  record(delayMs: number | null, loss: number): void {
    const isFirst = this.sampleCount === 0;
    this.sampleCount = isFirst
      ? 1
      : Math.min(this.sampleCount + 1, GLOBAL_CONFIG.sampleWindow);

    const alpha = GLOBAL_CONFIG.alpha;
    if (delayMs !== null) {
      this.avgDelay = isFirst
        ? delayMs
        : this.avgDelay * (1 - alpha) + delayMs * alpha;
    }
    this.avgLoss = isFirst
      ? loss
      : this.avgLoss * (1 - alpha) + loss * alpha;
  }

  getAvgDelay(): number {
    return Math.max(0, this.avgDelay);
  }

  getLossRate(): number {
    return Math.max(0, this.avgLoss);
  }

  getSampleCount(): number {
    return this.sampleCount;
  }

  isRemoved(): boolean {
    return this.state === 'removed';
  }

  isWarming(): boolean {
    return this.state === 'warming';
  }

  isIsolated(): boolean {
    return this.state === 'isolated';
  }

  isSelectable(): boolean {
    if (this.state === 'active') return true;
    if (this.state === 'warming') return this.sampleCount > 0;
    return false;
  }

  markRemoved(): void {
    this.state = 'removed';
    this.enteredStateAt = Date.now();
  }

  markActive(): void {
    this.state = 'active';
    this.enteredStateAt = Date.now();
    this._consecutiveFailures = 0;
  }

  markIsolated(): void {
    this.state = 'isolated';
    this.enteredStateAt = Date.now();
  }

  recordSuccess(): void {
    this._consecutiveFailures = 0;
  }

  recordFailure(): void {
    this._consecutiveFailures += 1;
  }

  consecutiveFailures(): number {
    return this._consecutiveFailures;
  }

  recordFastFail(): void {
    this._fastFailCount += 1;
  }

  resetFastFail(): void {
    this._fastFailCount = 0;
  }

  getFastFailCount(): number {
    return this._fastFailCount;
  }

  checkWarmingExpired(): boolean {
    if (!this.isWarming()) return false;
    return Date.now() - this.enteredStateAt >= GLOBAL_CONFIG.warmingDurationMs;
  }

  toIpInfo(): IpInfo {
    return {
      ip: this.ip,
      colo: this.colo,
      delay: this.getAvgDelay(),
      loss: this.getLossRate(),
      samples: this.getSampleCount(),
    };
  }

  static cmpEviction(a: Backend, b: Backend): number {
    const da = a.getAvgDelay();
    const db = b.getAvgDelay();
    if (Math.abs(da - db) > DELAY_COMPARE_THRESHOLD) {
      return db - da;
    }
    const la = a.getLossRate();
    const lb = b.getLossRate();
    if (Math.abs(la - lb) > LOSS_COMPARE_THRESHOLD) {
      return lb - la;
    }
    return a.connections - b.connections;
  }
}

interface StickySlot {
  backend: Backend;
  lastSwitchAt: number;
  lastAccessAt: number;
  intervalMs: number;
}

export type AddResult = 'primary' | 'backup' | 'full' | 'exists';

export class LoadBalancer {
  private primary: Backend[] = [];
  private backup: Backend[] = [];
  private ipSet = new Set<string>();
  private primaryIndex = 0;
  readonly primaryTarget: number;
  readonly backupTarget: number;
  private readonly minActiveTarget: number;
  private stickySlots: StickySlot[] = [];
  private lastExpandAt = Date.now();
  private nextHealthCheckAt = Date.now() + GLOBAL_CONFIG.healthCheckIntervalMs;
  private timers: ReturnType<typeof setInterval>[] = [];
  private stopped = false;

  readonly delayThreshold: number;
  readonly lossThreshold: number;
  readonly pingConfig: PingConfig;
  readonly maxStickySlots: number;
  private onResume?: () => void;

  constructor(opts: {
    primaryTarget: number;
    delayThreshold: number;
    lossThreshold: number;
    pingConfig: PingConfig;
    maxStickySlots: number;
    onResume?: () => void;
  }) {
    const half = Math.ceil(opts.primaryTarget / 2);
    this.primaryTarget = opts.primaryTarget;
    this.backupTarget = Math.max(MIN_BACKUP_TARGET, Math.min(GLOBAL_CONFIG.maxBackupTarget, half));
    this.minActiveTarget = half;
    this.delayThreshold = opts.delayThreshold;
    this.lossThreshold = opts.lossThreshold;
    this.pingConfig = opts.pingConfig;
    this.maxStickySlots = opts.maxStickySlots;
    this.onResume = opts.onResume;
  }

  contains(ip: string): boolean {
    return this.ipSet.has(ip);
  }

  primaryFull(): boolean {
    return this.primary.length >= this.primaryTarget;
  }

  backupFull(): boolean {
    return this.backup.length >= this.backupTarget;
  }

  shouldPause(): boolean {
    return this.primaryFull() && this.backupFull();
  }

  tryAddBackend(ip: string, port: number, delay: number, colo: string | null): AddResult {
    if (this.ipSet.has(ip)) return 'exists';

    const backend = new Backend(ip, port, delay, 0, colo);
    if (this.primary.length < this.primaryTarget) {
      this.primary.push(backend);
      this.ipSet.add(ip);
      pushLog('INFO', `[+] ${backend.label} ${Math.round(delay)}ms [${colo ?? ''}]`);
      return 'primary';
    }
    if (this.backup.length < this.backupTarget) {
      this.backup.push(backend);
      this.ipSet.add(ip);
      pushLog('INFO', `[+] ${backend.label} ${Math.round(delay)}ms [${colo ?? ''}] (备选)`);
      return 'backup';
    }
    return 'full';
  }

  select(): Backend | null {
    const usableSlots = this.stickySlots.filter((s) => s.backend.isSelectable());
    if (usableSlots.length > 0) {
      const now = Date.now();
      return this.selectByConnection(usableSlots, (s) => s.backend, (s) => {
        s.lastAccessAt = now;
      });
    }

    if (this.primary.length > 0) {
      return this.selectFromPool(this.primary);
    }
    if (this.backup.length > 0) {
      return this.selectFromPool(this.backup);
    }
    return null;
  }

  private selectFromPool(pool: Backend[]): Backend | null {
    const selectable = pool.filter((b) => b.isSelectable());
    const candidates = selectable.length > 0 ? selectable : pool.filter((b) => b.isIsolated());
    if (candidates.length === 0) return null;
    return this.selectByConnection(candidates, (b) => b);
  }

  private selectByConnection<T>(
    items: T[],
    getBackend: (item: T) => Backend,
    onSelect?: (item: T) => void,
  ): Backend | null {
    const len = items.length;
    if (len === 0) return null;
    if (len === 1) {
      const item = items[0];
      onSelect?.(item);
      const b = getBackend(item);
      b.connections += 1;
      return b;
    }
    const i = this.primaryIndex++ % len;
    const j = (i + Math.floor(len / 2)) % len;
    const bi = getBackend(items[i]);
    const bj = getBackend(items[j]);
    const idx = bi.connections <= bj.connections ? i : j;
    const item = items[idx];
    onSelect?.(item);
    const chosen = getBackend(item);
    chosen.connections += 1;
    return chosen;
  }

  release(backend: Backend): void {
    backend.connections = Math.max(0, backend.connections - 1);
  }

  record(backend: Backend, delayMs: number | null, loss: number): void {
    backend.record(delayMs, loss);
  }

  checkAndEvict(backend: Backend): boolean {
    if (backend.isIsolated() || backend.isRemoved()) return false;
    if (backend.getSampleCount() < GLOBAL_CONFIG.evictThreshold) return false;

    const avgDelay = backend.getAvgDelay();
    const lossRate = backend.getLossRate();
    if (avgDelay > this.delayThreshold || lossRate > this.lossThreshold) {
      if (this.tryDeactivate()) {
        backend.markIsolated();
        pushLog(
          'WARN',
          `[→] ${backend.label} 进入隔离状态 (延迟${Math.round(avgDelay)}ms 丢包${Math.round(lossRate * 100)}%)`,
        );
        return true;
      }
    }
    return false;
  }

  tryDeactivate(): boolean {
    const selectable = this.primary.filter((b) => b.isSelectable()).length;
    if (selectable > this.minActiveTarget) return true;

    const pos = this.backup.findIndex((b) => b.isSelectable());
    if (pos === -1) return false;

    const [replacement] = this.backup.splice(pos, 1);
    replacement.markActive();

    if (this.primary.length >= this.primaryTarget) {
      const isoPos = this.primary.findIndex((b) => !b.isSelectable());
      if (isoPos !== -1) {
        const [evicted] = this.primary.splice(isoPos, 1);
        this.ipSet.delete(evicted.ip);
      }
    }

    this.primary.push(replacement);
    this.onResume?.();
    pushLog('INFO', `[↑] ${replacement.label} 从备选补充到负载均衡队列`);
    return true;
  }

  refillFromBackup(): void {
    let promoted = 0;
    while (this.primary.length < this.primaryTarget && this.backup.length > 0) {
      const next = this.backup.shift();
      if (next) {
        this.primary.push(next);
        promoted += 1;
      }
    }
    if (promoted > 0) {
      pushLog('INFO', `[↑] ${promoted} 个备选提升到主队列`);
    }
    this.onResume?.();
  }

  private maintainStickySlots(): void {
    const pool = this.primary.length > 0 ? this.primary : this.backup;
    const now = Date.now();

    this.stickySlots = this.stickySlots.filter((s) => {
      if (s.backend.isIsolated() || s.backend.isRemoved()) return false;
      return now - s.lastAccessAt < GLOBAL_CONFIG.stickySlotTtlMs;
    });

    const getUnused = (usedIps: Set<string>): Backend | null => {
      let best: Backend | null = null;
      for (const b of pool) {
        if (!b.isSelectable() || usedIps.has(b.ip)) continue;
        if (!best || b.connections < best.connections) {
          best = b;
        }
      }
      return best;
    };

    const usedIps = new Set(this.stickySlots.map((s) => s.backend.ip));
    for (const s of this.stickySlots) {
      if (now - s.lastSwitchAt >= s.intervalMs) {
        const nextB = getUnused(usedIps);
        if (nextB) {
          usedIps.add(nextB.ip);
          s.backend = nextB;
          s.lastSwitchAt = now;
        }
      }
    }

    const totalConns = this.stickySlots.reduce((acc, s) => acc + s.backend.connections, 0);
    const shouldExpand =
      this.stickySlots.length === 0 ||
      (this.stickySlots.length < this.maxStickySlots &&
        (now - this.lastExpandAt >= GLOBAL_CONFIG.stickySlotExpandIntervalMs ||
          this.stickySlots.length * this.stickySlots.length < totalConns));

    if (shouldExpand) {
      const usedSet = new Set(this.stickySlots.map((s) => s.backend.ip));
      const b = getUnused(usedSet);
      if (b) {
        const intervalMs =
          GLOBAL_CONFIG.stickyBaseIntervalMs +
          this.stickySlots.length * GLOBAL_CONFIG.stickyIncrementIntervalMs;
        this.stickySlots.push({
          backend: b,
          lastSwitchAt: now,
          lastAccessAt: now,
          intervalMs,
        });
        this.lastExpandAt = now;
      }
    }
  }

  private cleanupRemoved(): void {
    const removedIps: string[] = [];
    this.primary = this.primary.filter((b) => {
      if (b.isRemoved()) {
        removedIps.push(b.ip);
        return false;
      }
      return true;
    });
    this.backup = this.backup.filter((b) => {
      if (b.isRemoved()) {
        removedIps.push(b.ip);
        return false;
      }
      return true;
    });
    for (const ip of removedIps) {
      this.ipSet.delete(ip);
    }
    if (removedIps.length > 0) {
      pushLog('INFO', `[-] 清理 ${removedIps.length} 个失效节点`);
      this.onResume?.();
    }
  }

  private handleHealthCheckResult(
    backend: Backend,
    result: PingResultDetail | null,
    isPrimary: boolean,
  ): boolean {
    if (result && result.coloMismatch) {
      const reason = `数据中心[${result.colo ?? '未知'}]不匹配`;
      if (this.tryDeactivate()) {
        backend.markRemoved();
        pushLog('WARN', `[-] ${backend.label} 移除 (${reason})`);
        if (isPrimary) this.refillFromBackup();
        return true;
      }
      return false;
    }

    if (result) {
      const loss = (GLOBAL_CONFIG.pingTimes - result.successCount) / GLOBAL_CONFIG.pingTimes;
      backend.record(result.delay, loss);
      if (result.colo) backend.colo = result.colo;

      if (backend.getSampleCount() < GLOBAL_CONFIG.sampleWindow) {
        return false;
      }

      if (backend.getAvgDelay() > this.delayThreshold || backend.getLossRate() > this.lossThreshold) {
        if (backend.isIsolated() || !isPrimary) {
          if (this.tryDeactivate()) {
            backend.markRemoved();
            pushLog('WARN', `[-] ${backend.label} 移除 (隔离后仍不达标)`);
            if (isPrimary) this.refillFromBackup();
            return true;
          }
          return false;
        }
        if (this.tryDeactivate()) {
          backend.markIsolated();
          pushLog(
            'WARN',
            `[→] ${backend.label} 隔离 (延迟${Math.round(backend.getAvgDelay())}ms 丢包${Math.round(backend.getLossRate() * 100)}%)`,
          );
          return true;
        }
        return false;
      }

      backend.recordSuccess();
      if (backend.isIsolated()) {
        backend.markActive();
        pushLog('INFO', `[←] ${backend.label} 恢复正常`);
      }
      return false;
    }

    backend.record(null, 1.0);
    backend.recordFailure();
    const overLimit =
      backend.getLossRate() > this.lossThreshold ||
      backend.consecutiveFailures() >= MAX_CONSECUTIVE_FAILURES;

    if (backend.getSampleCount() >= GLOBAL_CONFIG.sampleWindow && overLimit) {
      if (backend.isIsolated() || !isPrimary) {
        if (this.tryDeactivate()) {
          backend.markRemoved();
          pushLog('WARN', `[-] ${backend.label} 移除 (无响应)`);
          if (isPrimary) this.refillFromBackup();
          return true;
        }
        return false;
      }
      if (this.tryDeactivate()) {
        backend.markIsolated();
        pushLog(
          'WARN',
          `[→] ${backend.label} 隔离 (延迟${Math.round(backend.getAvgDelay())}ms 丢包${Math.round(backend.getLossRate() * 100)}%)`,
        );
        return true;
      }
    }
    return false;
  }

  private async runHealthCheckForPool(isPrimary: boolean, signal: AbortSignal): Promise<void> {
    if (this.stopped || signal.aborted) return;

    const pool = isPrimary ? this.primary : this.backup;
    for (const b of pool) {
      if (b.checkWarmingExpired()) b.markActive();
    }

    const targets = pool.filter((b) => !b.isRemoved());
    if (targets.length === 0) {
      if (!isPrimary) {
        this.nextHealthCheckAt = Date.now() + GLOBAL_CONFIG.healthCheckIntervalMs;
      }
      return;
    }

    let removedCount = 0;
    const concurrency = GLOBAL_CONFIG.healthCheckConcurrency;
    let idx = 0;

    const worker = async () => {
      while (idx < targets.length && !this.stopped && !signal.aborted) {
        const backend = targets[idx++];
        if (backend.isRemoved()) continue;
        const result = await httpPingMulti(backend.ip, this.pingConfig, signal);
        if (this.stopped || signal.aborted) return;
        if (this.handleHealthCheckResult(backend, result, isPrimary)) {
          removedCount += 1;
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker());
    await Promise.all(workers);

    if (this.stopped || signal.aborted) return;

    this.cleanupRemoved();
    if (removedCount > 0) {
      pushLog('INFO', `[${isPrimary ? '主队列' : '备选'}] 检查完成，移除 ${removedCount} 个`);
    }

    if (isPrimary) {
      this.refillFromBackup();
    } else {
      this.backup.sort((a, b) => Backend.cmpEviction(b, a));
      this.nextHealthCheckAt = Date.now() + GLOBAL_CONFIG.healthCheckIntervalMs;
    }
  }

  startBackgroundTasks(signal: AbortSignal): void {
    this.nextHealthCheckAt = Date.now() + GLOBAL_CONFIG.healthCheckIntervalMs;

    const stickyTimer = setInterval(() => {
      if (this.stopped || signal.aborted) return;
      this.maintainStickySlots();
    }, 1000);

    const backupTimer = setInterval(() => {
      void this.runHealthCheckForPool(false, signal);
    }, GLOBAL_CONFIG.healthCheckIntervalMs);

    const primaryTimer = setInterval(() => {
      void this.runHealthCheckForPool(true, signal);
    }, GLOBAL_CONFIG.healthCheckIntervalMs * PRIMARY_CHECK_INTERVAL_MULT);

    this.timers.push(stickyTimer, backupTimer, primaryTimer);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  toStatusInfo(startTimeMs: number): StatusInfo {
    const now = Date.now();
    const nextCheck = Math.max(0, Math.floor((this.nextHealthCheckAt - now) / 1000));
    return {
      running: true,
      uptime_secs: Math.max(0, Math.floor((now - startTimeMs) / 1000)),
      health_check_interval: Math.floor(GLOBAL_CONFIG.healthCheckIntervalMs / 1000),
      next_health_check: nextCheck,
      primary_count: this.primary.length,
      primary_target: this.primaryTarget,
      backup_count: this.backup.length,
      backup_target: this.backupTarget,
      primary_ips: this.primary.map((b) => b.toIpInfo()),
      backup_ips: this.backup.map((b) => b.toIpInfo()),
      sticky_ips: this.stickySlots.map((s) => s.backend.ip),
    };
  }
}
