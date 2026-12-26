# Architecture

```
 Claude Desktop / Cursor / Inspector ──┐
                                        ▼
 Genie web UI ── POST /api/chat ──►  Genie runtime ──(MCP client, user's own bearer token)──┐
      ▲  SSE: tokens, tool trace, cart, order          │ brain: LLM  or  rule planner         ▼
      └───────── GET /api/events ◄── event bus ◄── services ◄────────────────────────── POST /mcp  (8+2 tools)
                                                      ▲  ▲
                                         REST /api ───┘  └── simulator tick (1 s)        SQLite (node:sqlite)
```

One process. `services/*` is the only code that touches carts and orders; REST routes and MCP tools are thin adapters over it, so a rule can't be enforced on one surface and forgotten on the other. Genie reaches the services through `/mcp` over HTTP with the user's token, so its power is exactly what an external MCP client has.

## Data model (`src/db.ts`)

`users` (profile: diet, allergens JSON, city, address, lat/lng, budget) · `tokens` (SHA-256 hash of opaque bearer tokens, expiry) · `restaurants`, `dishes` (seeded, ids preserved) · `carts` (one per user, one restaurant) + `cart_items` · `confirmations` (id, user, **cart fingerprint**, total, flags, expiry, used) · `orders` (JSON line snapshot, status, prep/travel/eta, address snapshot, `confirmation_id UNIQUE`) · `order_events` (timeline). Every cart, confirmation and order row carries `user_id`; service functions take the user id from the verified token, never from tool arguments, and another user's order id looks the same as a missing one (`NOT_FOUND`).

Auth: passwords are scrypt-hashed with a per-user salt; login failures are throttled per email; unauthenticated endpoints are rate-limited per IP; only token hashes are stored.

## Order lifecycle and ETA

ETA = dish `prep_minutes` (max over the cart) + travel time, where travel = 3 min dispatch + haversine distance at 25 km/h from restaurant to the user's address. The simulator derives the status from time since placement (`ACCEPTED` at 0.5, `PREPARING` at 1, `OUT_FOR_DELIVERY` at prep, `DELIVERED` at prep+travel, in simulated minutes; `SIM_SPEED=60` makes one simulated minute one real second). Status is computed lazily on every read **and** by a 1 s ticker that pushes changes to SSE, writing each skipped transition to `order_events`. Cancel is allowed only in `PLACED`/`ACCEPTED`.

## Walkthrough answers

### Why does the confirmation id live in code?

A prompt can ask a model to "always confirm first"; it cannot make a model do it, and the model is the part an attacker (a restaurant description, a pushy user, a tool result) is trying to steer. So the rule is a property of the system:

- `preview_order` is the only thing that mints a confirmation id. It is random, single-use, expires in 10 minutes, belongs to one user, and is bound to a **fingerprint of the exact cart** (restaurant, dishes, quantities, prices). Any edit changes the fingerprint, so a stale preview can never order a different cart (`CONFIRMATION_STALE`).
- `place_order` re-checks everything at the moment of placement, inside one transaction: id valid for this user, unused, unexpired, fingerprint matches, restaurant open and in range, every line still passes diet/allergen checks for the *current* profile, and flags acknowledged. A replay returns the same order instead of a duplicate.
- `user_confirmed=true` is a second, explicit argument, so a client can't place an order by accident from a bare id.
- In Genie the model never gets `place_order` at all. Only the runtime calls it, and only when the user's message is a *pure* yes ("yes", "go ahead"; not "yes but make it two") to a preview that was shown in an **earlier** turn. If the model tries anyway, the call is blocked and a notice is shown. For totals above ₹2,000 or over budget the runtime asks again ("reply yes once more to confirm ₹X") and requires a second yes.

For third-party clients (Claude Desktop) the server can't see the human, so it does what it can: the id requirement, `user_confirmed`, server instructions, tool descriptions, and the over-limit acknowledgement. Whether the person really said yes is then the client's job; that boundary is stated rather than hidden.

### How does the agent decide to ask versus act?

Policy (`agent/ambiguity.ts`, prompt in `agent/llmBrain.ts`): **ask exactly one question only when acting would mean guessing something neither the request nor the profile answers.** Two cases are decided in code before any model runs: an edit with nothing in the cart ("make it two"), and a request with no food signal at all ("something nice"). Everything else is acted on using profile defaults (diet, allergens, city, budget), and the assumptions are shown in the preview (filters applied, budget, ETA) so the user can correct them. Destructive or costly steps are never acted on without the preview and yes, regardless of how clear the request was. When something fails (allergen refusal, nothing matches, over budget) Genie explains in one sentence and offers alternatives it found with the tools, rather than substituting silently.

### One eval failure and what I changed

Found by the eval's track-and-cancel scenario. Two separate failures were hiding behind one red row:

1. **Real bug, MCP server.** For failed tool calls I returned `isError: true` *and* a `structuredContent` error body. A client that lists tools first (the TypeScript SDK client, as Genie's own client does) validates any structured content against the tool's `outputSchema`, so every error surfaced as `-32602 Structured content does not match the tool's output schema` instead of `NOT_FOUND` or `ALLERGEN_BLOCKED`. My first MCP tests passed because they didn't call `listTools()` before calling an erroring tool. **Change:** error results are text-only; the test helper now lists tools first, and a regression test covers it. This would have broken refusals in real clients.
2. **Agent bug.** "where is my order?" with an empty cart was caught by the "no food signal" gate and answered with "what are you in the mood for?". **Change:** the gate skips tracking/cancel/cart commands.

A third row, intents #5 and #29, I did not "fix": the dataset has no biryani in Pune. I kept the strict number (38/40) as the headline and report them separately.

## Trade-offs

- **SQLite via `node:sqlite`** instead of Postgres: zero setup and a real schema with constraints, at the cost of an experimental Node API and a single-writer database. The service layer is the only SQL consumer.
- **Stateless MCP** (new server per request, user from the bearer token): trivially scalable and no session store, but no server-initiated notifications. Order updates reach the chat through SSE instead.
- **Rule planner kept alongside the LLM brain**: it makes evals reproducible and the demo work offline; it is deliberately not the product.
- **Allergen name-keyword net** over-blocks on purpose (e.g. anything with "butter" for a dairy allergy) because a false refusal costs a re-pick, while a miss costs a person.
