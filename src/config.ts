import fs from 'node:fs';
import path from 'node:path';

/** Project root = nearest ancestor with package.json (works from src/ under tsx and from dist/src/ when compiled). */
function findRoot(): string {
  let dir = import.meta.dirname;
  while (!fs.existsSync(path.join(dir, 'package.json'))) { const up = path.dirname(dir); if (up === dir) break; dir = up; }
  return dir;
}
export const ROOT = findRoot();
const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 3000),
  dbPath: process.env.DB_PATH ?? (process.env.VERCEL === '1' ? '/tmp/twiggy.db' : path.join(ROOT, 'twiggy.db')),
  dataDir: process.env.DATA_DIR ?? path.join(ROOT, 'data'),
  publicDir: path.join(ROOT, 'public'),

  /** Order simulator: 1 simulated minute passes every (60 / simSpeed) real seconds. 60 => 1 sim-minute per real second. */
  simSpeed: num(process.env.SIM_SPEED, 60),

  /** Confirmation ids returned by preview_order are valid for this long. */
  confirmationTtlSec: num(process.env.CONFIRMATION_TTL_SEC, 600),
  /** Orders above this total need a second, explicit acknowledgement (M5). */
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  deliveryFee: num(process.env.DELIVERY_FEE, 0),
  maxDeliveryKm: num(process.env.MAX_DELIVERY_KM, 15),
  maxQtyPerLine: 50,
  /** If true, open_hours is enforced against the server clock in addition to is_open. Off by default: is_open is the dataset's source of truth. */
  enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === 'true',

  tokenTtlSec: num(process.env.TOKEN_TTL_SEC, 30 * 24 * 3600),
  evalTokenTtlSec: num(process.env.EVAL_TOKEN_TTL_SEC, 24 * 3600),
  evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== 'false',

  /** Self-URL used by the in-process Genie agent to reach /mcp over HTTP, exactly like any external MCP client. */
  publicBaseUrl: process.env.PUBLIC_BASE_URL ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined),

  llm: {
    baseUrl: (process.env.LLM_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
    apiKey: process.env.LLM_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
    /** USD per 1M tokens, only used for the eval cost column. */
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0.1),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0.4),
  },
  /** 'llm' | 'rules'. Default: llm when a key is configured, rules otherwise. */
  agentMode: (process.env.AGENT_MODE ?? (process.env.LLM_API_KEY ? 'llm' : 'rules')) as 'llm' | 'rules',
};
