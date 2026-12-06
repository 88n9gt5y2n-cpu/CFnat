import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConfigData, LogEntry, StartParams, StatusData } from '../types';

const STOPPED_STATUS: StatusData = {
  running: false,
  scan_paused: false,
  uptime_secs: 0,
  health_check_interval: 15,
  next_health_check: 0,
  primary_count: 0,
  primary_target: 0,
  backup_count: 0,
  backup_target: 0,
  primary_ips: [],
  backup_ips: [],
  sticky_ips: [],
};

export interface CfnatServiceHook {
  status: StatusData | null;
  config: ConfigData | null;
  logs: LogEntry[];
  connected: boolean;
  isRunning: boolean;
  isScanPaused: boolean;
  lastError: string | null;
  startService: (params: StartParams) => Promise<{ ok: boolean; error: string | null }>;
  stopService: () => Promise<{ ok: boolean; error: string | null }>;
  toggleScanPause: () => Promise<{ ok: boolean; paused: boolean; error: string | null }>;
  fetchLogs: () => Promise<void>;
  clearLogs: () => Promise<boolean>;
}

export function useCfnatService(): CfnatServiceHook {
  const [status, setStatus] = useState<StatusData | null>(null);
  const [config, setConfig] = useState<ConfigData | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [connected, setConnected] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const eventSourceRef = useRef<EventSource | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const disposedRef = useRef(false);

  const fetchLogs = useCallback(async () => {
    try {
      const res = await fetch('/api/logs');
      if (res.ok && !disposedRef.current) {
        const data = (await res.json()) as LogEntry[];
        setLogs(data);
      }
    } catch {
      // ignore transient network errors
    }
  }, []);

  const fetchConfig = useCallback(async () => {
    try {
      const res = await fetch('/api/config');
      if (res.ok && !disposedRef.current) {
        const data = (await res.json()) as ConfigData;
        setConfig(data);
        setConnected(true);
      }
    } catch {
      // ignore
    }
  }, []);

  const connectStream = useCallback(() => {
    if (disposedRef.current) return;

    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    const es = new EventSource('/api/stream');
    eventSourceRef.current = es;

    es.onmessage = (event) => {
      if (disposedRef.current) return;
      try {
        const data = JSON.parse(event.data) as { status?: StatusData; config?: ConfigData };
        if (data.status) setStatus(data.status);
        if (data.config) setConfig(data.config);
        setConnected(true);
        reconnectAttemptsRef.current = 0;
      } catch {
        // ignore parse errors
      }
    };

    es.onerror = () => {
      if (disposedRef.current) return;
      es.close();
      eventSourceRef.current = null;
      setConnected(false);
      setStatus(null);

      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      const attempts = reconnectAttemptsRef.current;
      const delayMs = attempts >= 5 ? 15000 : 500 << attempts;
      reconnectAttemptsRef.current += 1;
      reconnectTimerRef.current = window.setTimeout(() => {
        connectStream();
      }, delayMs);
    };
  }, []);

  useEffect(() => {
    disposedRef.current = false;
    connectStream();
    void fetchLogs();

    return () => {
      disposedRef.current = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [connectStream, fetchLogs]);

  const isRunning = status?.running ?? false;
  const isScanPaused = status?.scan_paused ?? false;

  useEffect(() => {
    const intervalMs = isRunning ? 2000 : 5000;
    const timer = window.setInterval(() => {
      void fetchLogs();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [fetchLogs, isRunning]);

  const startService = useCallback(
    async (params: StartParams): Promise<{ ok: boolean; error: string | null }> => {
      setLastError(null);
      try {
        const cleanBody: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined && v !== null) {
            cleanBody[k] = v;
          }
        }
        const res = await fetch('/api/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cleanBody),
        });
        if (!res.ok) {
          const err = `HTTP ${res.status}`;
          setLastError(err);
          return { ok: false, error: err };
        }
        const result = (await res.json()) as { success: boolean; message?: string };
        if (result.success) {
          connectStream();
          await fetchConfig();
          await fetchLogs();
          return { ok: true, error: null };
        }
        const err = result.message && result.message.length > 0 ? result.message : null;
        setLastError(err);
        return { ok: false, error: err };
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        setLastError(err);
        return { ok: false, error: err };
      }
    },
    [connectStream, fetchConfig, fetchLogs],
  );

  const stopService = useCallback(async (): Promise<{ ok: boolean; error: string | null }> => {
    setLastError(null);
    try {
      const res = await fetch('/api/stop', { method: 'POST' });
      if (!res.ok) {
        const err = `HTTP ${res.status}`;
        setLastError(err);
        return { ok: false, error: err };
      }
      const result = (await res.json()) as { success: boolean; message?: string };
      if (result.success) {
        setStatus(STOPPED_STATUS);
        connectStream();
        await fetchLogs();
        return { ok: true, error: null };
      }
      const err = result.message && result.message.length > 0 ? result.message : null;
      setLastError(err);
      return { ok: false, error: err };
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      setLastError(err);
      return { ok: false, error: err };
    }
  }, [connectStream, fetchLogs]);

  const toggleScanPause = useCallback(async (): Promise<{
    ok: boolean;
    paused: boolean;
    error: string | null;
  }> => {
    setLastError(null);
    const wantPause = !isScanPaused;
    try {
      const res = await fetch(wantPause ? '/api/scan/pause' : '/api/scan/resume', {
        method: 'POST',
      });
      if (!res.ok) {
        const err = `HTTP ${res.status}`;
        setLastError(err);
        return { ok: false, paused: isScanPaused, error: err };
      }
      const result = (await res.json()) as {
        success: boolean;
        paused?: boolean;
        message?: string;
      };
      if (result.success) {
        const paused = Boolean(result.paused);
        setStatus((prev) => (prev ? { ...prev, scan_paused: paused } : prev));
        await fetchLogs();
        return { ok: true, paused, error: null };
      }
      const err = result.message && result.message.length > 0 ? result.message : null;
      setLastError(err);
      return { ok: false, paused: isScanPaused, error: err };
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      setLastError(err);
      return { ok: false, paused: isScanPaused, error: err };
    }
  }, [fetchLogs, isScanPaused]);

  const clearLogs = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch('/api/logs/clear', { method: 'POST' });
      if (res.ok) {
        const result = (await res.json()) as { success: boolean };
        if (result.success) {
          await fetchLogs();
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }, [fetchLogs]);

  return {
    status,
    config,
    logs,
    connected,
    isRunning,
    isScanPaused,
    lastError,
    startService,
    stopService,
    toggleScanPause,
    fetchLogs,
    clearLogs,
  };
}
