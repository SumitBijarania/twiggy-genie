import { Router } from 'express';
import type express from 'express';
import type { Database } from '../db.js';
import { config } from '../config.js';
import { TwiggyError } from '../errors.js';
import { json } from '../api.js';
import { requireUser } from '../http.js';
import { viewCart } from '../services/cart.js';
import { getConvo, runTurn, type AgentEvent } from './runtime.js';

/** POST /api/chat: one Genie turn. Streams Server-Sent Events by default; send {"stream": false} for a single JSON reply (used by evals). */
export function mountAgent(app: express.Express, ctx: Database) {
  const r = Router();
  r.post('/chat', json(), requireUser(ctx), async (req, res, next) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 2000) return next(new TwiggyError('BAD_REQUEST', 'message must be 1-2000 characters.'));
    const convo = getConvo(req.user!.id, req.body?.conversation_id);
    if (convo.busy) return next(new TwiggyError('CONFLICT', 'Genie is still answering the previous message in this conversation.'));
    convo.busy = true;
    const baseUrl = config.publicBaseUrl ?? `http://127.0.0.1:${req.socket.localPort}`;
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const wantStream = req.body?.stream !== false;
    const events: AgentEvent[] = [];
    try {
      if (wantStream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
        send({ type: 'conversation', id: convo.id });
        try { await runTurn({ ctx, baseUrl, token: req.token!, emit: send, signal: ac.signal }, convo, message); }
        catch (e) { console.error('[chat]', e); send({ type: 'error', message: 'Genie hit a problem answering that. Please try again.' }); }
        res.end();
      } else {
        const t0 = performance.now();
        const { reply } = await runTurn({ ctx, baseUrl, token: req.token!, emit: (e) => events.push(e), signal: ac.signal }, convo, message);
        const done = events.find((e) => e.type === 'done') as Extract<AgentEvent, { type: 'done' }>;
        res.json({
          conversation_id: convo.id, reply, mode: done.mode, latency_ms: Math.round(performance.now() - t0), usage: done.usage,
          tool_calls: events.filter((e) => e.type === 'tool_result').map((e: any) => ({ name: e.name, ok: e.ok, ms: e.ms, summary: e.summary })),
          tool_call_count: done.tool_calls,
          awaiting_confirmation: convo.pending ? { total: convo.pending.total, needs_second_confirmation: convo.pending.flags.length > 0 } : null,
          notices: events.filter((e) => e.type === 'notice').map((e: any) => e.text),
          cart: viewCart(ctx, req.user!.id),
        });
      }
    } catch (e) { if (wantStream) { try { res.end(); } catch { /* closed */ } } else next(e); }
    finally { convo.busy = false; }
  });
  app.use('/api', r);
}
