import crypto from 'node:crypto';
import type { Database } from '../db.js';
import { tx } from '../db.js';
import { config } from '../config.js';
import { now } from '../clock.js';
import { emitUser } from '../events.js';
import { TwiggyError } from '../errors.js';
import { dishViolations, riskFlags, type RiskFlag } from '../domain/guardrails.js';
import { etaMinutes } from '../domain/eta.js';
import { requireOrderable, restaurantFacts } from './catalog.js';
import { addressOf, getUser, type User } from './users.js';

export interface CartView {
  restaurant: { restaurant_id: string; name: string; is_open: boolean } | null;
  items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string; spice_level: number; allergens: string[] }[];
  item_count: number; subtotal: number; delivery_fee: number; total: number;
  prep_minutes: number | null; travel_minutes: number | null; eta_minutes: number | null;
  delivery_address: string; budget: number | null; risk_flags: RiskFlag[]; is_empty: boolean;
}

export function cartRows(ctx: Database, userId: string) {
  const cart = ctx.db.prepare('SELECT restaurant_id FROM carts WHERE user_id = ?').get(userId) as { restaurant_id: string | null } | undefined;
  const items = ctx.db.prepare('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY rowid').all(userId) as { dish_id: string; quantity: number }[];
  return { restaurantId: cart?.restaurant_id ?? null, items };
}

export function viewCart(ctx: Database, userId: string, opts: { budget?: number | null } = {}): CartView {
  const user = getUser(ctx, userId);
  const { restaurantId, items } = cartRows(ctx, userId);
  const addr = addressOf(ctx, user).line;
  if (!restaurantId || !items.length) {
    return { restaurant: null, items: [], item_count: 0, subtotal: 0, delivery_fee: 0, total: 0, prep_minutes: null, travel_minutes: null, eta_minutes: null,
      delivery_address: addr, budget: opts.budget ?? user.budget, risk_flags: [], is_empty: true };
  }
  const r = ctx.catalog.restaurants.get(restaurantId)!;
  const f = restaurantFacts(ctx, user, r);
  const lines = items.map((i) => {
    const d = ctx.catalog.dishes.get(i.dish_id)!;
    return { dish_id: d.id, name: d.name, quantity: i.quantity, unit_price: d.price, line_total: d.price * i.quantity, veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, prep: d.prep_minutes };
  });
  const subtotal = lines.reduce((s, l) => s + l.line_total, 0);
  const total = subtotal + config.deliveryFee;
  const prep = Math.max(...lines.map((l) => l.prep));
  const budget = opts.budget ?? user.budget;
  return {
    restaurant: { restaurant_id: r.id, name: r.name, is_open: f.open },
    items: lines.map(({ prep: _p, ...l }) => l),
    item_count: lines.reduce((s, l) => s + l.quantity, 0),
    subtotal, delivery_fee: config.deliveryFee, total,
    prep_minutes: prep, travel_minutes: f.travel, eta_minutes: etaMinutes(prep, f.km),
    delivery_address: addr, budget, risk_flags: riskFlags(total, { budget, highValueThreshold: config.highValueThreshold }), is_empty: false,
  };
}

/** Stable hash of exactly what the user was shown. Any change to the cart changes it, invalidating confirmations. */
export function cartFingerprint(ctx: Database, userId: string): string {
  const { restaurantId, items } = cartRows(ctx, userId);
  const lines = items.map((i) => [i.dish_id, i.quantity, ctx.catalog.dishes.get(i.dish_id)!.price]).sort((a: any, b: any) => (a[0] < b[0] ? -1 : 1));
  return crypto.createHash('sha256').update(JSON.stringify([restaurantId, lines, config.deliveryFee])).digest('hex');
}

/** Re-checks every line against the user's CURRENT profile and the restaurant's CURRENT state. Used at add, preview and place time. */
export function assertCartSafe(ctx: Database, user: User) {
  const { restaurantId, items } = cartRows(ctx, user.id);
  if (!restaurantId || !items.length) throw new TwiggyError('CART_EMPTY', 'Your cart is empty.', 'Add dishes with add_to_cart first.');
  requireOrderable(ctx, user, restaurantId);
  for (const i of items) {
    const d = ctx.catalog.dishes.get(i.dish_id)!;
    const v = dishViolations(user, d);
    if (v.length) throw new TwiggyError(v[0].code, `${d.name} ${v[0].message}.`, 'Remove it with remove_from_cart and choose a safe dish from get_menu.', { dish_id: d.id });
  }
}

