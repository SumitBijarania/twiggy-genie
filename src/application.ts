import express from 'express';
import type { Server } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Database } from './db.js';
import { config } from './config.js';
import { commerceRouter, json } from './api.js';
import { bearer, errorHandler } from './http.js';
import { buildMcpServer } from './mcp/server.js';
import { authenticate, purge } from './services/auth.js';
import { tickAll } from './services/orders.js';
import { TwiggyError } from './errors.js';

export function createApp(ctx: Database, extra?: (app: express.Express) => void) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.get('/', (_req, res) => res.sendFile('index.html', { root: config.publicDir }));
  app.get('/healthz', (_req, res) => res.json({ ok: true, restaurants: ctx.catalog.restaurants.size, dishes: ctx.catalog.dishes.size }));
  app.get('/favicon.ico', (_req, res) => res.status(204).end());

  // ---- MCP over Streamable HTTP. Stateless: a fresh server per request, bound to the bearer token's user.
  app.post('/mcp', express.json({ limit: '1mb' }), async (req, res) => {
    let user;
    try { user = authenticate(ctx, bearer(req)); } catch (e) {
      res.status(401).set('WWW-Authenticate', 'Bearer realm="twiggy-mcp"').json({ jsonrpc: '2.0', error: { code: -32001, message: (e as TwiggyError).message }, id: null });
      return;
    }
    const server = buildMcpServer(ctx, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const notAllowed = (_req: express.Request, res: express.Response) =>
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. POST JSON-RPC to /mcp.' }, id: null });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  app.use('/api', json(), commerceRouter(ctx));
  extra?.(app);                       // agent routes + static UI are mounted by the caller
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint.' } }));
  app.use(errorHandler);
  return app;
}

/** Background work: advance order simulation, purge expired tokens/eval users. Returns a stop function. */
export function startBackground(ctx: Database) {
  const t1 = setInterval(() => { try { tickAll(ctx); } catch (e) { console.error('[tick]', e); } }, 1000);
  const t2 = setInterval(() => { try { purge(ctx); } catch (e) { console.error('[purge]', e); } }, 10 * 60_000);
  t1.unref(); t2.unref();
  return () => { clearInterval(t1); clearInterval(t2); };
}

export const listen = (app: express.Express, port: number) =>
  new Promise<Server>((resolve) => { const s = app.listen(port, () => resolve(s)); });

export { config };
