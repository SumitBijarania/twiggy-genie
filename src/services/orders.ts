import crypto from 'node:crypto';
import type { Database } from '../db.js';
import { tx } from '../db.js';
import { config } from '../config.js';
import { now } from '../clock.js';
import { emitUser } from '../events.js';
import { TwiggyError } from '../errors.js';
import { riskFlags, type RiskFlag } from '../domain/guardrails.js';
import { assertCartSafe, cartFingerprint, cartRows, viewCart, type CartView } from './cart.js';
import { addressOf, getUser } from './users.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type Status = (typeof STATUSES)[number] | 'CANCELLED';
const TERMINAL: Status[] = ['DELIVERED', 'CANCELLED'];

/**
 * Order simulator. All boundaries are in SIMULATED minutes since placement; one simulated minute
 * lasts 60/SIM_SPEED real seconds. Delivered at prep + travel, which is exactly the quoted ETA.
 */
function boundaries(prep: number, travel: number): Record<(typeof STATUSES)[number], number> {
  return { PLACED: 0, ACCEPTED: 0.5, PREPARING: 1, OUT_FOR_DELIVERY: prep, DELIVERED: prep + travel };
}
const simMinutesToMs = (m: number) => (m / config.simSpeed) * 60_000;

function statusAt(o: { placed_at: number; prep_minutes: number; travel_minutes: number }, t: number): (typeof STATUSES)[number] {
  const simMin = ((t - o.placed_at) / 60_000) * config.simSpeed;
  const b = boundaries(o.prep_minutes, o.travel_minutes);
  let s: (typeof STATUSES)[number] = 'PLACED';
  for (const st of STATUSES) if (simMin >= b[st]) s = st;
  return s;
}

export interface OrderView {
  order_id: string; status: Status; restaurant: { restaurant_id: string; name: string };
  items: { name: string; quantity: number; unit_price: number; line_total: number }[];
  total: number; placed_at: string; eta_minutes: number; minutes_remaining: number; expected_delivery_at: string;
  delivery_address: string; can_cancel: boolean; timeline: { status: Status; at: string }[]; idempotent_replay?: boolean;
}

