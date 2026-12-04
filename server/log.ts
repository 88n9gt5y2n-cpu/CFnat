import type { LogEntry } from './types.ts';

const MAX_LOG_ENTRIES = 500;

let startTimeMs: number | null = null;
const logs: LogEntry[] = [];

function formatTime(): string {
  if (startTimeMs === null) {
    startTimeMs = Date.now();
  }
  const totalSecs = Math.max(0, Math.floor((Date.now() - startTimeMs) / 1000));
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function resetStartTime(): void {
  startTimeMs = Date.now();
}

export function pushLog(level: string, message: string): void {
  const timestamp = formatTime();
  if (logs.length >= MAX_LOG_ENTRIES) {
    logs.shift();
  }
  logs.push({ timestamp, level, message });
}

export function getLogs(): LogEntry[] {
  return [...logs];
}

export function clearLogs(): void {
  logs.length = 0;
}
