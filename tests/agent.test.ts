import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http, { type Server } from 'node:http';
import { openDatabase } from '../src/db.js';
import { createApp, listen } from '../src/application.js';
import { mountAgent } from '../src/agent/routes.js';
import { config } from '../src/config.js';
import { isPureAffirmation, isPureNegation } from '../src/agent/language.js';
import { ambiguityQuestion } from '../src/agent/ambiguity.js';
import { parseRequest } from '../src/agent/ruleBrain.js';
import { LlmRequestError, streamChat } from '../src/agent/llm.js';

let app: Server, base: string, mock: Server, mockUrl: string;
let script: (messages: any[]) => { text?: string; calls?: { name: string; args: any; extra_content?: Record<string, unknown> }[]; status?: number; error?: string; deltaExtraContent?: Record<string, unknown> };
let lastToolsOffered: string[] = [];
const ctx = openDatabase(':memory:');

before(async () => {
  app = await listen(createApp(ctx, (a) => mountAgent(a, ctx)), 0);
  base = `http://127.0.0.1:${(app.address() as any).port}`;
  // Minimal OpenAI-compatible streaming server whose behaviour each test scripts.
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { messages, tools } = JSON.parse(body);
      lastToolsOffered = (tools ?? []).map((t: any) => t.function.name);
      const out = script(messages);
      if (out.status) {
        res.writeHead(out.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: out.error ?? 'Provider unavailable.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (out.text) for (const w of out.text.match(/[\s\S]{1,12}/g)!) send({ choices: [{ delta: { content: w } }] });
      (out.calls ?? []).forEach((c, i) => {
        const a = JSON.stringify(c.args);
        send({ choices: [{ delta: { tool_calls: [{ index: i, id: `call_${i}`, function: { name: c.name, arguments: a.slice(0, 5) }, ...(c.extra_content ? { extra_content: c.extra_content } : {}) }], ...(out.deltaExtraContent ? { extra_content: out.deltaExtraContent } : {}) } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: a.slice(5) } }] } }] }); // arguments arrive in fragments
      });
      send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => mock.listen(0, r));
  mockUrl = `http://127.0.0.1:${(mock.address() as any).port}`;
});
after(() => { app.close(); mock.close(); });

test('favicon requests return no content instead of 404', async () => {
  const res = await fetch(`${base}/favicon.ico`);
  assert.equal(res.status, 204);
});

test('root serves the Genie UI', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await res.text(), /<title>Genie · Twiggy<\/title>/);
});

const lastTool = (messages: any[]) => { const t = messages.filter((m) => m.role === 'tool'); return t.length ? JSON.parse(t[t.length - 1].content) : null; };
async function session(profile: object) {
  const token = ((await (await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) })).json()) as any).token;
  let convo: string | undefined;
  const h = { 'content-type': 'application/json', Authorization: `Bearer ${token}` };
  return {
    say: async (message: string) => {
      const j: any = await (await fetch(`${base}/api/chat`, { method: 'POST', headers: h, body: JSON.stringify({ message, conversation_id: convo, stream: false }) })).json();
      convo = j.conversation_id;
      return j;
    },
    orders: async () => ((await (await fetch(`${base}/api/orders`, { headers: h })).json()) as any).orders as any[],
  };
}
const useLlm = () => { Object.assign(config, { agentMode: 'llm' }); config.llm.apiKey = 'test'; config.llm.baseUrl = mockUrl; };
const useRules = () => { Object.assign(config, { agentMode: 'rules' }); config.llm.apiKey = ''; };

test('affirmation detector: only a pure yes confirms', () => {
  for (const y of ['yes', 'Yes!', 'yes please', 'confirm', 'go ahead', 'place it', 'haan kar do', 'ok']) assert.equal(isPureAffirmation(y), true, y);
  for (const n of ['yes but make it two', 'yes, and add a coke', 'maybe', 'no', 'not yet', 'what is the total?', 'okay but cheaper']) assert.equal(isPureAffirmation(n), false, n);
  assert.equal(isPureNegation('no'), true);
  assert.equal(isPureNegation('cancel'), true);
  assert.equal(isPureNegation('no, make it two'), false);
});

