import crypto from 'node:crypto';
import type { Database } from '../db.js';
import { config } from '../config.js';
import { now } from '../clock.js';
import { TwiggyError } from '../errors.js';
import { getUser, getUserByEmail, parseProfile, type ProfileInput, type User } from './users.js';

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
function verifyPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const h = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(h, Buffer.from(hashHex, 'hex'));
}

export function issueToken(ctx: Database, userId: string, kind: 'session' | 'eval', ttlSec?: number): string {
  const token = `tw_${crypto.randomBytes(32).toString('base64url')}`;
  const ttl = ttlSec ?? (kind === 'eval' ? config.evalTokenTtlSec : config.tokenTtlSec);
  // Only a hash is stored: a leaked database does not leak usable bearer tokens.
  ctx.db.prepare('INSERT INTO tokens VALUES (?,?,?,?,?)').run(sha256(token), userId, kind, now() + ttl * 1000, now());
  return token;
}

export function authenticate(ctx: Database, token: string | undefined): User {
  if (!token) throw new TwiggyError('UNAUTHORIZED', 'Missing bearer token.');
  const row = ctx.db.prepare('SELECT user_id, expires_at FROM tokens WHERE token_hash = ?').get(sha256(token)) as { user_id: string; expires_at: number } | undefined;
  if (!row || row.expires_at < now()) throw new TwiggyError('UNAUTHORIZED', 'Invalid or expired token.');
  return getUser(ctx, row.user_id);
}

const failures = new Map<string, { n: number; first: number }>();
function throttle(email: string) {
  const f = failures.get(email);
  if (f && now() - f.first > 15 * 60_000) failures.delete(email);
  if ((failures.get(email)?.n ?? 0) >= 10) throw new TwiggyError('RATE_LIMITED', 'Too many failed logins. Try again in 15 minutes.');
}

function insertUser(ctx: Database, p: ReturnType<typeof parseProfile>, extra: { email: string | null; password_hash: string | null; is_eval: boolean }): User {
  const id = `u_${crypto.randomBytes(9).toString('base64url')}`;
  ctx.db.prepare('INSERT INTO users (id,email,password_hash,name,address_line,city,lat,lng,diet,allergens,budget,is_eval,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, extra.email, extra.password_hash, p.name, p.address_line, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, extra.is_eval ? 1 : 0, now());
  return getUser(ctx, id);
}

export function signup(ctx: Database, input: { email: string; password: string } & ProfileInput) {
  const email = String(input.email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new TwiggyError('BAD_REQUEST', 'A valid email is required.');
  if (typeof input.password !== 'string' || input.password.length < 8) throw new TwiggyError('BAD_REQUEST', 'Password must be at least 8 characters.');
  if (getUserByEmail(ctx, email)) throw new TwiggyError('CONFLICT', 'An account with this email already exists.');
  const p = parseProfile(ctx, { diet: 'veg', city: 'Bengaluru', ...input } as ProfileInput);
  const user = insertUser(ctx, p, { email, password_hash: hashPassword(input.password), is_eval: false });
  return { user, token: issueToken(ctx, user.id, 'session') };
}

export function login(ctx: Database, emailRaw: string, password: string) {
  const email = String(emailRaw ?? '').trim().toLowerCase();
  throttle(email);
  const u = getUserByEmail(ctx, email);
  // Same error and similar work for unknown email vs wrong password.
  const ok = verifyPassword(String(password ?? ''), u?.password_hash ?? null);
  if (!u || !ok) {
    const f = failures.get(email) ?? { n: 0, first: now() }; f.n++; failures.set(email, f);
    throw new TwiggyError('UNAUTHORIZED', 'Incorrect email or password.');
  }
  failures.delete(email);
  return { user: u, token: issueToken(ctx, u.id, 'session') };
}

/** POST /api/eval/token: a fresh, isolated user per call so automated tests never share carts or orders. */
export function createEvalUser(ctx: Database, profile: ProfileInput) {
  const p = parseProfile(ctx, { diet: 'veg', city: 'Bengaluru', ...profile });
  const user = insertUser(ctx, p, { email: null, password_hash: null, is_eval: true });
  return { user, token: issueToken(ctx, user.id, 'eval') };
}

/** Remove expired tokens and day-old eval users (cascades to carts, orders, confirmations). */
export function purge(ctx: Database) {
  ctx.db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(now());
  ctx.db.prepare('DELETE FROM users WHERE is_eval = 1 AND created_at < ?').run(now() - config.evalTokenTtlSec * 1000);
}
