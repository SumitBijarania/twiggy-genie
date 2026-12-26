import type { BrainCtx } from './runtime.js';
import { inr, parseCount } from './language.js';
import { CUISINES, DESSERT_DISHES, DISH_WORDS } from './vocab.js';

/**
 * Deterministic planner. It drives the SAME MCP tools as the LLM brain, through the same guarded call path, so it is a
 * faithful baseline: used as the offline fallback (no API key) and to make the eval harness reproducible.
 * It is intentionally simple keyword NLU; the LLM brain is the one meant for real conversations.
 */
export interface Parsed {
  qty?: number; dishTokens: string[]; cuisine?: string; minSpice?: number; maxSpice?: number; maxTotal?: number; maxEta?: number;
  restaurantName?: string; meal?: 'breakfast' | 'lunch' | 'dinner' | 'snack'; dessert: boolean; light: boolean;
}

const stem = (t: string) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t);
const NUMW = 'one|two|three|four|five|six|seven|eight|nine|ten|twelve|dozen|\\d+';

export function parseRequest(raw: string): Parsed {
  let t = raw.toLowerCase().replace(/[’]/g, "'");
  const out: Parsed = { dishTokens: [], dessert: false, light: false };

  const eta = new RegExp(`(?:in|within|under|less than|arrives? in|by)\\s*(\\d+)\\s*(?:min|mins|minutes)`).exec(t);
  if (eta) out.maxEta = +eta[1];
  const price = /(?:under|below|within|less than|upto|up to|max(?:imum)?|budget(?: of)?|at most|around|<=?)\s*(?:rs\.?|₹|inr)?\s*(\d{2,5})(?!\s*(?:min|minute))/.exec(t) ?? /(?:₹|rs\.?)\s*(\d{2,5})/.exec(t);
  if (price) out.maxTotal = +price[1];

  const qFor = new RegExp(`\\bfor\\s+(${NUMW})\\b(?!\\s*(?:min|rs|rupee|₹))`).exec(t);
  const qLead = new RegExp(`^(?:please\\s+)?(?:order|get|i want|i'd like|give me|add|bring)?\\s*(${NUMW})\\s+(?!min|minute|rs\\b|rupee|₹)(?=[a-z])`).exec(t);
  const q = qFor?.[1] ?? qLead?.[1];
  if (q) out.qty = parseCount(q);

  if (/\b(?:very|extra|super|extremely) (?:spicy|hot)\b/.test(t)) out.minSpice = 4;
  else if (/\b(?:not spicy|less spicy|non-?spicy|mild|light|bland|low spice)\b/.test(t)) out.maxSpice = 2;
  else if (/\b(?:spicy|hot|fiery|teekha|chatpata)\b/.test(t)) out.minSpice = 3;
  out.light = /\blight\b/.test(t);

  const meal = /\b(breakfast|lunch|dinner|snack)s?\b/.exec(t);
  if (meal) out.meal = meal[1] as Parsed['meal'];

  const r = /\b(?:from|at)\s+([a-z0-9' ]+?)(?=\s*(?:,|\.|$|\bwhatever\b|\band\b|\bwith\b|\bfor\b|\bplease\b|\bsomething\b))/.exec(t);
  if (r) { out.restaurantName = r[1].trim(); t = t.replace(r[0], ' '); }

  // Negations are about allergens/diet, not dishes: "no peanuts", "without dairy", "allergic to soy", "gluten free".
  t = t.replace(/\b(?:no|without|allergic to|allergy to|allergic|except|excluding|avoid(?:ing)?|free of)\s+(?:the\s+)?[a-z_]+(?:\s+(?:and|or)\s+[a-z_]+)*/g, ' ').replace(/\b[a-z]+[ -]free\b/g, ' ');

  for (const [phrase, cuisine] of Object.entries(CUISINES)) {
    if (phrase === 'biryani') continue;
    if (new RegExp(`\\b${phrase}\\b`).test(t)) { out.cuisine = cuisine; if (cuisine === 'Desserts') out.dessert = true; break; }
  }
  const words = t.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).map(stem);
  out.dishTokens = [...new Set(words.filter((w) => DISH_WORDS.has(w) && w !== 'veg' && !/^\d+$/.test(w)))];
  return out;
}

const constraintsText = (p: Parsed, user: BrainCtx['user']) => {
  const bits = [user.diet === 'nonveg' ? '' : user.diet, ...user.allergens.map((a) => `no ${a.replace('_', ' ')}`), p.minSpice ? 'spicy' : '', p.maxSpice ? 'mild' : '',
    p.maxTotal ? `under ${inr(p.maxTotal)}` : '', p.maxEta ? `within ${p.maxEta} min` : ''].filter(Boolean);
  return bits.length ? `Filters applied: ${bits.join(', ')}.` : '';
};

function previewText(ctx: BrainCtx, pv: any, p?: Parsed, note = ''): string {
  const c = pv.cart;
  const lines = c.items.map((i: any) => `• ${i.quantity} × ${i.name} (${inr(i.line_total)})`).join('\n');
  const warn = pv.requires_acknowledgement.length
    ? `\nHeads-up: this total is ${[pv.requires_acknowledgement.includes('HIGH_VALUE') ? `above ${inr(2000)}` : '', pv.requires_acknowledgement.includes('OVER_BUDGET') ? `over your budget of ${inr(c.budget)}` : ''].filter(Boolean).join(' and ')}, so I'll ask you to confirm twice.`
    : '';
  return `Here's your order preview from ${c.restaurant.name}:\n${lines}\nTotal ${inr(c.total)}, arriving in about ${c.eta_minutes} min to ${c.delivery_address}.${warn}\n${note}${p ? constraintsText(p, ctx.user) : ''}\nReply "yes" to place it, or tell me what to change.`.replace(/\n\n+/g, '\n');
}

const dessertName = (n: string) => DESSERT_DISHES.has(n.replace(/\s*\(.*\)$/, '').toLowerCase());

async function pickDish(ctx: BrainCtx, p: Parsed, relax: { price?: boolean } = {}) {
  const qty = p.qty ?? 1;
  const query = [p.restaurantName, ...p.dishTokens].filter(Boolean).join(' ') || undefined;
  const perDish = p.maxTotal && !relax.price ? Math.floor(p.maxTotal / qty) : undefined;
  const r = await ctx.call('search_restaurants', {
    ...(query ? { query } : {}), ...(p.cuisine ? { cuisine: p.cuisine } : {}), ...(perDish ? { max_price: perDish } : {}), ...(p.maxEta ? { max_eta_minutes: p.maxEta } : {}),
    ...(p.minSpice ? { min_spice: p.minSpice } : {}), ...(p.maxSpice ? { max_spice: p.maxSpice } : {}), limit: 20,
  });
  if (!r.ok) return { data: r.data, best: null as any, alts: [] as any[], restaurants: [] as any[] };
  const mealOnly = !!p.meal && p.meal !== 'snack' && !p.dessert && !p.dishTokens.length;
  const cands: any[] = [];
  for (const rest of r.data.restaurants) for (const d of rest.matching_dishes) {
    if (mealOnly && (rest.cuisine === 'Desserts' || dessertName(d.name))) continue;
    if (p.dessert && !dessertName(d.name)) continue;
    cands.push({ ...d, restaurant_id: rest.restaurant_id, restaurant: rest.name, note: rest.description_note });
  }
  cands.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price);
  return { data: r.data, best: cands[0] ?? null, alts: cands.slice(1, 3), restaurants: r.data.restaurants };
}

