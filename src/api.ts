import express, { Router } from 'express';
import type { Database } from './db.js';
import { config } from './config.js';
import { TwiggyError } from './errors.js';
import { onUser } from './events.js';
import { rateLimit, requireUser } from './http.js';
import { createEvalUser, login, signup } from './services/auth.js';
import { addToCart, removeFromCart, viewCart } from './services/cart.js';
import { getMenu, searchRestaurants } from './services/catalog.js';
import { cancelOrder, orderHistory, placeOrder, previewOrder, trackOrder } from './services/orders.js';
import { publicProfile, updateProfile } from './services/users.js';

const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
const bool = (v: unknown) => (v === undefined ? undefined : v === 'true' || v === true);

/** Twiggy Commerce API (REST). Same service layer the MCP tools use, so rules cannot diverge. */
export function commerceRouter(ctx: Database): Router {
  const r = Router();
  const auth = requireUser(ctx);

  // ---- auth & profile (M1)
  r.post('/auth/signup', rateLimit(20), (req, res) => {
    const { user, token } = signup(ctx, req.body ?? {});
    res.status(201).json({ token, profile: publicProfile(ctx, user) });
  });
  r.post('/auth/login', rateLimit(30), (req, res) => {
    const { user, token } = login(ctx, req.body?.email, req.body?.password);
    res.json({ token, profile: publicProfile(ctx, user) });
  });
  r.get('/me', auth, (req, res) => res.json(publicProfile(ctx, req.user!)));
  r.put('/me', auth, (req, res) => res.json(publicProfile(ctx, updateProfile(ctx, req.user!.id, req.body ?? {}))));

  // ---- test hook required by the brief
  r.post('/eval/token', rateLimit(120), (req, res) => {
    if (!config.evalTokenEnabled) throw new TwiggyError('NOT_FOUND', 'Not found.');
    const { token, user } = createEvalUser(ctx, req.body ?? {});
    res.status(201).json({ token, user_id: user.id });
  });

  // ---- catalogue (M2)
  r.get('/restaurants', auth, (req, res) => {
    const q = req.query;
    res.json(searchRestaurants(ctx, req.user!.id, {
      query: q.query as string, cuisine: q.cuisine as string, max_price: num(q.max_price), min_rating: num(q.min_rating),
      max_eta_minutes: num(q.max_eta_minutes), min_spice: num(q.min_spice), max_spice: num(q.max_spice), veg_only: bool(q.veg_only),
      include_closed: bool(q.include_closed), sort: q.sort as any, limit: num(q.limit),
    }));
  });
  r.get('/restaurants/:id/menu', auth, (req, res) =>
    res.json(getMenu(ctx, req.user!.id, String(req.params.id), { query: req.query.query as string, max_price: num(req.query.max_price), max_spice: num(req.query.max_spice) })));

  // ---- cart
  r.get('/cart', auth, (req, res) => res.json(viewCart(ctx, req.user!.id)));
  r.post('/cart/items', auth, (req, res) => res.json(addToCart(ctx, req.user!.id, req.body ?? {})));
  r.delete('/cart/items/:dishId', auth, (req, res) => res.json(removeFromCart(ctx, req.user!.id, String(req.params.dishId))));
  r.delete('/cart', auth, (req, res) => res.json(removeFromCart(ctx, req.user!.id)));

  // ---- orders: preview → place (confirmation id required), track, cancel
  r.post('/orders/preview', auth, (req, res) => res.json(previewOrder(ctx, req.user!.id, req.body ?? {})));
  r.post('/orders', auth, (req, res) => res.status(201).json(placeOrder(ctx, req.user!.id, req.body ?? {})));
  r.get('/orders', auth, (req, res) => res.json({ orders: orderHistory(ctx, req.user!.id, num(req.query.limit) ?? 10) }));
  r.get('/orders/:id', auth, (req, res) => res.json(trackOrder(ctx, req.user!.id, String(req.params.id))));
  r.post('/orders/:id/cancel', auth, (req, res) => res.json(cancelOrder(ctx, req.user!.id, String(req.params.id))));

  // ---- live cart + order updates (Server-Sent Events). Browser uses fetch() so it can send the bearer header.
  r.get('/events', auth, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
    send({ type: 'cart', cart: viewCart(ctx, req.user!.id) });
    const off = onUser(req.user!.id, send);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => { off(); clearInterval(ping); });
  });

  return r;
}
export const json = () => express.json({ limit: '256kb' });
