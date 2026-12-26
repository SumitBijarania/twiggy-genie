import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

const stem = (t: string) => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t);
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);

/** Dish vocabulary comes from the catalogue itself, so new dishes are understood without code changes. */
export const DISH_WORDS: Set<string> = (() => {
  const dishes = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'dishes.json'), 'utf8')) as { name: string }[];
  const set = new Set<string>();
  const generic = new Set(['combo', 'large', 'regular', 'special', 'veg', 'mysore', 'hyderabadi']);
  for (const d of dishes) for (const w of words(d.name)) if (!generic.has(w)) set.add(stem(w));
  set.add('mysore'); set.add('hyderabadi');
  return set;
})();

export const CUISINES: Record<string, string> = {
  chinese: 'Chinese', 'south indian': 'South Indian', 'north indian': 'North Indian', 'street food': 'Street Food', healthy: 'Healthy',
  seafood: 'Seafood', biryani: 'Biryani', dessert: 'Desserts', desserts: 'Desserts', sweet: 'Desserts', sweets: 'Desserts',
};
export const DESSERT_DISHES = new Set(['gulab jamun', 'rasmalai', 'fruit custard', 'chocolate brownie', 'peanut chikki']);

const EXTRA = ['breakfast', 'lunch', 'dinner', 'snack', 'snacks', 'brunch', 'spicy', 'spice', 'mild', 'light', 'crispy', 'cheap', 'cheapest', 'popular', 'recommend', 'recommended', 'top', 'rated',
  'veg', 'vegetarian', 'jain', 'nonveg', 'egg', 'eggs', 'dessert', 'desserts', 'sweet', 'chinese', 'south', 'north', 'indian', 'street', 'healthy', 'seafood', 'usual', 'again', 'track', 'cancel', 'cart', 'clear', 'empty', 'remove', 'swap'];
export const FOOD_SIGNALS = new Set<string>([...DISH_WORDS, ...EXTRA]);
