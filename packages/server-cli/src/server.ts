import * as http from 'http';
import { FlagStore } from './store';
import { evaluateFlag } from './evaluator';
import { renderDashboardHtml } from './ui';
import { FeatureFlag } from './types';

export interface ServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  redisUrl?: string;
  /** If set (or FLAGS_LOCAL_TOKEN env), PUT/DELETE require `Authorization: Bearer <token>`. */
  token?: string;
}

export function createFlagsServer(options: ServerOptions = {}) {
  const port = options.port || 4040;
  const host = options.host || '127.0.0.1';
  const authToken = options.token || process.env.FLAGS_LOCAL_TOKEN || '';
  const isAuthorized = (req: http.IncomingMessage) => {
    if (!authToken) return true;
    const header = req.headers.authorization || '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : '';
    const a = Buffer.from(provided); const b = Buffer.from(authToken);
    return a.length === b.length && require('crypto').timingSafeEqual(a, b);
  };
  const store = new FlagStore({ dbPath: options.dbPath, redisUrl: options.redisUrl });

  const sseClients: Set<http.ServerResponse> = new Set();

  store.subscribe(() => {
    const data = JSON.stringify(store.getAll());
    for (const client of sseClients) {
      client.write(`data: ${data}\n\n`);
    }
  });

  const server = http.createServer(async (req, res) => { try {
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Environment');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // 1. Web Dashboard UI
    if (pathname === '/' || pathname === '/dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderDashboardHtml());
      return;
    }

    // 2. SSE Real-Time Stream
    if (pathname === '/api/v1/flags/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });
      res.write(`data: ${JSON.stringify(store.getAll())}\n\n`);
      sseClients.add(res);

      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    // 3. GET /api/v1/flags
    if (pathname === '/api/v1/flags' && req.method === 'GET') {
      const tag = url.searchParams.get('tag');
      let flags = store.getAll();
      if (tag) {
        flags = flags.filter(f => f.tags && f.tags.includes(tag));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(flags));
      return;
    }

    // 4. POST /api/v1/evaluate
    if (pathname === '/api/v1/evaluate' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const flagId = body.flagId || body.flag;
      const context = body.context || {};
      const flag = store.get(flagId);

      if (!flag) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Flag '${flagId}' not found`, enabled: false }));
        return;
      }

      const result = evaluateFlag(flag, context);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    // 5. POST /api/v1/evaluate-all
    if (pathname === '/api/v1/evaluate-all' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const context = body.context || {};
      const flags = store.getAll();
      const results: Record<string, boolean> = {};

      for (const flag of flags) {
        results[flag.id] = evaluateFlag(flag, context).enabled;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(results));
      return;
    }

    // 6. PUT /api/v1/flags/:id
    if (pathname.startsWith('/api/v1/flags/') && req.method === 'PUT') {
      if (!isAuthorized(req)) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Unauthorized' })); return; }
      const id = pathname.substring('/api/v1/flags/'.length);
      const body: FeatureFlag = await parseJsonBody(req);
      body.id = id;
      await store.set(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, flag: body }));
      return;
    }

    // 7. DELETE /api/v1/flags/:id
    if (pathname.startsWith('/api/v1/flags/') && req.method === 'DELETE') {
      if (!isAuthorized(req)) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Unauthorized' })); return; }
      const id = pathname.substring('/api/v1/flags/'.length);
      const deleted = await store.delete(id);
      res.writeHead(deleted ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: deleted }));
      return;
    }

    // 8. Healthcheck
    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', flagsCount: store.getAll().length }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  } catch (err: any) {
    if (!res.headersSent) { res.writeHead(err?.statusCode || 400, { 'Content-Type': 'application/json' }); }
    res.end(JSON.stringify({ error: err?.message || 'Bad request' }));
  }
  });

  return {
    server,
    store,
    start: () => {
      server.listen(port, host, () => {
        console.log(`\n🚀 [flags-local] Server running on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
        console.log(`🌐 Dashboard:  http://localhost:${port}`);
        console.log(`📡 API Stream: http://localhost:${port}/api/v1/flags/stream`);
        if (options.redisUrl) {
          console.log(`🔄 Backend:    Redis Cluster (${options.redisUrl})\n`);
        } else {
          console.log(`🗄️  Backend:    SQLite Database (${options.dbPath || 'flags.db'})\n`);
        }
      });
    }
  };
}

const MAX_BODY_BYTES = 1_000_000;
function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = '';
    let oversized = false;
    req.on('data', chunk => {
      if (oversized) return; // drain and discard without buffering
      body += chunk;
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) oversized = true;
    });
    req.on('end', () => {
      if (oversized) {
        const err: any = new Error('Payload too large'); err.statusCode = 413; reject(err); return;
      }
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}
