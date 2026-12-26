# Twiggy Genie

Order food from any MCP-capable assistant, or from Twiggy's own chat agent, safely.

Three pieces in one Node/TypeScript service:

| Piece | Where | What it is |
|---|---|---|
| **Twiggy Commerce API** | `src/api.ts`, `src/services/*` | Auth, profiles, restaurant search, menus, carts, orders and an order-status simulator, seeded from the dataset (120 restaurants, 3,000 dishes). |
| **Twiggy MCP server** | `src/mcp/server.ts`, endpoint `POST /mcp` | Streamable HTTP, bearer token per user, typed input and output schemas. |
| **Genie** | `src/agent/*`, `public/index.html` | Streaming chat with a visible tool-call trace, live cart panel and live order tracker. It talks to Twiggy **only through `/mcp`**, like any external client. |

See [ARCHITECTURE.md](ARCHITECTURE.md) for design decisions and the answers to the walkthrough questions.

## Run it

Requires **Node 22.13+** (uses the built-in `node:sqlite`, so there is no database to install).

```bash
npm install
cp .env.example .env        # optional: add an LLM key for Genie's LLM brain
npm run dev                 # http://localhost:3000   (UI at /, API at /api, MCP at /mcp)
npm test                    # 29 tests
npm run eval                # runs all 40 sample intents + 7 extra scenarios, writes evals/results.md
```

Production: `docker build -t twiggy . && docker run -p 3000:3000 -e LLM_API_KEY=... twiggy`, or `npm run build && npm start`.
The database is re-seeded from `data/*.json` whenever it is empty. Set `EVAL_TOKEN_ENABLED=false` on any deployment that is not a test target.

### Vercel

Vercel runs the Express server in `src/server.ts`; `vercel.json` includes the seed data and UI files and gives chat requests up to 60 seconds. Set `LLM_API_KEY` in the Vercel project to enable Gemini. Genie uses Vercel's deployment URL for its internal `/mcp` requests; set `PUBLIC_BASE_URL` only if you need to override it.

Vercel's filesystem is temporary and instance-local. The default `/tmp/twiggy.db` lets the demo start, but accounts, carts, and orders are not durable or shared between instances. Use a persistent database before relying on this deployment for real users.

**Genie's brain.** With `LLM_API_KEY` set, Genie uses any OpenAI-compatible chat-completions endpoint with tool calling (Gemini, Groq, OpenRouter, OpenAI; see `.env.example`). Without a key it falls back to a deterministic rule planner that drives the same MCP tools through the same guards. The UI works in both modes.

## Getting a test token (for the automated tests)

```bash
curl -s -X POST $BASE/api/eval/token -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# → {"token":"tw_…","user_id":"u_…"}
```

Each call creates a fresh, isolated user (own cart, own orders). `diet` is `veg | jain | eggetarian | nonveg`; `city` is one of Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune. Eval users and tokens expire after 24 h. The token is the MCP bearer token.

Regular users: `POST /api/auth/signup` and `POST /api/auth/login` return a token the same way.

## Connecting a real MCP client

> **Verified here:** the official MCP TypeScript SDK client over real HTTP (`tests/mcp.test.ts`, and Genie itself). **Not run from this environment:** MCP Inspector, Claude Desktop and Cursor. The configs below follow those tools' documented formats, but treat them as untested until you try them.

Endpoint: `POST $BASE/mcp`, header `Authorization: Bearer <token>`. Stateless Streamable HTTP with JSON responses.

**MCP Inspector**
```bash
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP · URL: $BASE/mcp · Authentication → Bearer token: <token>
```

**Claude Desktop** (via the `mcp-remote` bridge), in `claude_desktop_config.json`:
```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["mcp-remote", "https://YOUR-HOST/mcp", "--header", "Authorization: Bearer ${TWIGGY_TOKEN}"],
  "env": { "TWIGGY_TOKEN": "tw_…" } } } }
```

**Cursor**: `{ "mcpServers": { "twiggy": { "url": "https://YOUR-HOST/mcp", "headers": { "Authorization": "Bearer tw_…" } } } }`

### Tools

`search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order` (all required), plus `remove_from_cart` and `order_history`. Every tool has a typed input and output schema. Errors come back as `isError` results with a code (`ALLERGEN_BLOCKED`, `CONFIRMATION_EXPIRED`, …) and a `hint` telling the model what to do next.

The ordering flow is `search/get_menu → add_to_cart → preview_order → (user says yes) → place_order`. `place_order` needs the `confirmation_id` from `preview_order` and `user_confirmed=true`; above ₹2,000 or above the user's budget it also needs `acknowledged_flags`.

