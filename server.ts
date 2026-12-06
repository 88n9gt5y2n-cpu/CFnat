import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { ServiceState } from './server/service.ts';
import type { StartRequest } from './server/types.ts';
import { clearLogs, getLogs } from './server/log.ts';
import { EMBEDDED_ASSETS } from './server/embedded_assets.ts';
import {
  testWebsiteThroughIp,
  validatePublicIp,
  validatePublicSiteUrl,
} from './server/site_test.ts';

function resolveCurrentDir(): string {
  if (typeof __dirname !== 'undefined') return __dirname;
  return path.dirname(fileURLToPath(import.meta.url));
}

function isRunningAsSea(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sea = process.getBuiltinModule?.('node:sea') as
      | { isSea?: () => boolean }
      | undefined;
    return Boolean(sea?.isSea?.());
  } catch {
    return false;
  }
}

const currentDir = resolveCurrentDir();
const runningAsSea = isRunningAsSea();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || (runningAsSea ? '127.0.0.1' : '0.0.0.0');
const IS_PROD = runningAsSea || process.env.NODE_ENV === 'production';

const service = new ServiceState();
const app = express();

app.use(express.json({ limit: '5mb' }));

// Match src/api/routes.rs origin_guard on POST /api/*
function originGuard(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && host) {
      const idx = origin.indexOf('://');
      const authority = idx >= 0 ? origin.slice(idx + 3) : '';
      if (authority !== host) {
        res.status(403).send('cross-origin request rejected');
        return;
      }
    }
  }
  next();
}

app.use('/api', originGuard);

app.get('/api/status', (_req, res) => {
  res.json(service.buildFullStatus());
});

app.get('/api/config', (_req, res) => {
  res.json(service.getConfig());
});

app.post('/api/start', async (req, res) => {
  const body = (req.body ?? {}) as StartRequest;
  const result = await service.startWithIps(body);
  res.json(result);
});

app.post('/api/stop', async (_req, res) => {
  const result = await service.stop();
  res.json(result);
});

app.post('/api/scan/pause', (_req, res) => {
  res.json(service.setScanPaused(true));
});

app.post('/api/scan/resume', (_req, res) => {
  res.json(service.setScanPaused(false));
});

app.get('/api/health', (_req, res) => {
  res.json({ success: true, message: '服务运行正常' });
});

app.get('/api/logs', (_req, res) => {
  res.json(getLogs());
});

app.post('/api/logs/clear', (_req, res) => {
  clearLogs();
  res.json({ success: true, message: '日志已清空' });
});

app.post('/api/site-test', async (req, res) => {
  const { url, ip } = (req.body ?? {}) as { url?: string; ip?: string };
  const urlCheck = validatePublicSiteUrl(url ?? '');
  if (!urlCheck.ok) {
    res.json({ success: false, message: urlCheck.error });
    return;
  }

  let targetIp = typeof ip === 'string' ? ip.trim() : '';
  if (targetIp) {
    if (!validatePublicIp(targetIp)) {
      res.json({ success: false, message: '指定的目标 IP 无效或为保留地址' });
      return;
    }
  } else {
    const status = service.buildFullStatus();
    targetIp =
      status.primary_ips[0]?.ip ?? status.backup_ips[0]?.ip ?? '';
    if (!targetIp) {
      res.json({
        success: false,
        message: '暂无可用的优选 IP，请先启动服务或手动指定测试 IP',
      });
      return;
    }
  }

  const cfg = service.getConfig();
  const portOverride =
    urlCheck.parsed.protocol === 'https:' ? cfg.tls_port : cfg.http_port;
  const result = await testWebsiteThroughIp(
    urlCheck.parsed,
    targetIp,
    portOverride,
  );
  res.json({ success: result.success, result, message: result.error });
});

app.post('/api/site-batch', async (req, res) => {
  const { url } = (req.body ?? {}) as { url?: string };
  const urlCheck = validatePublicSiteUrl(url ?? '');
  if (!urlCheck.ok) {
    res.json({ success: false, message: urlCheck.error });
    return;
  }

  const status = service.buildFullStatus();
  const ips = status.primary_ips.slice(0, 10).map((item) => item.ip);
  if (ips.length === 0) {
    res.json({
      success: false,
      message: '主队列暂无可用 IP，请先启动服务并等待优选完成',
    });
    return;
  }

  const cfg = service.getConfig();
  const portOverride =
    urlCheck.parsed.protocol === 'https:' ? cfg.tls_port : cfg.http_port;
  const results = await Promise.all(
    ips.map((targetIp) =>
      testWebsiteThroughIp(urlCheck.parsed, targetIp, portOverride),
    ),
  );
  results.sort((a, b) => {
    if (a.success !== b.success) return a.success ? -1 : 1;
    return (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity);
  });
  res.json({ success: true, results });
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let lastSentAt = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;

  const sendUpdate = () => {
    lastSentAt = Date.now();
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    const payload = JSON.stringify({
      status: service.buildFullStatus(),
      config: service.getConfig(),
    });
    res.write(`data: ${payload}\n\n`);
  };

  const triggerUpdate = () => {
    const elapsed = Date.now() - lastSentAt;
    if (elapsed >= 200) {
      sendUpdate();
    } else if (!pendingTimer) {
      pendingTimer = setTimeout(sendUpdate, 200 - elapsed);
    }
  };

  sendUpdate();
  const unsubscribe = service.onStatusChange(triggerUpdate);
  const dataTimer = setInterval(sendUpdate, 1000);
  const keepAliveTimer = setInterval(() => {
    res.write(': keep-alive\n\n');
  }, 10000);

  req.on('close', () => {
    unsubscribe();
    if (pendingTimer) clearTimeout(pendingTimer);
    clearInterval(dataTimer);
    clearInterval(keepAliveTimer);
  });
});

async function startServer(): Promise<void> {
  if (!IS_PROD) {
    const vitePkg = 'vite';
    const { createServer: createViteServer } = await import(vitePkg);
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (Object.keys(EMBEDDED_ASSETS).length > 0) {
    app.get('/{*path}', (req, res) => {
      const reqPath = req.path === '/' ? '/index.html' : req.path;
      const asset = EMBEDDED_ASSETS[reqPath] ?? EMBEDDED_ASSETS['/index.html'];
      if (!asset) {
        res.status(404).send('Not found');
        return;
      }
      res.setHeader('Content-Type', asset.mime);
      res.send(Buffer.from(asset.base64, 'base64'));
    });
  } else {
    const distDir = path.join(currentDir, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('/{*path}', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(PORT, HOST, () => {
    console.log(`CFnat server listening on http://${HOST}:${PORT}`);
  });
}

void startServer();
