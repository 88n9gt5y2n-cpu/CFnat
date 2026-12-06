import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Cloud,
  FileText,
  FolderOpen,
  Pause,
  PauseCircle,
  Pencil,
  Pin,
  Play,
  PlayCircle,
  Server,
  Square,
  Trash2,
} from 'lucide-react';
import type { CfnatServiceHook } from '../hooks/useCfnatService';
import type { ConfigData } from '../types';

interface ConfigPanelProps {
  service: CfnatServiceHook;
  compact?: boolean;
  onNotify: (message: string) => void;
}

interface FloatingFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  type?: 'text' | 'number';
  step?: string;
  suffix?: string | null;
}

function FloatingField({
  label,
  value,
  onChange,
  disabled,
  type = 'text',
  step,
  suffix,
}: FloatingFieldProps) {
  return (
    <div className="relative pt-1.5">
      <label
        className={`absolute left-2.5 -top-0.5 z-10 px-1 text-[11px] leading-none bg-[#0E1117] ${
          disabled ? 'text-[#757575]' : 'text-[#BDBDBD]'
        }`}
      >
        {label}
      </label>
      <div className="relative flex items-center">
        <input
          type={type}
          step={step}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          className={`w-full rounded border bg-transparent px-3 py-2 text-[14px] outline-none transition-colors ${
            disabled
              ? 'border-[#2A2F3A] text-[#757575] cursor-not-allowed'
              : 'border-[#49505C] text-[#E0E0E0] focus:border-[#2D7DFF]'
          } ${suffix ? 'pr-24' : ''}`}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-2.5 text-[11px] text-[#66BB6A]">
            {suffix}
          </span>
        )}
      </div>
    </div>
  );
}

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function configsEqual(a: ConfigData | null, b: ConfigData | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.addr === b.addr &&
    a.delay_limit === b.delay_limit &&
    a.tlr === b.tlr &&
    a.ips === b.ips &&
    a.threads === b.threads &&
    a.tls_port === b.tls_port &&
    a.http_port === b.http_port &&
    a.http === b.http &&
    a.ip_file === b.ip_file &&
    a.max_sticky_slots === b.max_sticky_slots &&
    JSON.stringify(a.colo) === JSON.stringify(b.colo)
  );
}

const STORAGE_KEY = 'cfnat_saved_params_v1';

interface SavedFormState {
  ipFile: string;
  ipContent: string[] | null;
  manualText: string;
  showManualInput: boolean;
  delayLimit: string;
  tlr: string;
  threads: string;
  colo: string;
  ips: string;
  maxStickySlots: string;
  tlsPort: string;
  httpPort: string;
  httpUrl: string;
  addr: string;
}

function loadSavedFormState(): SavedFormState | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedFormState>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ipFile: typeof parsed.ipFile === 'string' ? parsed.ipFile : 'ip.txt',
      ipContent: Array.isArray(parsed.ipContent)
        ? parsed.ipContent.filter((x): x is string => typeof x === 'string')
        : null,
      manualText: typeof parsed.manualText === 'string' ? parsed.manualText : '',
      showManualInput: Boolean(parsed.showManualInput),
      delayLimit: typeof parsed.delayLimit === 'string' ? parsed.delayLimit : '500',
      tlr: typeof parsed.tlr === 'string' ? parsed.tlr : '0.1',
      threads: typeof parsed.threads === 'string' ? parsed.threads : '16',
      colo: typeof parsed.colo === 'string' ? parsed.colo : '',
      ips: typeof parsed.ips === 'string' ? parsed.ips : '10',
      maxStickySlots:
        typeof parsed.maxStickySlots === 'string' ? parsed.maxStickySlots : '5',
      tlsPort: typeof parsed.tlsPort === 'string' ? parsed.tlsPort : '443',
      httpPort: typeof parsed.httpPort === 'string' ? parsed.httpPort : '80',
      httpUrl:
        typeof parsed.httpUrl === 'string'
          ? parsed.httpUrl
          : 'http://cp.cloudflare.com/cdn-cgi/trace',
      addr: typeof parsed.addr === 'string' ? parsed.addr : '127.6.6.6:1234',
    };
  } catch {
    return null;
  }
}