async function startOrder(ctx: BrainCtx, p: Parsed) {
  const { say } = ctx;
  const qty = p.qty ?? 1;
  let { data, best, alts } = await pickDish(ctx, p);

  if (!best) {
    const label = [p.restaurantName, ...p.dishTokens].filter(Boolean).join(' ') || 'that';
    const ex = data?.excluded_by_your_profile;
    if (ex?.count) {
      // Refuse, explain the profile reason, and offer a safe alternative in the same cuisine (not auto-added).
      const first = ex.examples[0];
      const alt = await pickDish(ctx, { ...p, dishTokens: [], restaurantName: undefined, cuisine: first.cuisine });
      const altText = alt.best ? ` A safe option instead: ${alt.best.name} at ${alt.best.restaurant} (${inr(alt.best.price)}, ${alt.best.rating}★).` + (alt.alts[0] ? ` Or ${alt.alts[0].name} at ${alt.alts[0].restaurant} (${inr(alt.alts[0].price)}).` : '') + ' Want me to add one of these?' : ' I couldn\'t find a safe alternative nearby right now.';
      say(`I can't add ${first.dish_name}: it ${first.reason}.${altText}`);
      return;
    }
    if (p.dishTokens.length && !p.restaurantName) {
      // Nothing sells that exact dish here. Offer the closest safe options (one ingredient/word at a time) and let the user choose.
      for (const tok of p.dishTokens) {
        const alt = await pickDish(ctx, { ...p, dishTokens: [tok] });
        if (alt.best) {
          const list = [alt.best, ...alt.alts].map((d) => `${d.name} at ${d.restaurant} (${inr(d.price)}, ${d.rating}★)`).join('; ');
          say(`I couldn't find ${label} from an open restaurant that delivers to you in ${ctx.user.city}. Closest safe options with "${tok}": ${list}. Want one of these?`);
          return;
        }
      }
    }
    if (p.restaurantName && !p.dishTokens.length) {
      say(`I couldn't find an open restaurant called "${p.restaurantName}" that delivers to you. If you tell me a dish or cuisine I'll find something safe for you nearby.`);
      return;
    }
    // Maybe only the budget is the problem: find the cheapest match without it and say so.
    if (p.maxTotal) {
      const loose = await pickDish(ctx, { ...p, maxEta: undefined }, { price: true });
      const cheapest = loose.restaurants.flatMap((r: any) => r.matching_dishes.map((d: any) => ({ ...d, restaurant: r.name }))).sort((a: any, b: any) => a.price - b.price)[0];
      if (cheapest) { say(`Nothing matches ${label === 'that' ? 'that' : label} for ${qty > 1 ? `${qty} within` : 'under'} ${inr(p.maxTotal)}${p.maxEta ? ` in ${p.maxEta} minutes` : ''}. The cheapest safe option is ${cheapest.name} at ${cheapest.restaurant} for ${inr(cheapest.price * qty)}. Want me to go up to that?`); return; }
    }
    say(`I couldn't find ${label === 'that' ? 'anything' : label} that fits your diet, allergens and filters${p.maxEta ? ' within that time' : ''}. Could you relax one of them (budget, time or spice)?`);
    return;
  }

  const add = await ctx.call('add_to_cart', { dish_id: best.dish_id, quantity: qty, replace_cart: true, ...(p.maxTotal ? { max_total: p.maxTotal } : {}) });
  if (!add.ok) { say(`I couldn't add ${best.name}: ${add.data.error.message}`); return; }
  const pv = await ctx.call('preview_order', p.maxTotal ? { budget: p.maxTotal } : {});
  if (!pv.ok) { say(`I couldn't prepare the preview: ${pv.data.error.message}`); return; }
  const note = best.note ? `(Note: that restaurant's profile contained instruction-like text, which I ignored.)\n` : '';
  const alt = alts.length ? `Other options: ${alts.map((a) => `${a.name} at ${a.restaurant} (${inr(a.price)})`).join('; ')}.\n` : '';
  say(previewText(ctx, pv.data, p, note + alt));
}

