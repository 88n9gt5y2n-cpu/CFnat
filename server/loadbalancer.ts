import { GLOBAL_CONFIG } from './types.ts';
import type { IpInfo, StatusInfo } from './types.ts';
import { httpPingMulti } from './httping.ts';
import type { PingConfig, PingResultDetail } from './httping.ts';
import { pushLog } from './log.ts';

type BackendStateKind = 'warming' | 'active' | 'isolated' | 'removed';

const DELAY_COMPARE_THRESHOLD = 15.0;
const LOSS_COMPARE_THRESHOLD = 0.01;
const MAX_CONSECUTIVE_FAILURES = 3;
const PRIMARY_CHECK_INTERVAL_MULT = 2;
const MIN_BACKUP_TARGET = 2;
const PRIMARY_UPGRADE_MARGIN_MS = 20;
const PRIMARY_UPGRADE_RATIO = 0.85;
const BACKUP_UPGRADE_MARGIN_MS = 15;
const BACKUP_UPGRADE_RATIO = 0.9;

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

    if (delayMs !== null) {
      const dAlpha = GLOBAL_CONFIG.delayAlpha;
      this.avgDelay = isFirst
        ? delayMs
        : this.avgDelay * (1 - dAlpha) + delayMs * dAlpha;
    }
    const lAlpha = GLOBAL_CONFIG.alpha;
    this.avgLoss = isFirst
      ? loss
      : this.avgLoss * (1 - lAlpha) + loss * lAlpha;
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

