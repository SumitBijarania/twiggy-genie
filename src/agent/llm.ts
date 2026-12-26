import { config } from '../config.js';

export interface ToolCall { id: string; name: string; arguments: string; extra_content?: Record<string, unknown> }
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: Record<string, unknown> }[];
  tool_call_id?: string;
}
export type LlmChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_calls'; calls: ToolCall[] }
  | { type: 'usage'; prompt: number; completion: number };

export interface LlmOptions { baseUrl: string; apiKey: string; model: string; signal?: AbortSignal; timeoutMs?: number }

export class LlmRequestError extends Error {
  constructor(readonly status: number | null, message: string) {
    super(message);
    this.name = 'LlmRequestError';
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const cleanup = () => signal.removeEventListener('abort', abort);
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function mergeExtraContent(current: Record<string, unknown> | undefined, incoming: Record<string, unknown>): Record<string, unknown> {
  const currentGoogle = record(current?.google);
  const incomingGoogle = record(incoming.google);
  return {
    ...current,
    ...incoming,
    ...(currentGoogle || incomingGoogle ? { google: { ...currentGoogle, ...incomingGoogle } } : {}),
  };
}

/** Provider-agnostic: anything speaking the OpenAI chat-completions streaming protocol (Gemini, Groq, OpenRouter, OpenAI...). */
export async function* streamChat(opts: LlmOptions, messages: LlmMessage[], tools: unknown[]): AsyncGenerator<LlmChunk> {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, opts.timeoutMs ?? 20_000);
  const abort = () => controller.abort(opts.signal?.reason);
  if (opts.signal?.aborted) abort();
  else opts.signal?.addEventListener('abort', abort, { once: true });

  try {
    const request = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({ model: opts.model, messages, tools, tool_choice: 'auto', stream: true, stream_options: { include_usage: true }, temperature: 0.2 }),
      signal: controller.signal,
    };
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${opts.baseUrl}/chat/completions`, request);
      if ((res.ok && res.body) || res.status !== 503 || attempt === 2) break;
      await res.text().catch(() => '');
      await wait(500 * (attempt + 1), controller.signal);
    }
    if (!res.ok || !res.body) throw new LlmRequestError(res.status, `LLM request failed: ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);

    const acc = new Map<number, ToolCall>();
    const decoder = new TextDecoder();
    let buf = '';
    let messageExtraContent: Record<string, unknown> | undefined;
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(part, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let j: any;
        try { j = JSON.parse(payload); } catch { continue; }
        if (j.usage) yield { type: 'usage', prompt: j.usage.prompt_tokens ?? 0, completion: j.usage.completion_tokens ?? 0 };
        const delta = j.choices?.[0]?.delta;
        if (!delta) continue;
        const deltaExtraContent = record(delta.extra_content);
        if (deltaExtraContent) {
          messageExtraContent = messageExtraContent
            ? mergeExtraContent(messageExtraContent, deltaExtraContent)
            : deltaExtraContent;
        }
        if (delta.content) yield { type: 'text', delta: delta.content };
        for (const tc of delta.tool_calls ?? []) {
          const i = tc.index ?? 0;
          const cur = acc.get(i) ?? { id: '', name: '', arguments: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.arguments += tc.function.arguments;
          const extraContent = record(tc.extra_content);
          if (extraContent) cur.extra_content = cur.extra_content
            ? mergeExtraContent(cur.extra_content, extraContent)
            : extraContent;
          acc.set(i, cur);
        }
      }
    }
    if (acc.size && messageExtraContent) {
      const firstIndex = [...acc.keys()].sort((a, b) => a - b)[0];
      const firstCall = acc.get(firstIndex)!;
      firstCall.extra_content = mergeExtraContent(messageExtraContent, firstCall.extra_content ?? {});
    }
    if (acc.size) yield { type: 'tool_calls', calls: [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${i}_${Date.now()}` })) };
  } catch (e) {
    if (timedOut && !opts.signal?.aborted) throw new LlmRequestError(null, 'LLM request timed out.');
    throw e;
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', abort);
  }
}

/** Some providers reject JSON-schema keywords they do not implement; keep to the portable subset. */
const DROP = new Set(['$schema', 'additionalProperties', 'pattern', 'propertyNames', 'exclusiveMinimum', 'exclusiveMaximum', 'maxLength', 'minLength']);
export function portableSchema(s: any): any {
  if (Array.isArray(s)) return s.map(portableSchema);
  if (s && typeof s === 'object') return Object.fromEntries(Object.entries(s).filter(([k]) => !DROP.has(k)).map(([k, v]) => [k, portableSchema(v)]));
  return s;
}

export const llmOptions = (): LlmOptions => ({ baseUrl: config.llm.baseUrl, apiKey: config.llm.apiKey, model: config.llm.model });
