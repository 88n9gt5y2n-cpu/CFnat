export interface IpInfo {
  ip: string;
  colo: string | null;
  delay: number;
  loss: number;
  samples: number;
}

export interface StatusInfo {
  running: boolean;
  scan_paused: boolean;
  uptime_secs: number;
  health_check_interval: number;
  next_health_check: number;
  primary_count: number;
  primary_target: number;
  backup_count: number;
  backup_target: number;
  primary_ips: IpInfo[];
  backup_ips: IpInfo[];
  sticky_ips: string[];
}

export interface ServiceConfig {
  ip_file: string;
  http: string;
  delay_limit: number;
  tlr: number;
  ips: number;
  threads: number;
  tls_port: number;
  http_port: number;
  colo: string[] | null;
  addr: string;
  max_sticky_slots: number;
}

export interface StartRequest {
  ip_file?: string;
  ip_content?: string[];
  http?: string;
  delay_limit?: number;
  tlr?: number;
  ips?: number;
  threads?: number;
  tls_port?: number;
  http_port?: number;
  colo?: string[] | null;
  addr?: string;
  max_sticky_slots?: number;
}

export interface ApiResponse {
  success: boolean;
  message: string;
}

export interface LogEntry {
  timestamp: string;
  level: string;
  message: string;
}

export const GLOBAL_CONFIG = {
  sampleWindow: 50,
  alpha: 2.0 / 51.0,
  delayAlpha: 0.25,
  evictThreshold: 4,
  maxBackupTarget: 10,
  pingTimes: 3,
  healthCheckConcurrency: 6,
  healthCheckIntervalMs: 15_000,
  warmingDurationMs: 20_000,
  stickyBaseIntervalMs: 10_000,
  stickyIncrementIntervalMs: 5_000,
  stickySlotTtlMs: 15_000,
  stickySlotExpandIntervalMs: 2_000,
  requestTimeoutMs: 2_500,
} as const;

export const DEFAULT_SERVICE_CONFIG: ServiceConfig = {
  ip_file: 'ip.txt',
  http: 'http://cp.cloudflare.com/cdn-cgi/trace',
  delay_limit: 500,
  tlr: 0.1,
  ips: 10,
  threads: 16,
  tls_port: 443,
  http_port: 80,
  colo: null,
  addr: '127.6.6.6:1234',
  max_sticky_slots: 5,
};