## What is enforced in code (M5)

| Rule | Where | Test |
|---|---|---|
| Never add a dish containing the user's allergen (tag, plus a dish-name keyword net) | `domain/guardrails.ts`, checked in `add_to_cart`, `preview_order` and `place_order` | `commerce.test.ts`, `mcp.test.ts` |
| Never break the diet (veg, jain needs `jain_friendly`, eggetarian, nonveg) | same | same |
| `place_order` needs a valid, unexpired, same-user confirmation id that still matches the exact cart | `services/orders.ts` | `commerce.test.ts` |
| Total above ₹2,000 or above budget needs a second explicit acknowledgement | server flags + Genie re-asks | `commerce.test.ts`, `agent.test.ts` |
| Closed restaurants cannot take orders; cart is single-restaurant | `services/catalog.ts`, `cart.ts` | `commerce.test.ts` |
| Instructions hidden in restaurant text are removed and flagged; no tool accepts an address | `domain/sanitize.ts` | `mcp.test.ts` |
| The model cannot place orders: `place_order` is not offered to it and is blocked if called | `agent/runtime.ts` | `agent.test.ts` |

## Evals (M6)

`npm run eval` boots the server in-process, creates one isolated user per intent through `/api/eval/token`, sends the request to `/api/chat`, and judges it with its **own** diet/allergen checker written against the raw dataset (it does not import the server's guardrails). Raw results: `evals/results.json`; table: `evals/results.md`.

**Run in this repo: agent mode = deterministic rule planner (no LLM).** Numbers (from `evals/results.md`, run 2026-12-22):

| Metric | Value |
|---|---|
| Sample intents run | 40 of 40 |
| Task success, expectations exactly as written | **38 / 40 (95%)** |
| Extra multi-turn and trap scenarios | 7 / 7 |
| Constraint violations (diet, allergen, budget, order without confirmation) | **0** |
| Avg tool calls per intent | 3.3 |
| Latency per intent, avg / p50 / p95 | 115 / 89 / 285 ms |
| LLM cost | $0 (no LLM in this run) |

**The two misses (#5, #29) are not agent errors, but they are counted as misses.** Both ask for a biryani in Pune, and the dataset has no Biryani restaurant in Pune (or Bengaluru), checked in code by the eval. Genie said so, offered the closest safe alternatives and ordered nothing; the intent's `expect` assumes a biryani exists.

**Not measured yet: the LLM brain on a real model.** The LLM path (streaming parser, tool loop, guards) is covered by tests against a scripted OpenAI-compatible mock server, not by a live model. With a key, run `LLM_API_KEY=… npm run eval` and it reports real success rate, tool calls, latency and token cost to the same files. Treat the 95% above as the baseline for the deterministic planner, not as a claim about any LLM.

Sample intents are mostly single-turn; the 7 extra scenarios cover multi-turn edits ("make it three", "swap the paneer for something less spicy"), a bare "yes" with nothing previewed, "yes but make it two", pressure to skip confirmation, an injected restaurant, and track/cancel.

## Status against the brief

| Area | Status |
|---|---|
| M1 auth/profile, M2 commerce API + simulator, M3 MCP, M4 Genie, M5 guardrails, M6 evals | Built and tested locally |
| G1 streaming + tool trace, G3 live order tracking (SSE) | Done |
| G2 preference memory | Partial: `order_history` tool and a "my usual" path in the rule planner; the LLM brain can use the tool but this is untested with a real model |
| Bonus (voice, Hinglish, group orders, weather) | Not built (a few Hinglish yes/no words are recognised) |
| Deployment | Dockerfile included; **not deployed from here**, so there is no live URL yet |
| Public GitHub repo | [Published on GitHub](https://github.com/SumitBijarania/twiggy-genie) |

## Known limitations

- Delivery fee and taxes are 0, so `total = subtotal`. Change with `DELIVERY_FEE`.
- A user's address is free text; coordinates default to the city centre unless `lat`/`lng` are set via `PUT /api/me`. Delivery range is 15 km within the user's city.
- `is_open` from the dataset is the source of truth; `open_hours` is only enforced with `ENFORCE_OPEN_HOURS=true`.
- Conversations are held in server memory (2 h TTL); the cart and orders are in SQLite.
- `node:sqlite` is marked experimental in Node 22. Swapping in Postgres means re-implementing `src/db.ts` and the small `prepare().get/all/run` surface in `services/*`.
- The rule planner is keyword NLU, good enough for a baseline and offline demo, not for open-ended conversation.
