import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { ServiceState } from './server/service.ts';
import type { StartRequest } from './server/types.ts';
import { clearLogs, getLogs } from './server/log.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';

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

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendUpdate = () => {
    const payload = JSON.stringify({
      status: service.buildFullStatus(),
      config: service.getConfig(),
    });
    res.write(`data: ${payload}\n\n`);
  };

  sendUpdate();
  const dataTimer = setInterval(sendUpdate, 1000);
  const keepAliveTimer = setInterval(() => {
    res.write(': keep-alive\n\n');
  }, 10000);

  req.on('close', () => {
    clearInterval(dataTimer);
    clearInterval(keepAliveTimer);
  });
});

async function startServer(): Promise<void> {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*path}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`CFnat server listening on http://${HOST}:${PORT}`);
  });
}

void startServer();