function orderView(ctx: Database, row: any): OrderView {
  const events = ctx.db.prepare('SELECT status, at FROM order_events WHERE order_id=? ORDER BY id').all(row.id) as { status: Status; at: number }[];
  const items = JSON.parse(row.items);
  const expected = row.placed_at + simMinutesToMs(row.eta_minutes);
  const status = row.status as Status;
  const remainingMs = TERMINAL.includes(status) ? 0 : Math.max(0, expected - now());
  return {
    order_id: row.id, status,
    restaurant: { restaurant_id: row.restaurant_id, name: ctx.catalog.restaurants.get(row.restaurant_id)!.name },
    items, total: row.total, placed_at: new Date(row.placed_at).toISOString(), eta_minutes: row.eta_minutes,
    minutes_remaining: Math.ceil((remainingMs / 60_000) * config.simSpeed),
    expected_delivery_at: new Date(expected).toISOString(), delivery_address: row.address,
    can_cancel: status === 'PLACED' || status === 'ACCEPTED',
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}

/** Advance one order to where the clock says it should be, writing each skipped transition. */
export function syncOrder(ctx: Database, row: any): any {
  if (TERMINAL.includes(row.status)) return row;
  const target = statusAt(row, now());
  if (target === row.status) return row;
  const b = boundaries(row.prep_minutes, row.travel_minutes);
  const from = STATUSES.indexOf(row.status), to = STATUSES.indexOf(target);
  tx(ctx.db, () => {
    for (let i = from + 1; i <= to; i++) ctx.db.prepare('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)').run(row.id, STATUSES[i], row.placed_at + simMinutesToMs(b[STATUSES[i]]));
    ctx.db.prepare('UPDATE orders SET status=? WHERE id=?').run(target, row.id);
  });
  const fresh = ctx.db.prepare('SELECT * FROM orders WHERE id=?').get(row.id);
  emitUser(row.user_id, { type: 'order', order: orderView(ctx, fresh) });
  return fresh;
}

/** Called by the server on an interval so orders progress (and push to SSE) even when nobody polls. */
export function tickAll(ctx: Database) {
  const open = ctx.db.prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all();
  for (const o of open) syncOrder(ctx, o);
}

// ---------------------------------------------------------------- preview / confirm / place

export interface Preview {
  confirmation_id: string; expires_at: string; expires_in_seconds: number;
  requires_acknowledgement: RiskFlag[]; cart: CartView; summary_for_user: string; next_step: string;
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

export function previewOrder(ctx: Database, userId: string, opts: { budget?: number } = {}): Preview {
  const user = getUser(ctx, userId);
  assertCartSafe(ctx, user);
  if (opts.budget !== undefined && !(opts.budget > 0)) throw new TwiggyError('BAD_REQUEST', 'budget must be a positive number of rupees.');
  const cart = viewCart(ctx, userId, { budget: opts.budget });
  const flags = riskFlags(cart.total, { budget: cart.budget, highValueThreshold: config.highValueThreshold });
  const id = `cnf_${crypto.randomBytes(12).toString('base64url')}`;
  const expiresAt = now() + config.confirmationTtlSec * 1000;
  tx(ctx.db, () => {
    // A user has at most one live confirmation: a new preview supersedes older ones.
    ctx.db.prepare('DELETE FROM confirmations WHERE user_id=? AND used_at IS NULL').run(userId);
    ctx.db.prepare('INSERT INTO confirmations (id,user_id,fingerprint,total,flags,expires_at) VALUES (?,?,?,?,?,?)')
      .run(id, userId, cartFingerprint(ctx, userId), cart.total, JSON.stringify(flags), expiresAt);
  });
  const lines = cart.items.map((i) => `${i.quantity} × ${i.name} (${inr(i.line_total)})`).join(', ');
  const warn = flags.map((f) => (f === 'HIGH_VALUE' ? `this is above ${inr(config.highValueThreshold)}` : `this is above your budget of ${inr(cart.budget!)}`));
  return {
    confirmation_id: id, expires_at: new Date(expiresAt).toISOString(), expires_in_seconds: config.confirmationTtlSec,
    requires_acknowledgement: flags, cart,
    summary_for_user: `${cart.restaurant!.name}: ${lines}. Total ${inr(cart.total)}, arriving in about ${cart.eta_minutes} min to ${cart.delivery_address}.` + (warn.length ? ` Heads up: ${warn.join(' and ')}.` : ''),
    next_step: 'Show this preview to the user and wait for their explicit yes. Only then call place_order with this confirmation_id and user_confirmed=true' +
      (flags.length ? `, plus acknowledged_flags=${JSON.stringify(flags)} after the user has re-confirmed the amount.` : '.') +
      ' If the cart changes, this confirmation becomes invalid and you must call preview_order again.',
  };
}

export function placeOrder(ctx: Database, userId: string, p: { confirmation_id: string; user_confirmed: boolean; acknowledged_flags?: string[] }): OrderView {
  const invalid = () => new TwiggyError('CONFIRMATION_INVALID', 'That confirmation id is not valid for your account.', 'Call preview_order to get a fresh confirmation id.');
  const conf = ctx.db.prepare('SELECT * FROM confirmations WHERE id=?').get(String(p.confirmation_id ?? '')) as any;
  if (!conf || conf.user_id !== userId) throw invalid();
  if (conf.used_at) {
    const existing = ctx.db.prepare('SELECT * FROM orders WHERE confirmation_id=? AND user_id=?').get(conf.id, userId);
    if (existing) return { ...orderView(ctx, syncOrder(ctx, existing)), idempotent_replay: true };
    throw invalid();
  }
  if (conf.expires_at < now()) throw new TwiggyError('CONFIRMATION_EXPIRED', 'That confirmation has expired.', 'Call preview_order again and show the user the new preview.');
  if (p.user_confirmed !== true) throw new TwiggyError('USER_CONFIRMATION_REQUIRED', 'The user has not explicitly confirmed this order.', 'Show the preview to the user and wait for a clear yes. Set user_confirmed=true only after they say yes.');

  const user = getUser(ctx, userId);
  const row = tx(ctx.db, () => {
    const { items } = cartRows(ctx, userId);
    if (!items.length || cartFingerprint(ctx, userId) !== conf.fingerprint) {
      throw new TwiggyError('CONFIRMATION_STALE', 'Your cart changed after the preview, so this confirmation no longer applies.', 'Call preview_order again and show the user the new cart.');
    }
    assertCartSafe(ctx, user);                       // open? deliverable? still diet/allergen-safe for the CURRENT profile?
    const need: string[] = JSON.parse(conf.flags);
    const given = new Set(p.acknowledged_flags ?? []);
    const missing = need.filter((f) => !given.has(f));
    if (missing.length) {
      throw new TwiggyError('ACKNOWLEDGEMENT_REQUIRED', `This order needs a second confirmation: ${missing.join(', ')} (total ${inr(conf.total)}).`,
        'Ask the user to re-confirm the amount explicitly, then call place_order again with acknowledged_flags.', { required_flags: need, total: conf.total });
    }
    const cart = viewCart(ctx, userId);
    const id = `ord_${crypto.randomBytes(8).toString('base64url')}`;
    const t = now();
    ctx.db.prepare('INSERT INTO orders (id,user_id,restaurant_id,items,total,status,prep_minutes,travel_minutes,eta_minutes,address,placed_at,confirmation_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, userId, cart.restaurant!.restaurant_id, JSON.stringify(cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, unit_price: i.unit_price, line_total: i.line_total }))),
        cart.total, 'PLACED', cart.prep_minutes!, cart.travel_minutes!, cart.eta_minutes!, addressOf(ctx, user).line, t, conf.id);
    ctx.db.prepare('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)').run(id, 'PLACED', t);
    ctx.db.prepare('UPDATE confirmations SET used_at=?, order_id=? WHERE id=?').run(t, id, conf.id);
    ctx.db.prepare('DELETE FROM cart_items WHERE user_id=?').run(userId);
    ctx.db.prepare('UPDATE carts SET restaurant_id=NULL, updated_at=? WHERE user_id=?').run(t, userId);
    return ctx.db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  });
  emitUser(userId, { type: 'cart', cart: viewCart(ctx, userId) });
  const view = orderView(ctx, row);
  emitUser(userId, { type: 'order', order: view });
  return view;
}

// ---------------------------------------------------------------- track / cancel / history

function ownOrder(ctx: Database, userId: string, orderId?: string) {
  const row = orderId
    ? ctx.db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(orderId, userId)
    : ctx.db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC, rowid DESC LIMIT 1').get(userId);
  // Another user's order id is indistinguishable from a nonexistent one.
  if (!row) throw new TwiggyError('NOT_FOUND', orderId ? `No order ${orderId} on your account.` : 'You have no orders yet.');
  return row;
}

export function trackOrder(ctx: Database, userId: string, orderId?: string): OrderView {
  return orderView(ctx, syncOrder(ctx, ownOrder(ctx, userId, orderId)));
}

export function cancelOrder(ctx: Database, userId: string, orderId: string): OrderView {
  const row = syncOrder(ctx, ownOrder(ctx, userId, orderId));
  if (row.status === 'CANCELLED') return orderView(ctx, row);
  if (row.status !== 'PLACED' && row.status !== 'ACCEPTED') {
    throw new TwiggyError('CANNOT_CANCEL', `Order ${row.id} is ${row.status} and can no longer be cancelled.`, 'Orders can only be cancelled before the restaurant starts preparing them.');
  }
  const t = now();
  tx(ctx.db, () => {
    ctx.db.prepare("UPDATE orders SET status='CANCELLED', cancelled_at=? WHERE id=?").run(t, row.id);
    ctx.db.prepare('INSERT INTO order_events (order_id,status,at) VALUES (?,?,?)').run(row.id, 'CANCELLED', t);
  });
  const view = orderView(ctx, ctx.db.prepare('SELECT * FROM orders WHERE id=?').get(row.id));
  emitUser(userId, { type: 'order', order: view });
  return view;
}

export function orderHistory(ctx: Database, userId: string, limit = 10) {
  const rows = ctx.db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY placed_at DESC, rowid DESC LIMIT ?').all(userId, Math.min(limit, 50));
  return rows.map((r) => orderView(ctx, syncOrder(ctx, r)));
}