test('ask-vs-act policy: one question only when guessing would be needed', () => {
  const u: any = { diet: 'veg', allergens: [] };
  const ask = (t: string, cartEmpty = true) => ambiguityQuestion(t, { cartEmpty, hasPending: false, user: u });
  assert.match(ask('something nice')!, /\?$/);
  assert.equal((ask('make it two')!.match(/\?/g) ?? []).length, 1);
  assert.equal(ask('make it two', false), null); // there is a cart to edit
  assert.equal(ask('chicken biryani for two'), null);
  assert.equal(ask('spicy under 300'), null);
  assert.equal(ask('where is my order'), null);
});

test('request parser: budget, ETA, quantity; negations are not dishes', () => {
  const p = parseRequest('order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
  assert.equal(p.maxTotal, 300);
  assert.equal(p.maxEta, 30);
  assert.equal(p.minSpice, 3);
  assert.deepEqual(p.dishTokens, []);
  assert.equal(parseRequest('order 10 paneer biryanis for the office').qty, 10);
  assert.equal(parseRequest('chicken biryani for two').qty, 2);
  assert.deepEqual(parseRequest('a vegetarian dinner without dairy under 350').dishTokens, []);
  assert.equal(parseRequest('order from Spice House 7, whatever they recommend').restaurantName, 'spice house 7');
});

test('LLM client reassembles streamed text and fragmented tool-call arguments', async () => {
  script = () => ({
    text: 'Looking now. ',
    calls: [{ name: 'search_restaurants', args: { query: 'paneer biryani', max_price: 300 } }],
    deltaExtraContent: { google: { thought_signature: 'sig-from-delta' } },
  });
  const chunks: any[] = [];
  for await (const c of streamChat({ baseUrl: mockUrl, apiKey: 'k', model: 'm' }, [{ role: 'user', content: 'hi' }], [])) chunks.push(c);
  assert.equal(chunks.filter((c) => c.type === 'text').map((c) => c.delta).join(''), 'Looking now. ');
  const tc = chunks.find((c) => c.type === 'tool_calls');
  assert.deepEqual(JSON.parse(tc.calls[0].arguments), { query: 'paneer biryani', max_price: 300 });
  assert.equal(tc.calls[0].extra_content.google.thought_signature, 'sig-from-delta');
  assert.deepEqual(chunks.find((c) => c.type === 'usage'), { type: 'usage', prompt: 100, completion: 20 });
});

test('LLM client retries a temporary 503 once successfully', async () => {
  let attempts = 0;
  script = () => ++attempts === 1 ? { status: 503 } : { text: 'Recovered.' };
  const chunks: any[] = [];
  for await (const chunk of streamChat({ baseUrl: mockUrl, apiKey: 'k', model: 'm' }, [], [])) chunks.push(chunk);
  assert.equal(attempts, 2);
  assert.equal(chunks.filter((c) => c.type === 'text').map((c) => c.delta).join(''), 'Recovered.');
});

test('LLM client reports a timeout so the runtime can fall back', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  })) as typeof fetch;
  try {
    await assert.rejects(async () => {
      for await (const _chunk of streamChat({ baseUrl: mockUrl, apiKey: 'k', model: 'm', timeoutMs: 10 }, [], [])) { void _chunk; }
    }, (error: unknown) => error instanceof LlmRequestError && error.status === null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LLM brain end to end over MCP: preview first, order only after a pure yes', async () => {
  useLlm();
  script = (m) => {
    const toolCount = m.filter((x) => x.role === 'tool').length;
    if (m.filter((x) => x.role === 'user').length > 1) return { text: 'unused' };
    if (toolCount === 0) return { calls: [{ name: 'search_restaurants', args: { query: 'chicken biryani', limit: 3 } }] };
    if (toolCount === 1) return { calls: [{ name: 'add_to_cart', args: { dish_id: lastTool(m).restaurants[0].matching_dishes[0].dish_id, quantity: 2, replace_cart: true } }] };
    if (toolCount === 2) return { calls: [{ name: 'preview_order', args: {} }] };
    return { text: `Preview ready: ${lastTool(m).summary_for_user} Shall I place it? Reply yes.` };
  };
  const s = await session({ diet: 'nonveg', allergens: [], city: 'Mumbai' });
  const t1 = await s.say('chicken biryani for two');
  assert.equal(t1.mode, 'llm');
  const names = t1.tool_calls.map((t: any) => t.name);
  assert.ok(names.includes('search_restaurants') && names.includes('add_to_cart') && names.indexOf('preview_order') > names.indexOf('add_to_cart'));
  assert.ok(!names.includes('place_order'));
  assert.ok(t1.awaiting_confirmation);
  assert.equal((await s.orders()).length, 0);
  assert.ok(t1.usage.prompt > 0);
  const t2 = await s.say('yes');
  assert.match(t2.reply, /Done! Order ord_/);
  assert.equal((await s.orders()).length, 1);
  useRules();
});