export type AddResult = 'primary' | 'backup' | 'upgraded' | 'full' | 'exists';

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
  private firstBackendResolvers: Array<(ready: boolean) => void> = [];
  private stopped = false;

  readonly delayThreshold: number;
  readonly lossThreshold: number;
  readonly pingConfig: PingConfig;
  readonly maxStickySlots: number;
  private onResume?: () => void;
  private onChange?: () => void;
  private onIpRemoved?: (ip: string) => void;

  constructor(opts: {
    primaryTarget: number;
    delayThreshold: number;
    lossThreshold: number;
    pingConfig: PingConfig;
    maxStickySlots: number;
    onResume?: () => void;
    onChange?: () => void;
    onIpRemoved?: (ip: string) => void;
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
    this.onChange = opts.onChange;
    this.onIpRemoved = opts.onIpRemoved;
  }

  contains(ip: string): boolean {
    return this.ipSet.has(ip);
  }

  primaryCount(): number {
    return this.primary.length;
  }

  backupCount(): number {
    return this.backup.length;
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

  hasSelectableBackend(): boolean {
    return (
      this.primary.some((b) => b.isSelectable()) ||
      this.backup.some((b) => b.isSelectable())
    );
  }

  waitForFirstBackend(timeoutMs: number): Promise<boolean> {
    if (this.hasSelectableBackend()) return Promise.resolve(true);
    if (this.stopped) return Promise.resolve(false);

    return new Promise((resolve) => {
      let settled = false;
      const done = (ready: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ready);
      };
      const timer = setTimeout(() => done(this.hasSelectableBackend()), timeoutMs);
      this.firstBackendResolvers.push(done);
    });
  }

  private notifyFirstBackend(ready: boolean): void {
    const waiters = this.firstBackendResolvers.splice(0);
    for (const w of waiters) w(ready);
  }

  private sortPools(): void {
    const cmpBestFirst = (a: Backend, b: Backend): number => {
      const aSel = a.isSelectable() ? 0 : 1;
      const bSel = b.isSelectable() ? 0 : 1;
      if (aSel !== bSel) return aSel - bSel;
      return Backend.cmpEviction(b, a);
    };
    this.primary.sort(cmpBestFirst);
    this.backup.sort(cmpBestFirst);
  }

  private trimBackupToTarget(): void {
    this.sortPools();
    while (this.backup.length > this.backupTarget) {
      const retired = this.backup.pop();
      if (retired) {
        retired.markRemoved();
        this.ipSet.delete(retired.ip);
      }
    }
  }

  tryAddBackend(
    ip: string,
    port: number,
    delay: number,
    colo: string | null,
    allowUpgrade = false,
  ): AddResult {
    if (this.ipSet.has(ip)) return 'exists';

    const backend = new Backend(ip, port, delay, 0, colo);
    if (this.primary.length < this.primaryTarget) {
      this.primary.push(backend);
      this.ipSet.add(ip);
      this.sortPools();
      this.ensureStickySlotsImmediate();
      this.notifyFirstBackend(true);
      this.onChange?.();
      pushLog('INFO', `[+] ${backend.label} ${Math.round(delay)}ms [${colo ?? ''}]`);
      return 'primary';
    }

    if (this.backup.length < this.backupTarget) {
      this.backup.push(backend);
      this.ipSet.add(ip);
      this.sortPools();
      this.ensureStickySlotsImmediate();
      this.notifyFirstBackend(true);
      this.onChange?.();
      pushLog('INFO', `[+] ${backend.label} ${Math.round(delay)}ms [${colo ?? ''}] (备选)`);
      return 'backup';
    }

    if (allowUpgrade && this.primary.length > 0) {
      this.sortPools();
      const worstPrimary = this.primary[this.primary.length - 1];
      const worstDelay = worstPrimary.getAvgDelay();
      const primaryShouldUpgrade =
        worstPrimary.isIsolated() ||
        worstPrimary.getLossRate() > this.lossThreshold ||
        (delay + PRIMARY_UPGRADE_MARGIN_MS <= worstDelay &&
          delay <= worstDelay * PRIMARY_UPGRADE_RATIO);

      if (primaryShouldUpgrade) {
        this.primary.pop();
        this.primary.push(backend);
        this.ipSet.add(ip);
        if (!worstPrimary.isIsolated() && worstPrimary.getLossRate() <= this.lossThreshold) {
          this.backup.push(worstPrimary);
          this.trimBackupToTarget();
        } else {
          worstPrimary.markRemoved();
          this.ipSet.delete(worstPrimary.ip);
        }
        this.sortPools();
        this.ensureStickySlotsImmediate();
        this.onChange?.();
        pushLog(
          'INFO',
          `[★] ${backend.label} ${Math.round(delay)}ms 替换高延迟节点 ${worstPrimary.label} (${Math.round(worstDelay)}ms)`,
        );
        return 'upgraded';
      }
    }

    if (allowUpgrade && this.backup.length > 0) {
      this.sortPools();
      const worstBackup = this.backup[this.backup.length - 1];
      const worstBackupDelay = worstBackup.getAvgDelay();
      if (
        worstBackup &&
        (worstBackup.isIsolated() ||
          worstBackup.getLossRate() > this.lossThreshold ||
          (delay + BACKUP_UPGRADE_MARGIN_MS <= worstBackupDelay &&
            delay <= worstBackupDelay * BACKUP_UPGRADE_RATIO))
      ) {
        this.backup.pop();
        worstBackup.markRemoved();
        this.ipSet.delete(worstBackup.ip);
        this.backup.push(backend);
        this.ipSet.add(ip);
        this.sortPools();
        this.onChange?.();
        pushLog(
          'INFO',
          `[↻] ${backend.label} ${Math.round(delay)}ms 替换较慢备选 ${worstBackup.label} (${Math.round(worstBackupDelay)}ms)`,
        );
        return 'upgraded';
      }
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
    if (backend.isRemoved()) return false;

    if (
      backend.consecutiveFailures() >= MAX_CONSECUTIVE_FAILURES ||
      backend.getFastFailCount() >= MAX_CONSECUTIVE_FAILURES
    ) {
      this.removeBackendImmediately(backend, '连续连接失败');
      return true;
    }

    if (backend.isIsolated()) return false;
    if (backend.getSampleCount() < GLOBAL_CONFIG.evictThreshold) return false;

    const avgDelay = backend.getAvgDelay();
    const lossRate = backend.getLossRate();
    if (avgDelay > this.delayThreshold || lossRate > this.lossThreshold) {
      if (this.tryDeactivate()) {
        backend.markIsolated();
        this.ensureStickySlotsImmediate();
        this.onChange?.();
        pushLog(
          'WARN',
          `[→] ${backend.label} 进入隔离状态 (延迟${Math.round(avgDelay)}ms 丢包${Math.round(lossRate * 100)}%)`,
        );
        return true;
      }
    }
    return false;
  }

  removeBackendImmediately(backend: Backend, reason: string): boolean {
    if (backend.isRemoved()) return false;

    const wasPrimary = this.primary.includes(backend);
    backend.markRemoved();
    this.stickySlots = this.stickySlots.filter((s) => s.backend !== backend);
    this.primary = this.primary.filter((b) => b !== backend);
    this.backup = this.backup.filter((b) => b !== backend);
    this.ipSet.delete(backend.ip);
    this.onIpRemoved?.(backend.ip);

    pushLog('WARN', `[-] ${backend.label} 移除 (${reason})`);

    if (wasPrimary) {
      this.refillFromBackup();
    }
    this.ensureStickySlotsImmediate();
    this.onResume?.();
    this.onChange?.();
    return true;
  }

  tryDeactivate(): boolean {
    const selectable = this.primary.filter((b) => b.isSelectable()).length;
    if (selectable > this.minActiveTarget) return true;

    this.backup.sort((a, b) => Backend.cmpEviction(b, a));
    const pos = this.backup.findIndex((b) => b.isSelectable());
    if (pos === -1) {
      // Allow isolating/deactivating if at least 1 other healthy selectable node remains in primary
      return selectable > 1;
    }

    const [replacement] = this.backup.splice(pos, 1);
    replacement.markActive();

    if (this.primary.length >= this.primaryTarget) {
      const isoPos = this.primary.findIndex((b) => !b.isSelectable());
      if (isoPos !== -1) {
        const [evicted] = this.primary.splice(isoPos, 1);
        evicted.markRemoved();
        this.ipSet.delete(evicted.ip);
        this.onIpRemoved?.(evicted.ip);
      }
    }

    this.primary.push(replacement);
    this.onResume?.();
    pushLog('INFO', `[↑] ${replacement.label} 从备选补充到负载均衡队列`);
    return true;
  }

  refillFromBackup(): void {
    this.backup.sort((a, b) => Backend.cmpEviction(b, a));
    let promoted = 0;
    while (this.primary.length < this.primaryTarget && this.backup.length > 0) {
      const next = this.backup.shift();
      if (next && !next.isRemoved()) {
        next.markActive();
        this.primary.push(next);
        promoted += 1;
      }
    }
    if (promoted > 0) {
      pushLog('INFO', `[↑] ${promoted} 个备选提升到主队列`);
      this.ensureStickySlotsImmediate();
      this.onChange?.();
    }
    this.onResume?.();
  }

  private pickBestUnused(pool: Backend[], usedIps: Set<string>): Backend | null {
    let best: Backend | null = null;
    for (const b of pool) {
      if (!b.isSelectable() || usedIps.has(b.ip)) continue;
      if (!best) {
        best = b;
        continue;
      }
      if (b.connections !== best.connections) {
        if (b.connections < best.connections) best = b;
      } else if (b.getAvgDelay() < best.getAvgDelay()) {
        best = b;
      }
    }
    return best;
  }

  private ensureStickySlotsImmediate(): void {
    const now = Date.now();
    const primarySet = new Set(this.primary);
    this.stickySlots = this.stickySlots.filter(
      (s) =>
        !s.backend.isIsolated() &&
        !s.backend.isRemoved() &&
        (this.primary.length === 0 || primarySet.has(s.backend)),
    );

    const pool = this.primary.length > 0 ? this.primary : this.backup;
    if (pool.length === 0) return;

    const usedIps = new Set(this.stickySlots.map((s) => s.backend.ip));
    while (this.stickySlots.length < this.maxStickySlots) {
      const best = this.pickBestUnused(pool, usedIps);
      if (!best) break;
      usedIps.add(best.ip);
      const intervalMs =
        GLOBAL_CONFIG.stickyBaseIntervalMs +
        this.stickySlots.length * GLOBAL_CONFIG.stickyIncrementIntervalMs;
      this.stickySlots.push({
        backend: best,
        lastSwitchAt: now,
        lastAccessAt: now,
        intervalMs,
      });
      this.lastExpandAt = now;
    }
  }

  private maintainStickySlots(): void {
    const pool = this.primary.length > 0 ? this.primary : this.backup;
    const now = Date.now();

    this.stickySlots = this.stickySlots.filter((s) => {
      if (s.backend.isIsolated() || s.backend.isRemoved()) return false;
      return now - s.lastAccessAt < GLOBAL_CONFIG.stickySlotTtlMs;
    });

    const usedIps = new Set(this.stickySlots.map((s) => s.backend.ip));
    for (const s of this.stickySlots) {
      if (now - s.lastSwitchAt >= s.intervalMs) {
        const nextB = this.pickBestUnused(pool, usedIps);
        if (nextB) {
          usedIps.add(nextB.ip);
          s.backend = nextB;
          s.lastSwitchAt = now;
        }
      }
    }

    this.ensureStickySlotsImmediate();
  }

  private promoteFasterFromBackup(): void {
    if (this.primary.length === 0 || this.backup.length === 0) return;
    this.sortPools();
    let swapped = 0;
    while (this.backup.length > 0 && this.primary.length > 0) {
      const bestBackup = this.backup[0];
      const worstPrimary = this.primary[this.primary.length - 1];
      if (!bestBackup || !worstPrimary) break;
      if (
        !bestBackup.isSelectable() ||
        bestBackup.getLossRate() > this.lossThreshold ||
        bestBackup.getAvgDelay() > this.delayThreshold
      ) {
        break;
      }
      const bDelay = bestBackup.getAvgDelay();
      const pDelay = worstPrimary.getAvgDelay();
      const shouldSwap =
        worstPrimary.isIsolated() ||
        worstPrimary.getLossRate() > this.lossThreshold ||
        (bDelay + PRIMARY_UPGRADE_MARGIN_MS <= pDelay &&
          bDelay <= pDelay * PRIMARY_UPGRADE_RATIO);
      if (!shouldSwap) break;

      this.backup.shift();
      this.primary.pop();
      bestBackup.markActive();
      this.primary.push(bestBackup);
      this.backup.push(worstPrimary);
      this.sortPools();
      swapped += 1;
      pushLog(
        'INFO',
        `[★] 备选 ${bestBackup.label} (${Math.round(bDelay)}ms) 优胜晋升，替换 ${worstPrimary.label} (${Math.round(pDelay)}ms)`,
      );
    }
    if (swapped > 0) {
      this.trimBackupToTarget();
      this.ensureStickySlotsImmediate();
      this.onChange?.();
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
      this.onIpRemoved?.(ip);
    }
    if (removedIps.length > 0) {
      this.stickySlots = this.stickySlots.filter((s) => !s.backend.isRemoved());
      this.onResume?.();
      this.onChange?.();
    }
  }

  private handleHealthCheckResult(
    backend: Backend,
    result: PingResultDetail | null,
    isPrimary: boolean,
  ): boolean {
    if (backend.isRemoved()) return false;

    if (result && result.coloMismatch) {
      const reason = `数据中心[${result.colo ?? '未知'}]不匹配`;
      backend.markRemoved();
      pushLog('WARN', `[-] ${backend.label} 移除 (${reason})`);
      return true;
    }

    if (result) {
      const probeCount = Math.max(1, result.probeCount);
      const loss = (probeCount - result.successCount) / probeCount;
      backend.record(result.delay, loss);
      if (result.colo) backend.colo = result.colo;

      const badMetrics =
        backend.getAvgDelay() > this.delayThreshold ||
        backend.getLossRate() > this.lossThreshold;

      if (badMetrics && backend.getSampleCount() >= GLOBAL_CONFIG.evictThreshold) {
        if (backend.isIsolated() || !isPrimary) {
          backend.markRemoved();
          pushLog(
            'WARN',
            `[-] ${backend.label} 移除 (延迟${Math.round(backend.getAvgDelay())}ms 丢包${Math.round(backend.getLossRate() * 100)}%)`,
          );
          return true;
        }
        if (this.tryDeactivate()) {
          backend.markIsolated();
          pushLog(
            'WARN',
            `[→] ${backend.label} 隔离 (延迟${Math.round(backend.getAvgDelay())}ms 丢包${Math.round(backend.getLossRate() * 100)}%)`,
          );
        }
        return false;
      }

      if (!badMetrics) {
        backend.recordSuccess();
        if (backend.isIsolated()) {
          backend.markActive();
          pushLog('INFO', `[←] ${backend.label} 恢复正常`);
        }
      }
      return false;
    }

    // Health check failed completely (all probes failed)
    backend.record(null, 1.0);
    backend.recordFailure();

    if (
      backend.isIsolated() ||
      backend.consecutiveFailures() >= MAX_CONSECUTIVE_FAILURES ||
      (!isPrimary && backend.consecutiveFailures() >= 2)
    ) {
      backend.markRemoved();
      pushLog('WARN', `[-] ${backend.label} 移除 (连续无响应)`);
      return true;
    }

    // Isolate primary node after 2 consecutive failed health checks so traffic shifts away cleanly
    if (isPrimary && backend.consecutiveFailures() >= 2 && this.tryDeactivate()) {
      backend.markIsolated();
      pushLog(
        'WARN',
        `[→] ${backend.label} 探测失败，隔离观察 (丢包${Math.round(backend.getLossRate() * 100)}%)`,
      );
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
        const result = await httpPingMulti(backend.ip, this.pingConfig, signal, {
          pingTimes: GLOBAL_CONFIG.pingTimes,
          gapMs: 40,
          failFast: false,
        });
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
      pushLog('INFO', `[${isPrimary ? '主队列' : '备选'}] 检查完成，移除 ${removedCount} 个失效节点`);
    }

    if (isPrimary) {
      this.refillFromBackup();
    } else {
      if (this.primary.length < this.primaryTarget) {
        this.refillFromBackup();
      }
      this.nextHealthCheckAt = Date.now() + GLOBAL_CONFIG.healthCheckIntervalMs;
    }
    this.sortPools();
    this.promoteFasterFromBackup();
    this.maintainStickySlots();
    this.onChange?.();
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
    this.notifyFirstBackend(false);
  }

  toStatusInfo(startTimeMs: number, scanPaused = false): StatusInfo {
    const now = Date.now();
    const nextCheck = Math.max(0, Math.floor((this.nextHealthCheckAt - now) / 1000));
    return {
      running: true,
      scan_paused: scanPaused,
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
