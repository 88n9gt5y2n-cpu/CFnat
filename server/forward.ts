import net from 'node:net';
import { LoadBalancer, Backend } from './loadbalancer.ts';
import { pushLog } from './log.ts';

const CONNECT_TIMEOUT_MS = 2500;
const PEEK_TIMEOUT_MS = 5000;
const FAST_FAIL_THRESHOLD_MS = 3000;
const FAST_FAIL_LIMIT = 3;

export function parseSocketAddr(addr: string): { host: string; port: number } | null {
  const trimmed = addr.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket < 0) return null;
    const host = trimmed.slice(1, closeBracket);
    const rest = trimmed.slice(closeBracket + 1);
    if (!rest.startsWith(':')) return null;
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || net.isIP(host) !== 6) return null;
    return { host, port };
  }

  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const host = trimmed.slice(0, lastColon);
  const port = Number(trimmed.slice(lastColon + 1));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || net.isIP(host) === 0) return null;
  return { host, port };
}

function raceConnect(
  backends: Backend[],
  port: number,
  lb: LoadBalancer,
): Promise<{ backend: Backend; socket: net.Socket } | null> {
  return new Promise((resolve) => {
    let resolved = false;
    let remaining = backends.length;
    const sockets: net.Socket[] = [];

    const finishWinner = (backend: Backend, socket: net.Socket) => {
      if (resolved) {
        socket.destroy();
        return;
      }
      resolved = true;
      lb.record(backend, null, 0);
      backend.recordSuccess();
      for (const s of sockets) {
        if (s !== socket) s.destroy();
      }
      resolve({ backend, socket });
    };

    const markFail = (b: Backend) => {
      lb.record(b, null, 1.0);
      b.recordFailure();
      if (b.consecutiveFailures() >= 3) {
        lb.removeBackendImmediately(b, '转发连接失败');
      } else {
        lb.checkAndEvict(b);
      }
      remaining -= 1;
      if (remaining === 0 && !resolved) {
        resolved = true;
        resolve(null);
      }
    };

    for (const b of backends) {
      const s = net.connect({ host: b.ip, port });
      sockets.push(s);
      s.setTimeout(CONNECT_TIMEOUT_MS);

      s.once('connect', () => {
        s.setTimeout(0);
        s.setNoDelay(true);
        finishWinner(b, s);
      });

      s.once('timeout', () => {
        s.destroy();
        markFail(b);
      });

      s.once('error', () => {
        s.destroy();
        markFail(b);
      });
    }
  });
}

export class ForwardServer {
  private server: net.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private warnedNoBackend = false;
  private _fault: string | null = null;

  get fault(): string | null {
    return this._fault;
  }

  async start(
    addr: string,
    lb: LoadBalancer,
    tlsPort: number,
    httpPort: number,
  ): Promise<void> {
    const parsed = parseSocketAddr(addr);
    if (!parsed) {
      throw new Error(`本地服务地址无效: ${addr}`);
    }

    const server = net.createServer((client) => {
      this.activeSockets.add(client);
      client.setNoDelay(true);
      client.once('close', () => this.activeSockets.delete(client));
      void this.handleClient(client, lb, tlsPort, httpPort);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        reject(new Error(`端口 ${addr} 无法绑定：${err.message}`));
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(parsed.port, parsed.host);
    });

    this.server = server;
    server.on('error', (err) => {
      if (!this._fault) {
        this._fault = err.message;
        pushLog('ERROR', `转发服务错误：${err.message}`);
      }
    });

    const bound = server.address();
    const displayAddr =
      bound && typeof bound === 'object' ? `${bound.address}:${bound.port}` : addr;
    pushLog('INFO', `转发服务 ${displayAddr} (TLS:${tlsPort}, HTTP:${httpPort})`);
  }

  private async handleClient(
    client: net.Socket,
    lb: LoadBalancer,
    tlsPort: number,
    httpPort: number,
  ): Promise<void> {
    const connectStart = Date.now();
    let firstChunk: Buffer | null = null;
    let targetPort = tlsPort;

    if (tlsPort !== httpPort) {
      firstChunk = await new Promise<Buffer | null>((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          resolve(null);
        }, PEEK_TIMEOUT_MS);

        const onData = (chunk: Buffer) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          cleanup();
          resolve(chunk);
        };
        const onEnd = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          cleanup();
          resolve(null);
        };
        const cleanup = () => {
          client.removeListener('data', onData);
          client.removeListener('end', onEnd);
          client.removeListener('error', onEnd);
        };

        client.once('data', onData);
        client.once('end', onEnd);
        client.once('error', onEnd);
      });

      if (!firstChunk || firstChunk.length === 0) {
        client.destroy();
        return;
      }
      targetPort = firstChunk[0] === 0x16 ? tlsPort : httpPort;
    }

    const collectBackends = (): Backend[] => {
      const list: Backend[] = [];
      while (list.length < 2) {
        const b = lb.select();
        if (!b) break;
        if (list.some((x) => x === b)) {
          lb.release(b);
          break;
        }
        list.push(b);
      }
      return list;
    };

    let backends = collectBackends();
    if (backends.length === 0) {
      const ready = await lb.waitForFirstBackend(1500);
      if (ready && !client.destroyed) {
        backends = collectBackends();
      }
    }

    if (backends.length === 0) {
      if (!this.warnedNoBackend) {
        this.warnedNoBackend = true;
        pushLog('WARN', '有客户端连接但无可用后端（正在扫描中）');
      }
      client.destroy();
      return;
    }
    this.warnedNoBackend = false;

    const winner = await raceConnect(backends, targetPort, lb);
    if (!winner) {
      for (const b of backends) {
        lb.release(b);
      }
      client.destroy();
      return;
    }

    const { backend, socket: upstream } = winner;
    for (const b of backends) {
      if (b !== backend) lb.release(b);
    }

    this.activeSockets.add(upstream);
    upstream.once('close', () => this.activeSockets.delete(upstream));

    const transferStart = Date.now();
    let recordedMetric = false;
    upstream.once('data', () => {
      if (!recordedMetric) {
        recordedMetric = true;
        lb.record(backend, Date.now() - transferStart, 0);
      }
    });

    if (firstChunk) {
      upstream.write(firstChunk);
    }

    client.pipe(upstream);
    upstream.pipe(client);

    let hadError = false;
    let cleaned = false;
    const finish = (isErr: boolean) => {
      if (isErr) hadError = true;
      if (cleaned) return;
      cleaned = true;

      client.destroy();
      upstream.destroy();

      lb.checkAndEvict(backend);
      lb.release(backend);

      const lifetime = Date.now() - connectStart;
      if (hadError && lifetime < FAST_FAIL_THRESHOLD_MS) {
        lb.record(backend, null, 1.0);
        backend.recordFastFail();
        if (backend.getFastFailCount() >= FAST_FAIL_LIMIT) {
          lb.removeBackendImmediately(backend, '连续快速断开');
        }
      } else if (!hadError) {
        backend.resetFastFail();
        backend.recordSuccess();
      }
    };

    // Client socket aborts/resets are normal browser behavior and must not poison backend loss metrics.
    client.on('error', () => finish(false));
    upstream.on('error', () => finish(true));
    client.on('close', () => finish(false));
    upstream.on('close', () => finish(false));
  }

  async stop(): Promise<void> {
    for (const s of this.activeSockets) {
      s.destroy();
    }
    this.activeSockets.clear();

    if (this.server) {
      const s = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        s.close(() => resolve());
      });
    }
  }
}