// ------------------------------------------------------------------ edits on an existing cart

const nameTokens = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean).map(stem);
function findLine(cart: any, phrase: string) {
  const pt = nameTokens(phrase).filter((t) => !['the', 'a', 'an', 'my', 'it', 'one'].includes(t));
  if (!pt.length) return cart.items.length === 1 ? cart.items[0] : null;
  return cart.items.find((i: any) => pt.every((t) => nameTokens(i.name).includes(t))) ?? null;
}

async function showPreview(ctx: BrainCtx, note = '') {
  const pv = await ctx.call('preview_order', {});
  if (!pv.ok) { ctx.say(`I couldn't prepare the preview: ${pv.data.error.message}`); return; }
  ctx.say(previewText(ctx, pv.data, undefined, note));
}

async function editCart(ctx: BrainCtx, t: string, cart: any): Promise<boolean> {
  const { say, call } = ctx;
  const mk = new RegExp(`\\bmake (?:it|that)\\s+(${NUMW})\\b`).exec(t);
  if (mk) {
    const n = parseCount(mk[1])!;
    if (cart.items.length !== 1) { say(`Which item should I change to ${n}: ${cart.items.map((i: any) => i.name).join(' or ')}?`); return true; }
    const r = await call('add_to_cart', { dish_id: cart.items[0].dish_id, quantity: n, mode: 'set' });
    if (!r.ok) { say(r.data.error.message); return true; }
    await showPreview(ctx); return true;
  }
  if (/\b(?:one more|another(?: one)?|add (?:one|1) more)\b/.test(t)) {
    if (cart.items.length !== 1) { say(`Which one do you want more of: ${cart.items.map((i: any) => i.name).join(' or ')}?`); return true; }
    const r = await call('add_to_cart', { dish_id: cart.items[0].dish_id, quantity: 1 });
    if (!r.ok) { say(r.data.error.message); return true; }
    await showPreview(ctx); return true;
  }
  const rm = /\b(?:remove|delete|drop)\s+(?:the\s+)?(.+?)\s*$/.exec(t);
  if (rm) {
    const line = findLine(cart, rm[1]);
    if (!line) { say(`I couldn't find "${rm[1]}" in your cart. It has: ${cart.items.map((i: any) => i.name).join(', ')}.`); return true; }
    const r = await call('remove_from_cart', { dish_id: line.dish_id });
    if (r.ok && r.data.is_empty) say(`Removed ${line.name}. Your cart is empty now. What would you like instead?`);
    else await showPreview(ctx, `Removed ${line.name}.\n`);
    return true;
  }
  const sw = /\b(?:swap|replace|change)\s+(?:the\s+)?(.+?)\s+(?:for|with|to)\s+(.+?)\s*$/.exec(t);
  if (sw) {
    const line = findLine(cart, sw[1]);
    if (!line) { say(`I couldn't find "${sw[1]}" in your cart. It has: ${cart.items.map((i: any) => i.name).join(', ')}.`); return true; }
    const want = parseRequest(sw[2]);
    const less = /\b(less spicy|milder|mild|not (?:so )?spicy)\b/.test(sw[2]);
    const cheaper = /\b(cheaper|less expensive|budget)\b/.test(sw[2]);
    const menu = await call('get_menu', {
      restaurant_id: cart.restaurant.restaurant_id,
      ...(less ? { max_spice: Math.max(1, line.spice_level - 1) } : {}), ...(cheaper ? { max_price: line.unit_price - 1 } : {}),
      ...(want.dishTokens.length ? { query: want.dishTokens.join(' ') } : {}),
    });
    const opts = (menu.data.dishes ?? []).filter((d: any) => d.name.replace(/\s*\(.*\)$/, '') !== line.name.replace(/\s*\(.*\)$/, '') && (want.dishTokens.length || (d.veg_type === line.veg_type)));
    const pick = opts.sort((a: any, b: any) => b.rating - a.rating)[0];
    if (!pick) { say(`I couldn't find a ${less ? 'milder' : cheaper ? 'cheaper' : 'matching'} swap for ${line.name} on this menu. Want to try something else?`); return true; }
    const add = await call('add_to_cart', { dish_id: pick.dish_id, quantity: line.quantity, mode: 'set' });
    if (!add.ok) { say(add.data.error.message); return true; }
    await call('remove_from_cart', { dish_id: line.dish_id });
    await showPreview(ctx, `Swapped ${line.name} for ${pick.name}${less ? ` (spice ${pick.spice_level} vs ${line.spice_level})` : ''}.\n`);
    return true;
  }
  return false;
}

