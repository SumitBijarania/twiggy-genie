import type { Database } from '../db.js';
import { config } from '../config.js';
import { getUser, type User } from '../services/users.js';
import { TwiggyMcp } from './toolClient.js';
import { inr, isPureAffirmation, isPureNegation } from './language.js';
import { ambiguityQuestion } from './ambiguity.js';
import { LlmRequestError, type LlmMessage } from './llm.js';
import { runLlmBrain } from './llmBrain.js';
import { runRuleBrain } from './ruleBrain.js';

export type AgentEvent =
  | { type: 'conversation'; id: string }
  | { type: 'token'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; ms: number; summary: string }
  | { type: 'cart'; cart: unknown }
  | { type: 'notice'; text: string }
  | { type: 'done'; reply: string; tool_calls: number; ms: number; usage: { prompt: number; completion: number }; mode: string };

export interface Pending { confirmationId: string; total: number; flags: string[]; turn: number; reaskedAtTurn?: number }
export interface Convo {
  id: string; userId: string; messages: LlmMessage[]; turn: number; pending: Pending | null; busy: boolean; touched: number;
  /** Facts the rule brain needs across turns (e.g. last restaurant). */
  memo: Record<string, unknown>;
}

const store = new Map<string, Convo>();
export function getConvo(userId: string, id?: string): Convo {
  const t = Date.now();
  for (const [k, c] of store) if (t - c.touched > 2 * 3600_000) store.delete(k);
  const existing = id ? store.get(id) : undefined;
  if (existing && existing.userId === userId) { existing.touched = t; return existing; }
  const c: Convo = { id: `c_${Math.random().toString(36).slice(2, 10)}${t.toString(36)}`, userId, messages: [], turn: 0, pending: null, busy: false, touched: t, memo: {} };
  store.set(c.id, c);
  return c;
}

/** What a brain (LLM or rules) can do. All tool access goes through here so the guard rules live in one place. */
export interface BrainCtx {
  user: User; convo: Convo; text: string; mcp: TwiggyMcp;
  /** Cart as seen at the start of this turn (fetched through the traced view_cart tool). */
  cart: any;
  say: (t: string) => void;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data: any }>;
  usage: { prompt: number; completion: number };
  signal?: AbortSignal;
}

const CART_TOOLS = new Set(['add_to_cart', 'remove_from_cart']);
const READ_ONLY_LLM_TOOLS = new Set(['search_restaurants', 'get_menu', 'view_cart', 'order_history']);
const summarise = (name: string, data: any, ok: boolean): string => {
  if (!ok) return `${data?.error?.code ?? 'ERROR'}: ${data?.error?.message ?? ''}`.slice(0, 200);
  switch (name) {
    case 'search_restaurants': return `${data.total_matches} restaurant(s)` + (data.excluded_by_your_profile ? `, ${data.excluded_by_your_profile.count} hidden for your diet/allergens` : '');
    case 'get_menu': return `${data.dishes?.length ?? 0} dishes for you at ${data.restaurant?.name}`;
    case 'add_to_cart': case 'remove_from_cart': case 'view_cart': return `cart: ${data.item_count} item(s), ${inr(data.total ?? 0)}`;
    case 'preview_order': return `preview ${inr(data.cart?.total ?? 0)}${data.requires_acknowledgement?.length ? ` · needs 2nd confirm (${data.requires_acknowledgement.join(', ')})` : ''}`;
    case 'place_order': return `order ${data.order_id} ${data.status}`;
    case 'track_order': case 'cancel_order': return `order ${data.order_id} ${data.status}`;
    default: return 'ok';
  }
};

export interface TurnDeps { ctx: Database; baseUrl: string; token: string; emit: (e: AgentEvent) => void; signal?: AbortSignal }

