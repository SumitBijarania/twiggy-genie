import type { User } from '../services/users.js';
import { parseCount, STOPWORDS } from './language.js';
import { FOOD_SIGNALS } from './vocab.js';

/**
 * Ask-or-act policy, in code. Genie asks exactly ONE question, and only when acting would mean guessing about something
 * the user has not told us and the profile cannot answer:
 *   1. An edit ("make it two", "swap it") with nothing in the cart to edit.
 *   2. A request with no food signal at all ("something nice", "I'm hungry").
 * Everything else is acted on using profile defaults (diet, allergens, city, budget) and the assumptions are stated aloud.
 */
const EDIT = /\b(make it|make that|one more|another one|same again|add one more|swap|replace|change (it|that)|remove it|the same)\b/;
const COMMAND = /\b(track|status|where(?:'s| is)|cancel|cart|history|usual|reorder|my order|last order)\b/;
const GREET = /^(hi|hello|hey|hii+|namaste|yo)[\s!.]*$/;

export function ambiguityQuestion(text: string, s: { cartEmpty: boolean; hasPending: boolean; user: User }): string | null {
  const t = text.toLowerCase().replace(/[’]/g, "'").trim();
  if (GREET.test(t)) return `Hi! What would you like to eat today?`;
  if (!s.cartEmpty || s.hasPending || COMMAND.test(t)) return null;
  if (EDIT.test(t)) return `Your cart is empty right now, so what should I make that for you: a dish, a cuisine, or something like "spicy under ₹300"?`;
  const words = t.replace(/[^a-z0-9\s']/g, ' ').split(/\s+/).filter(Boolean);
  const meaningful = words.filter((w) => !STOPWORDS.has(w));
  const hasSignal = words.some((w) => FOOD_SIGNALS.has(w) || FOOD_SIGNALS.has(w.replace(/s$/, '')) || parseCount(w) !== undefined) || /\d/.test(t);
  if (!hasSignal && meaningful.length <= 4) return `What are you in the mood for: a particular dish or cuisine, or something like spicy, light or sweet?`;
  return null;
}