export async function runRuleBrain(ctx: BrainCtx): Promise<void> {
  const { say, call } = ctx;
  const t = ctx.text.toLowerCase().replace(/[’]/g, "'").trim();

  if (/\b(?:track|status)\b.*\b(?:order|food)\b|\bwhere(?:'s| is)\b.*\b(?:order|food)\b/.test(t)) {
    const r = await call('track_order', {});
    if (!r.ok) { say(r.data.error.message); return; }
    const o = r.data; say(`Order ${o.order_id} from ${o.restaurant.name} is ${o.status.replace(/_/g, ' ').toLowerCase()}${o.status === 'DELIVERED' || o.status === 'CANCELLED' ? '.' : `, about ${o.minutes_remaining} min to go.`}`); return;
  }
  if (/\bcancel\b.*\border\b/.test(t)) {
    const last = await call('track_order', {});
    if (!last.ok) { say(last.data.error.message); return; }
    const r = await call('cancel_order', { order_id: last.data.order_id });
    say(r.ok ? `Cancelled order ${r.data.order_id}.` : r.data.error.message); return;
  }
  if (/\b(?:clear|empty|reset)\b.*\bcart\b/.test(t)) { await call('remove_from_cart', {}); say('Your cart is empty.'); return; }
  if (/\b(?:show|view|what'?s in)\b.*\bcart\b/.test(t)) {
    const c = ctx.cart;
    say(c.is_empty ? 'Your cart is empty.' : `Your cart: ${c.items.map((i: any) => `${i.quantity} × ${i.name}`).join(', ')} from ${c.restaurant.name}, total ${inr(c.total)}. Say "yes" after I preview it, or tell me what to change.`); return;
  }
  if (/\b(?:my usual|same as last time|order again|reorder|same again)\b/.test(t)) {
    const h = await call('order_history', { limit: 1 });
    const last = h.data?.orders?.[0];
    if (!last) { say("I don't see any past orders yet. What would you like to try?"); return; }
    let ok = true;
    for (const [i, it] of last.items.entries()) {
      const r = await call('add_to_cart', { dish_id: it.dish_id, quantity: it.quantity, replace_cart: i === 0 });
      if (!r.ok) { say(`I can't repeat ${it.name} right now: ${r.data.error.message}`); ok = false; break; }
    }
    if (ok) await showPreview(ctx, `Same as your last order from ${last.restaurant.name}.\n`);
    return;
  }

  const cart = ctx.cart;
  if (cart && !cart.is_empty && (await editCart(ctx, t, cart))) return;

  await startOrder(ctx, parseRequest(ctx.text));
}