function saveFormState(state: SavedFormState): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    try {
      // Fallback if uploaded file content exceeds localStorage quota
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...state, ipContent: null }),
      );
    } catch {
      // ignore storage errors
    }
  }
}

export const ConfigPanel: React.FC<ConfigPanelProps> = ({
  service,
  compact = false,
  onNotify,
}) => {
  const { status, config, logs, connected, isRunning, isScanPaused } = service;

  const initialSavedRef = useRef<SavedFormState | null | undefined>(undefined);
  if (initialSavedRef.current === undefined) {
    initialSavedRef.current = loadSavedFormState();
  }
  const initialSaved = initialSavedRef.current;
  const hasSavedRef = useRef<boolean>(initialSaved !== null);

  const [ipFile, setIpFile] = useState(initialSaved?.ipFile ?? 'ip.txt');
  const [ipContent, setIpContent] = useState<string[] | null>(
    initialSaved?.ipContent ?? null,
  );
  const [manualText, setManualText] = useState(initialSaved?.manualText ?? '');
  const [showManualInput, setShowManualInput] = useState(
    initialSaved?.showManualInput ?? false,
  );

  const [delayLimit, setDelayLimit] = useState(initialSaved?.delayLimit ?? '500');
  const [tlr, setTlr] = useState(initialSaved?.tlr ?? '0.1');
  const [threads, setThreads] = useState(initialSaved?.threads ?? '16');
  const [colo, setColo] = useState(initialSaved?.colo ?? '');
  const [ips, setIps] = useState(initialSaved?.ips ?? '10');
  const [maxStickySlots, setMaxStickySlots] = useState(
    initialSaved?.maxStickySlots ?? '5',
  );
  const [tlsPort, setTlsPort] = useState(initialSaved?.tlsPort ?? '443');
  const [httpPort, setHttpPort] = useState(initialSaved?.httpPort ?? '80');
  const [httpUrl, setHttpUrl] = useState(
    initialSaved?.httpUrl ?? 'http://cp.cloudflare.com/cdn-cgi/trace',
  );
  const [addr, setAddr] = useState(initialSaved?.addr ?? '127.6.6.6:1234');

  const [actionInProgress, setActionInProgress] = useState(false);
  const lastConfigRef = useRef<ConfigData | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    saveFormState({
      ipFile,
      ipContent,
      manualText,
      showManualInput,
      delayLimit,
      tlr,
      threads,
      colo,
      ips,
      maxStickySlots,
      tlsPort,
      httpPort,
      httpUrl,
      addr,
    });
    hasSavedRef.current = true;
  }, [
    ipFile,
    ipContent,
    manualText,
    showManualInput,
    delayLimit,
    tlr,
    threads,
    colo,
    ips,
    maxStickySlots,
    tlsPort,
    httpPort,
    httpUrl,
    addr,
  ]);

  useEffect(() => {
    if (!config || configsEqual(config, lastConfigRef.current)) return;
    lastConfigRef.current = config;
    // Do not overwrite locally saved idle inputs with server defaults on initial connect
    if (hasSavedRef.current && !isRunning) return;

    setIpFile(config.ip_file);
    setColo(config.colo?.join(',') ?? '');
    setDelayLimit(String(config.delay_limit));
    setTlr(String(config.tlr));
    setThreads(String(config.threads));
    setIps(String(config.ips));
    setHttpUrl(config.http);
    setAddr(config.addr);
    setTlsPort(String(config.tls_port));
    setHttpPort(String(config.http_port));
    setMaxStickySlots(String(config.max_sticky_slots));
  }, [config, isRunning]);

  const manualIps = useMemo(
    () =>
      manualText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [manualText],
  );

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      setIpContent(lines);
      setIpFile(file.name);
    } finally {
      e.target.value = '';
    }
  };

  const handleStart = async () => {
    if (actionInProgress) return;
    setActionInProgress(true);

    const combinedIpContent: string[] = [];
    if (manualIps.length > 0) combinedIpContent.push(...manualIps);
    if (ipContent && ipContent.length > 0) combinedIpContent.push(...ipContent);

    const coloList = colo
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const res = await service.startService({
      ip_file: ipFile.trim() || undefined,
      ip_content: combinedIpContent.length > 0 ? combinedIpContent : undefined,
      http: httpUrl.trim() || undefined,
      delay_limit: delayLimit ? parseInt(delayLimit, 10) : undefined,
      tlr: tlr ? parseFloat(tlr) : undefined,
      ips: ips ? parseInt(ips, 10) : undefined,
      threads: threads ? parseInt(threads, 10) : undefined,
      tls_port: tlsPort ? parseInt(tlsPort, 10) : undefined,
      http_port: httpPort ? parseInt(httpPort, 10) : undefined,
      colo: coloList,
      addr: addr.trim() || undefined,
      max_sticky_slots: maxStickySlots ? parseInt(maxStickySlots, 10) : undefined,
    });

    setActionInProgress(false);
    if (res.ok) {
      onNotify('启动成功');
    } else {
      onNotify(res.error ? `启动失败：${res.error}` : '启动失败');
    }
  };

  const handleStop = async () => {
    if (actionInProgress) return;
    setActionInProgress(true);
    const res = await service.stopService();
    setActionInProgress(false);
    if (res.ok) {
      onNotify('停止成功');
    } else {
      onNotify(res.error ? `停止失败：${res.error}` : '停止失败');
    }
  };

  const handleToggleScanPause = async () => {
    if (actionInProgress) return;
    setActionInProgress(true);
    const res = await service.toggleScanPause();
    setActionInProgress(false);
    if (res.ok) {
      onNotify(res.paused ? '已暂停优选 IP 扫描' : '已恢复优选 IP 扫描');
    } else {
      onNotify(res.error ? `操作失败：${res.error}` : '操作失败');
    }
  };

  const uptime = status?.uptime_secs ?? 0;
  const primaryCount = status?.primary_count ?? 0;
  const primaryTarget = status?.primary_target ?? 0;
  const backupCount = status?.backup_count ?? 0;
  const backupTarget = status?.backup_target ?? 0;
  const stickyCount = status?.sticky_ips.length ?? 0;

  const primaryPct = primaryTarget > 0 ? Math.min(100, (primaryCount / primaryTarget) * 100) : 0;
  const backupPct = backupTarget > 0 ? Math.min(100, (backupCount / backupTarget) * 100) : 0;
  const stickyPct = primaryTarget > 0 ? Math.min(100, (stickyCount / primaryTarget) * 100) : 0;

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[#0E1117]">
      <div className={compact ? 'p-3 space-y-2.5' : 'p-4 space-y-3'}>
        {/* 测速文件 + 文件选择器 + 手动输入 */}
        <div>
          <div className="flex items-center gap-2">
            <div className="flex-1">
              <FloatingField
                label="测速文件"
                value={ipFile}
                onChange={(val) => {
                  setIpFile(val);
                  setIpContent(null);
                }}
                disabled={isRunning}
                suffix={ipContent ? '已从文件加载' : null}
              />
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,text/plain"
              className="hidden"
              onChange={handleFilePick}
            />
            <button
              type="button"
              disabled={isRunning}
              title="选择文件"
              onClick={() => fileInputRef.current?.click()}
              className={`mt-1.5 flex h-10 w-10 items-center justify-center rounded-full transition-colors ${
                isRunning
                  ? 'bg-[#1D222B] text-[#616161] cursor-not-allowed'
                  : 'bg-[#262B36] text-[#E0E0E0] hover:bg-[#313846] cursor-pointer'
              }`}
            >
              <FolderOpen className="h-[18px] w-[18px]" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowManualInput((prev) => !prev)}
            className="mt-1.5 flex w-full items-center text-left text-[12px] text-[#BDBDBD] hover:text-[#E0E0E0] cursor-pointer"
          >
            <Pencil
              className={`h-3.5 w-3.5 ${
                showManualInput ? 'text-[#2D7DFF]' : 'text-[#BDBDBD]'
              }`}
            />
            <span className="ml-1.5 tabular-nums">{manualIps.length} 行</span>
            <span className="flex-1" />
            {showManualInput ? (
              <ChevronUp className="h-4 w-4 text-[#BDBDBD]" />
            ) : (
              <ChevronDown className="h-4 w-4 text-[#BDBDBD]" />
            )}
          </button>

          {showManualInput && (
            <div className="mt-2">
              <textarea
                rows={4}
                readOnly={isRunning}
                value={manualText}
                onChange={(e) => setManualText(e.target.value)}
                placeholder={'每行一个 IP 或 CIDR，例如:\n104.16.0.0/24\n172.64.0.0/24'}
                className={`w-full rounded-lg border p-2 text-[13px] outline-none resize-y ${
                  isRunning
                    ? 'border-[#2A2F3A] bg-[#1A1F28] text-[#9E9E9E] cursor-not-allowed'
                    : 'border-[#49505C] bg-transparent text-[#E0E0E0] focus:border-[#2D7DFF]'
                }`}
              />
            </div>
          )}
        </div>

        {/* 2 列表单 */}
        <div className="grid grid-cols-2 gap-3">
          <FloatingField
            label="延迟上限 (ms)"
            value={delayLimit}
            onChange={setDelayLimit}
            disabled={isRunning}
            type="number"
          />
          <FloatingField
            label="丢包率上限"
            value={tlr}
            onChange={setTlr}
            disabled={isRunning}
            type="number"
            step="0.01"
          />
          <FloatingField
            label="测速并发"
            value={threads}
            onChange={setThreads}
            disabled={isRunning}
            type="number"
          />
          <FloatingField
            label="数据中心"
            value={colo}
            onChange={setColo}
            disabled={isRunning}
          />
          <FloatingField
            label="负载数量"
            value={ips}
            onChange={setIps}
            disabled={isRunning}
            type="number"
          />
          <FloatingField
            label="最大负载槽数"
            value={maxStickySlots}
            onChange={setMaxStickySlots}
            disabled={isRunning}
            type="number"
          />
          <FloatingField
            label="TLS 端口"
            value={tlsPort}
            onChange={setTlsPort}
            disabled={isRunning}
            type="number"
          />
          <FloatingField
            label="HTTP 端口"
            value={httpPort}
            onChange={setHttpPort}
            disabled={isRunning}
            type="number"
          />
        </div>

        <FloatingField
          label="测速地址"
          value={httpUrl}
          onChange={setHttpUrl}
          disabled={isRunning}
        />

        <FloatingField
          label="本地服务"
          value={addr}
          onChange={setAddr}
          disabled={isRunning}
        />

        {/* 启动 / 停止按钮 */}
        <div className="pt-1">
          {!connected ? (
            <div className="py-2 text-center text-[12px] text-[#9E9E9E]">
              等待连接...
            </div>
          ) : isRunning ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={actionInProgress}
                onClick={handleToggleScanPause}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-full py-2.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer ${
                  isScanPaused ? 'bg-[#1976D2]' : 'bg-[#ED6C02]'
                }`}
              >
                {isScanPaused ? (
                  <Play className="h-4 w-4 fill-current" />
                ) : (
                  <Pause className="h-4 w-4 fill-current" />
                )}
                <span>{isScanPaused ? '继续优选' : '暂停优选'}</span>
              </button>
              <button
                type="button"
                disabled={actionInProgress}
                onClick={handleStop}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-full bg-[#D32F2F] py-2.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer"
              >
                {actionInProgress ? (
                  <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                ) : (
                  <Square className="h-4 w-4 fill-current" />
                )}
                <span>{actionInProgress ? '停止中...' : '停止'}</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={actionInProgress}
              onClick={handleStart}
              className="flex w-full items-center justify-center gap-2 rounded-full bg-[#388E3C] py-2.5 text-[14px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60 cursor-pointer"
            >
              {actionInProgress ? (
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
              ) : (
                <Play className="h-4 w-4 fill-current" />
              )}
              <span>{actionInProgress ? '启动中...' : '启动'}</span>
            </button>
          )}
        </div>

        {/* 状态卡片 */}
        <div className="overflow-hidden rounded-xl border border-[#2A2F3A] bg-[#161B22]">
          {isRunning ? (
            <div
              className={`flex items-center justify-center gap-1.5 border-b px-3 py-2 text-[12px] ${
                isScanPaused
                  ? 'border-[#F57C00] bg-[#FFA726]/15 text-[#FFA726]'
                  : 'border-[#388E3C] bg-[#66BB6A]/15 text-[#66BB6A]'
              }`}
            >
              {isScanPaused ? (
                <PauseCircle className="h-4 w-4" />
              ) : (
                <PlayCircle className="h-4 w-4" />
              )}
              <span className="tabular-nums">{formatUptime(uptime)}</span>
              {isScanPaused && <span>· 优选已暂停</span>}
            </div>
          ) : connected ? (
            <div className="flex items-center justify-center gap-1.5 border-b border-[#1976D2] bg-[#42A5F5]/15 px-3 py-2 text-[12px] text-[#42A5F5]">
              <PauseCircle className="h-4 w-4" />
              <span>已就绪</span>
            </div>
          ) : (
            <div className="flex items-center justify-center gap-1.5 border-b border-[#F57C00] bg-[#FFA726]/15 px-3 py-2 text-[12px] text-[#FFA726]">
              <AlertTriangle className="h-4 w-4" />
              <span>未就绪</span>
            </div>
          )}

          <div className="space-y-2 p-3">
            <div className="flex items-center gap-2">
              <Server className="h-[18px] w-[18px] shrink-0 text-[#66BB6A]" />
              <div className="h-1.5 flex-1 overflow-hidden rounded-lg bg-[#2A2F3A]">
                <div
                  className="h-full bg-[#66BB6A] transition-all duration-300"
                  style={{ width: `${primaryPct}%` }}
                />
              </div>
              <span className="w-[50px] text-right text-[12px] text-[#E0E0E0] tabular-nums">
                {primaryCount}/{primaryTarget}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <Cloud className="h-[18px] w-[18px] shrink-0 text-[#42A5F5]" />
              <div className="h-1.5 flex-1 overflow-hidden rounded-lg bg-[#2A2F3A]">
                <div
                  className="h-full bg-[#42A5F5] transition-all duration-300"
                  style={{ width: `${backupPct}%` }}
                />
              </div>
              <span className="w-[50px] text-right text-[12px] text-[#E0E0E0] tabular-nums">
                {backupCount}/{backupTarget}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <Pin className="h-[18px] w-[18px] shrink-0 text-[#AB47BC]" />
              <div className="h-1.5 flex-1 overflow-hidden rounded-lg bg-[#2A2F3A]">
                <div
                  className="h-full bg-[#AB47BC] transition-all duration-300"
                  style={{ width: `${stickyPct}%` }}
                />
              </div>
              <span className="w-[50px] text-right text-[12px] text-[#E0E0E0] tabular-nums">
                {stickyCount}/{primaryTarget}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 日志面板 */}
      <div className="mx-4 mb-4 flex min-h-[250px] flex-1 flex-col overflow-hidden rounded-xl border border-[#2A2F3A] bg-[#161B22]">
        <div className="flex items-center px-3 py-2">
          <FileText className="h-3.5 w-3.5 text-[#BDBDBD]" />
          <span className="ml-1.5 text-[12px] text-[#BDBDBD]">日志</span>
          <span className="flex-1" />
          <span className="text-[11px] text-[#9E9E9E] tabular-nums">
            {logs.length}/500
          </span>
          <button
            type="button"
            onClick={() => void service.clearLogs()}
            title="清空日志"
            className="ml-2 rounded-lg p-1 text-[#9E9E9E] hover:bg-[#2A2F3A] hover:text-[#E0E0E0] cursor-pointer"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
        <div className="h-px bg-[#2A2F3A]" />
        <div className="flex-1 overflow-y-auto px-2 py-1">
          {logs.length === 0 ? (
            <div className="flex h-full items-center justify-center p-4 text-[13px] text-[#9E9E9E]">
              暂无日志
            </div>
          ) : (
            logs.map((entry, idx) => {
              const levelStyle =
                entry.level === 'ERROR'
                  ? 'text-[#EF5350] bg-[#EF5350]/15'
                  : entry.level === 'WARN'
                    ? 'text-[#FFA726] bg-[#FFA726]/15'
                    : 'text-[#9E9E9E] bg-[#9E9E9E]/15';
              return (
                <div
                  key={`${entry.timestamp}-${idx}`}
                  className="flex h-[22px] items-center px-2 text-[10px]"
                >
                  <span className="shrink-0 text-[#9E9E9E] tabular-nums">
                    {entry.timestamp}
                  </span>
                  <span
                    className={`ml-1.5 shrink-0 rounded px-1 text-[9px] leading-tight ${levelStyle}`}
                  >
                    {entry.level.padEnd(5, ' ')}
                  </span>
                  <span
                    className="ml-1.5 truncate text-[#E0E0E0]"
                    title={entry.message}
                  >
                    {entry.message}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