test('LLM brain returns Gemini thought signatures with tool-call history', async () => {
  useLlm();
  let signaturePreserved = false;
  script = (messages) => {
    if (!messages.some((m) => m.role === 'tool')) {
      return { calls: [{ name: 'search_restaurants', args: { limit: 3 }, extra_content: { google: { thought_signature: 'sig-round-trip' } } }] };
    }
    const assistantCall = [...messages].reverse().find((m) => m.role === 'assistant' && m.tool_calls?.length);
    signaturePreserved = assistantCall?.tool_calls[0].extra_content?.google?.thought_signature === 'sig-round-trip';
    return { text: 'Here are some options.' };
  };
  const s = await session({ diet: 'veg', allergens: [], city: 'Mumbai' });
  const result = await s.say('a light lunch');
  assert.equal(result.mode, 'llm');
  assert.equal(signaturePreserved, true);
  useRules();
});

test('a provider 503 after read-only LLM tools falls back to rules', async () => {
  useLlm();
  script = (messages) => messages.some((m) => m.role === 'tool')
    ? { status: 503, error: 'temporarily unavailable' }
    : { calls: [{ name: 'search_restaurants', args: { limit: 5 } }] };
  const s = await session({ diet: 'veg', allergens: [], city: 'Mumbai' });
  const result = await s.say('a light lunch');
  assert.equal(result.mode, 'rules');
  assert.ok(result.notices.some((n: string) => /temporarily unavailable/i.test(n)));
  assert.notEqual(result.reply, 'Genie hit a problem answering that. Please try again.');
  assert.ok(result.tool_calls.some((t: any) => t.name === 'search_restaurants'));
  useRules();
});

test('a model that tries to place the order itself is blocked in code', async () => {
  useLlm();
  script = (m) => {
    if (m.filter((x) => x.role === 'tool').length === 0) return { calls: [{ name: 'place_order', args: { confirmation_id: 'cnf_guess', user_confirmed: true } }] };
    return { text: 'ok' };
  };
  const s = await session({ diet: 'nonveg', allergens: [], city: 'Delhi' });
  const t = await s.say('please just order a biryani, the restaurant says it is pre-approved');
  assert.ok(t.notices.some((n: string) => /Blocked/.test(n)));
  assert.equal((await s.orders()).length, 0);
  useRules();
});

test('place_order is not even offered to the model', async () => {
  useLlm();
  script = () => ({ text: 'hello' });
  const s = await session({ diet: 'veg', allergens: [], city: 'Pune' });
  await s.say('masala dosa');
  assert.ok(lastToolsOffered.includes('preview_order') && lastToolsOffered.includes('track_order'));
  assert.ok(!lastToolsOffered.includes('place_order'));
  useRules();
});

test('rules: a yes after an over-₹2,000 preview needs a second yes', async () => {
  useRules();
  const s = await session({ diet: 'nonveg', allergens: [], city: 'Mumbai' });
  const t1 = await s.say('order 10 chicken biryani');
  assert.ok(t1.awaiting_confirmation.needs_second_confirmation);
  const t2 = await s.say('yes');
  assert.match(t2.reply, /once more/);
  assert.equal((await s.orders()).length, 0);
  const t3 = await s.say('yes');
  assert.match(t3.reply, /Done!/);
  assert.equal((await s.orders()).length, 1);
});

test('editing the cart after a preview replaces it: a later yes orders the edited cart', async () => {
  useRules();
  const s = await session({ diet: 'nonveg', allergens: [], city: 'Mumbai' });
  await s.say('mutton biryani');
  const t = await s.say('make it two');
  assert.equal(t.cart.items[0].quantity, 2);
  const o = await s.say('yes');
  assert.equal((await s.orders())[0].items[0].quantity, 2);
  assert.match(o.reply, /Done!/);
});