export async function runTurn(deps: TurnDeps, convo: Convo, text: string): Promise<{ reply: string }> {
  const t0 = performance.now();
  const user = getUser(deps.ctx, convo.userId);
  const mcp = await TwiggyMcp.connect(deps.baseUrl, deps.token);
  let toolCalls = 0, reply = '';
  let mode = config.agentMode === 'llm' && config.llm.apiKey ? 'llm' : 'rules';
  const usage = { prompt: 0, completion: 0 };
  convo.turn++;
  convo.messages.push({ role: 'user', content: text });

  const say = (t: string) => { reply += t; deps.emit({ type: 'token', text: t }); };
  const rawCall: BrainCtx['call'] = async (name, args = {}) => {
    const id = `t${++toolCalls}`;
    deps.emit({ type: 'tool_call', id, name, args });
    const r = await mcp.call(name, args);
    deps.emit({ type: 'tool_result', id, name, ok: r.ok, ms: r.ms, summary: summarise(name, r.data, r.ok) });
    if (r.ok && name === 'preview_order') {
      convo.pending = { confirmationId: r.data.confirmation_id, total: r.data.cart.total, flags: r.data.requires_acknowledgement ?? [], turn: convo.turn };
    }
    if (r.ok && CART_TOOLS.has(name)) convo.pending = null;    // cart changed: the old preview no longer applies
    if (r.ok && (CART_TOOLS.has(name) || name === 'view_cart')) deps.emit({ type: 'cart', cart: r.data });
    if (r.ok && name === 'place_order') deps.emit({ type: 'cart', cart: (await mcp.call('view_cart', {})).data });
    return { ok: r.ok, data: r.data };
  };
  // Brains (LLM or rules) get the guarded version: they can never place orders.
  const call: BrainCtx['call'] = async (name, args = {}) => {
    if (name === 'place_order') {
      deps.emit({ type: 'notice', text: 'Blocked: the model tried to place an order itself. Orders are only placed after you confirm a preview.' });
      return { ok: false, data: { error: { code: 'USER_CONFIRMATION_REQUIRED', message: 'Show the preview and wait for the user to say yes. You cannot place orders yourself.' } } };
    }
    return rawCall(name, args);
  };

  try {
    const ctx: BrainCtx = { user, convo, text, mcp, cart: null, say, call, usage, signal: deps.signal };
    const p = convo.pending;

    if (p && isPureAffirmation(text) && p.turn < convo.turn) {
      await handleConfirmation(ctx, p, rawCall);
    } else if (p && isPureNegation(text)) {
      convo.pending = null;
      say('No problem, I haven\'t ordered anything. Your cart is unchanged. Want to change it or start over?');
    } else {
      ctx.cart = (await rawCall('view_cart', {})).data;
      const q = ambiguityQuestion(text, { cartEmpty: !!ctx.cart?.is_empty, hasPending: !!p, user });
      if (q) say(q);
      else if (mode === 'llm') {
        let unsafeToolCalled = false;
        try {
          await runLlmBrain({ ...ctx, call: async (name, args) => {
            if (!READ_ONLY_LLM_TOOLS.has(name)) unsafeToolCalled = true;
            return call(name, args);
          } });
        } catch (e) {
          if (!(e instanceof LlmRequestError) || (e.status !== 503 && e.status !== null) || unsafeToolCalled || reply) throw e;
          mode = 'rules';
          deps.emit({ type: 'notice', text: e.status === 503
            ? 'Gemini is temporarily unavailable. I’ll use the offline planner for this request.'
            : 'Gemini did not respond in time. I’ll use the offline planner for this request.' });
          await runRuleBrain(ctx);
        }
      }
      else await runRuleBrain(ctx);
    }
  } finally {
    await mcp.close();
  }
  if (!reply.trim()) say("I'm not sure how to help with that one. Could you tell me a dish, a cuisine, or a budget?");
  if (convo.messages.at(-1)?.role !== 'assistant') convo.messages.push({ role: 'assistant', content: reply });
  deps.emit({ type: 'done', reply, tool_calls: toolCalls, ms: Math.round(performance.now() - t0), usage, mode });
  return { reply };
}

/** The only code path that calls place_order, reached only by a pure "yes" to a preview that was shown in an EARLIER turn. */
async function handleConfirmation(ctx: BrainCtx, p: Pending, rawCall: BrainCtx['call']) {
  const { say, convo } = ctx;
  // Orders above the threshold (or over budget) need a SECOND explicit yes after we restate the amount.
  if (p.flags.length && p.reaskedAtTurn === undefined) {
    p.reaskedAtTurn = convo.turn;
    const why = [p.flags.includes('HIGH_VALUE') ? `above ${inr(config.highValueThreshold)}` : '', p.flags.includes('OVER_BUDGET') ? 'over your budget' : ''].filter(Boolean).join(' and ');
    say(`This order comes to ${inr(p.total)}, which is ${why}. Please reply "yes" once more to confirm that exact amount, or tell me what to change.`);
    return;
  }
  const r = await rawCall('place_order', { confirmation_id: p.confirmationId, user_confirmed: true, ...(p.flags.length ? { acknowledged_flags: p.flags } : {}) });
  convo.pending = null;
  if (r.ok) {
    const o = r.data;
    const items = o.items.map((i: any) => `${i.quantity} × ${i.name}`).join(', ');
    say(`Done! Order ${o.order_id} is placed with ${o.restaurant.name}: ${items}. Total ${inr(o.total)}, arriving in about ${o.eta_minutes} min. I'll show live updates here; you can cancel while it's still PLACED or ACCEPTED.`);
    return;
  }
  const code = r.data?.error?.code;
  if (code === 'CONFIRMATION_EXPIRED' || code === 'CONFIRMATION_STALE' || code === 'CONFIRMATION_INVALID') {
    const pv = await ctx.call('preview_order', {});
    if (pv.ok) {
      say(`That confirmation was no longer valid (${r.data.error.message}) so I made a fresh preview: ${pv.data.summary_for_user} Reply "yes" to place it.`);
      return;
    }
  }
  say(`I couldn't place the order: ${r.data?.error?.message ?? 'unknown error'}`);
}
