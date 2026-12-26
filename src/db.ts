import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { normalizeAllergens, type Diet } from './domain/guardrails.js';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE,
  password_hash TEXT,
  name          TEXT,
  address_line  TEXT,
  city          TEXT NOT NULL,
  lat           REAL,
  lng           REAL,
  diet          TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens     TEXT NOT NULL DEFAULT '[]',
  budget        INTEGER,
  is_eval       INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL, description TEXT,
  lat REAL NOT NULL, lng REAL NOT NULL, rating REAL, open_hours TEXT, is_open INTEGER NOT NULL, price_band INTEGER
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  veg_type TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')), jain_friendly INTEGER NOT NULL,
  spice_level INTEGER NOT NULL, allergens TEXT NOT NULL DEFAULT '[]', price INTEGER NOT NULL,
  prep_minutes INTEGER NOT NULL, rating REAL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
-- One open cart per user. A cart belongs to exactly one restaurant.
CREATE TABLE IF NOT EXISTS carts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (user_id, dish_id)
);
-- A confirmation is minted only by preview_order and bound to (user, exact cart contents, total).
CREATE TABLE IF NOT EXISTS confirmations (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  total       INTEGER NOT NULL,
  flags       TEXT NOT NULL DEFAULT '[]',
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  order_id    TEXT
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  items TEXT NOT NULL,              -- JSON snapshot of lines (name, qty, price) at order time
  total INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  prep_minutes INTEGER NOT NULL,
  travel_minutes INTEGER NOT NULL,
  eta_minutes INTEGER NOT NULL,
  address TEXT NOT NULL,            -- snapshot of the user's profile address at order time
  placed_at INTEGER NOT NULL,
  cancelled_at INTEGER,
  confirmation_id TEXT UNIQUE REFERENCES confirmations(id)
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at DESC);
CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  at INTEGER NOT NULL
);
`;

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

export interface Catalog {
  restaurants: Map<string, Restaurant>;
  dishes: Map<string, Dish>;
  dishesByRestaurant: Map<string, Dish[]>;
  cityCentroid: Map<string, { lat: number; lng: number }>;
}

export interface Database { db: DatabaseSync; catalog: Catalog }

export function openDatabase(file = config.dbPath): Database {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  seedIfEmpty(db);
  return { db, catalog: loadCatalog(db) };
}

function seedIfEmpty(db: DatabaseSync) {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM restaurants').get() as { n: number }).n;
  if (n > 0) return;
  const restaurants = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'restaurants.json'), 'utf8')) as Restaurant[];
  const dishes = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'dishes.json'), 'utf8')) as Dish[];
  db.exec('BEGIN');
  try {
    const ir = db.prepare('INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of restaurants) ir.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    const id = db.prepare('INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const d of dishes) id.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(normalizeAllergens(d.allergens)), d.price, d.prep_minutes, d.rating);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function loadCatalog(db: DatabaseSync): Catalog {
  const restaurants = new Map<string, Restaurant>();
  const dishes = new Map<string, Dish>();
  const dishesByRestaurant = new Map<string, Dish[]>();
  for (const r of db.prepare('SELECT * FROM restaurants').all() as any[]) {
    restaurants.set(r.id, { ...r, is_open: !!r.is_open });
  }
  for (const d of db.prepare('SELECT * FROM dishes ORDER BY id').all() as any[]) {
    const dish: Dish = { ...d, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) };
    dishes.set(dish.id, dish);
    (dishesByRestaurant.get(dish.restaurant_id) ?? dishesByRestaurant.set(dish.restaurant_id, []).get(dish.restaurant_id)!).push(dish);
  }
  const acc = new Map<string, { lat: number; lng: number; n: number }>();
  for (const r of restaurants.values()) {
    const a = acc.get(r.city) ?? { lat: 0, lng: 0, n: 0 };
    a.lat += r.lat; a.lng += r.lng; a.n++; acc.set(r.city, a);
  }
  const cityCentroid = new Map([...acc].map(([c, a]) => [c, { lat: a.lat / a.n, lng: a.lng / a.n }]));
  return { restaurants, dishes, dishesByRestaurant, cityCentroid };
}

/** Run fn inside a SQLite transaction (synchronous driver, so this is atomic per process). */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export type { Diet };
