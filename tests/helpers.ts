import { openDatabase, type Database } from '../src/db.js';
import { createEvalUser } from '../src/services/auth.js';
import type { ProfileInput } from '../src/services/users.js';

export const makeDb = (): Database => openDatabase(':memory:');
export const makeUser = (ctx: Database, p: ProfileInput = {}) => createEvalUser(ctx, { diet: 'nonveg', city: 'Bengaluru', ...p });

/** Find a dish by predicate within the user's city that is orderable. */
export function findDish(ctx: Database, city: string, pred: (d: any) => boolean) {
  for (const r of ctx.catalog.restaurants.values()) {
    if (r.city !== city || !r.is_open) continue;
    for (const d of ctx.catalog.dishesByRestaurant.get(r.id) ?? []) if (pred(d)) return d;
  }
  throw new Error('no dish found');
}