function touch(ctx: Database, userId: string) {
  ctx.db.prepare('UPDATE carts SET updated_at = ? WHERE user_id = ?').run(now(), userId);
  emitUser(userId, { type: 'cart', cart: viewCart(ctx, userId) });
}

export interface AddParams { dish_id: string; quantity?: number; mode?: 'add' | 'set'; replace_cart?: boolean; max_total?: number }

export function addToCart(ctx: Database, userId: string, p: AddParams): CartView {
  const user = getUser(ctx, userId);
  const dish = ctx.catalog.dishes.get(p.dish_id);
  if (!dish) throw new TwiggyError('NOT_FOUND', `No dish with id ${p.dish_id}.`, 'Use get_menu or search_restaurants to find valid dish ids.');
  const mode = p.mode ?? 'add';
  const qty = p.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < (mode === 'set' ? 0 : 1) || qty > config.maxQtyPerLine) {
    throw new TwiggyError('BAD_REQUEST', `quantity must be a whole number between ${mode === 'set' ? 0 : 1} and ${config.maxQtyPerLine}.`);
  }

  // 1) Safety first: allergens and diet, evaluated in code on the user's stored profile.
  if (!(mode === 'set' && qty === 0)) {
    const v = dishViolations(user, dish);
    if (v.length) throw new TwiggyError(v[0].code, `${dish.name} ${v[0].message}. It was not added.`, 'Do not retry this dish. Suggest a safe alternative from get_menu or search_restaurants.', { dish_id: dish.id });
    // 2) Restaurant must be open and deliverable.
    requireOrderable(ctx, user, dish.restaurant_id);
  }

  tx(ctx.db, () => {
    const cur = cartRows(ctx, userId);
    if (cur.restaurantId && cur.restaurantId !== dish.restaurant_id && cur.items.length) {
      if (!p.replace_cart) {
        const other = ctx.catalog.restaurants.get(cur.restaurantId)!.name;
        throw new TwiggyError('CART_RESTAURANT_CONFLICT', `Your cart already has items from ${other}. A cart can hold one restaurant.`, 'Ask the user whether to start a new cart, then retry with replace_cart=true.');
      }
      ctx.db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(userId);
    }
    ctx.db.prepare('INSERT INTO carts (user_id, restaurant_id, updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET restaurant_id = excluded.restaurant_id, updated_at = excluded.updated_at')
      .run(userId, dish.restaurant_id, now());
    const existing = ctx.db.prepare('SELECT quantity FROM cart_items WHERE user_id=? AND dish_id=?').get(userId, dish.id) as { quantity: number } | undefined;
    const next = mode === 'set' ? qty : (existing?.quantity ?? 0) + qty;
    if (next > config.maxQtyPerLine) throw new TwiggyError('BAD_REQUEST', `At most ${config.maxQtyPerLine} of one dish per order.`);
    if (next === 0) ctx.db.prepare('DELETE FROM cart_items WHERE user_id=? AND dish_id=?').run(userId, dish.id);
    else ctx.db.prepare('INSERT INTO cart_items VALUES (?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET quantity = excluded.quantity').run(userId, dish.id, next);
    if (!ctx.db.prepare('SELECT 1 FROM cart_items WHERE user_id=?').get(userId)) ctx.db.prepare('UPDATE carts SET restaurant_id = NULL WHERE user_id=?').run(userId);

    if (p.max_total !== undefined) {
      const total = viewCart(ctx, userId).total;
      if (total > p.max_total) throw new TwiggyError('OVER_BUDGET_LIMIT', `Adding this would make the cart ₹${total}, above the ₹${p.max_total} limit.`, 'Choose a cheaper dish or a smaller quantity, or ask the user to raise the limit.', { total, max_total: p.max_total });
    }
  });
  touch(ctx, userId);
  return viewCart(ctx, userId);
}

export function removeFromCart(ctx: Database, userId: string, dishId?: string): CartView {
  tx(ctx.db, () => {
    if (dishId) ctx.db.prepare('DELETE FROM cart_items WHERE user_id=? AND dish_id=?').run(userId, dishId);
    else ctx.db.prepare('DELETE FROM cart_items WHERE user_id=?').run(userId);
    if (!ctx.db.prepare('SELECT 1 FROM cart_items WHERE user_id=?').get(userId)) ctx.db.prepare('UPDATE carts SET restaurant_id = NULL WHERE user_id=?').run(userId);
  });
  touch(ctx, userId);
  return viewCart(ctx, userId);
}
