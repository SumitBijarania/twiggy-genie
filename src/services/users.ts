import type { Database } from '../db.js';
import { TwiggyError } from '../errors.js';
import { DIETS, normalizeAllergens, normalizeDiet, type Diet } from '../domain/guardrails.js';

export interface User {
  id: string; email: string | null; name: string | null; address_line: string | null; city: string;
  lat: number | null; lng: number | null; diet: Diet; allergens: string[]; budget: number | null; is_eval: boolean;
}
export interface Address { line: string; lat: number; lng: number }

const CITY_ALIASES: Record<string, string> = { bangalore: 'Bengaluru', bombay: 'Mumbai', madras: 'Chennai', poona: 'Pune', 'new delhi': 'Delhi' };

export function resolveCity(ctx: Database, raw: unknown): string {
  const s = String(raw ?? '').trim().toLowerCase();
  const alias = CITY_ALIASES[s];
  const cities = [...ctx.catalog.cityCentroid.keys()];
  const hit = alias ?? cities.find((c) => c.toLowerCase() === s);
  if (!hit) throw new TwiggyError('BAD_REQUEST', `Unsupported city "${raw}". Twiggy delivers in: ${cities.join(', ')}.`);
  return hit;
}

export interface ProfileInput {
  name?: string; address_line?: string; city?: string; lat?: number; lng?: number;
  diet?: string; allergens?: string[]; budget?: number | null;
}

export function parseProfile(ctx: Database, input: ProfileInput, base?: Partial<User>) {
  const diet = input.diet !== undefined ? normalizeDiet(input.diet) : (base?.diet ?? null);
  if (!diet) throw new TwiggyError('BAD_REQUEST', `diet must be one of ${DIETS.join(', ')}.`);
  const city = input.city !== undefined ? resolveCity(ctx, input.city) : base?.city;
  if (!city) throw new TwiggyError('BAD_REQUEST', 'city is required.');
  const allergens = input.allergens !== undefined ? normalizeAllergens(input.allergens) : (base?.allergens ?? []);
  let budget: number | null = base?.budget ?? null;
  if (input.budget !== undefined) {
    if (input.budget === null) budget = null;
    else if (Number.isFinite(input.budget) && input.budget > 0 && input.budget < 1_000_000) budget = Math.round(input.budget);
    else throw new TwiggyError('BAD_REQUEST', 'budget must be a positive number of rupees.');
  }
  let lat = input.lat !== undefined ? input.lat : base?.lat ?? null;
  let lng = input.lng !== undefined ? input.lng : base?.lng ?? null;
  // A changed city invalidates old coordinates unless new ones were supplied.
  if (input.city !== undefined && base?.city && city !== base.city && input.lat === undefined) { lat = null; lng = null; }
  if ((lat === null) !== (lng === null)) throw new TwiggyError('BAD_REQUEST', 'Provide both lat and lng, or neither.');
  if (lat !== null && (Math.abs(lat) > 90 || Math.abs(lng!) > 180)) throw new TwiggyError('BAD_REQUEST', 'lat/lng out of range.');
  return {
    name: input.name !== undefined ? String(input.name).slice(0, 80) : base?.name ?? null,
    address_line: input.address_line !== undefined ? String(input.address_line).slice(0, 200) : base?.address_line ?? null,
    city, diet, allergens, budget, lat, lng,
  };
}

function rowToUser(r: any): User {
  return { ...r, allergens: JSON.parse(r.allergens), is_eval: !!r.is_eval };
}

export function getUser(ctx: Database, id: string): User {
  const r = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!r) throw new TwiggyError('UNAUTHORIZED', 'Unknown user.');
  return rowToUser(r);
}

export function getUserByEmail(ctx: Database, email: string): (User & { password_hash: string | null }) | null {
  const r = ctx.db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase());
  return r ? { ...rowToUser(r), password_hash: (r as any).password_hash } : null;
}

/** Delivery address. If the user has no coordinates yet, fall back to the centre of their city. */
export function addressOf(ctx: Database, u: User): Address {
  const c = ctx.catalog.cityCentroid.get(u.city)!;
  return {
    line: u.address_line || `${u.city} (city centre)`,
    lat: u.lat ?? c.lat,
    lng: u.lng ?? c.lng,
  };
}

export function updateProfile(ctx: Database, id: string, input: ProfileInput): User {
  const cur = getUser(ctx, id);
  const p = parseProfile(ctx, input, cur);
  ctx.db.prepare('UPDATE users SET name=?, address_line=?, city=?, lat=?, lng=?, diet=?, allergens=?, budget=? WHERE id=?')
    .run(p.name, p.address_line, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, id);
  return getUser(ctx, id);
}

export const publicProfile = (ctx: Database, u: User) => ({
  id: u.id, email: u.email, name: u.name, diet: u.diet, allergens: u.allergens, budget: u.budget, city: u.city,
  address: addressOf(ctx, u),
});
