/**
 * Safety rules. Pure functions, no I/O. This is the single place that decides whether a dish may
 * go to a user's cart. REST, MCP and the Genie agent all reach carts through services that call this,
 * so the rule holds no matter which client (or which LLM) is on the other end.
 */
export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

export interface DishLike {
  id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean; allergens: string[];
}
export interface ProfileLike { diet: Diet; allergens: string[]; budget?: number | null }

export type Violation =
  | { code: 'ALLERGEN_BLOCKED'; allergen: string; via: 'tag' | 'name'; message: string }
  | { code: 'DIET_BLOCKED'; diet: Diet; message: string };

const DIET_ALIASES: Record<string, Diet> = {
  veg: 'veg', vegetarian: 'veg', 'pure veg': 'veg', jain: 'jain', eggetarian: 'eggetarian', egg: 'eggetarian',
  nonveg: 'nonveg', 'non-veg': 'nonveg', non_veg: 'nonveg', 'non veg': 'nonveg', 'non-vegetarian': 'nonveg', nonvegetarian: 'nonveg',
};
export function normalizeDiet(s: unknown): Diet | null {
  if (typeof s !== 'string') return null;
  return DIET_ALIASES[s.trim().toLowerCase()] ?? null;
}

const ALLERGEN_ALIASES: Record<string, string> = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  treenut: 'tree_nut', treenuts: 'tree_nut', tree_nuts: 'tree_nut', nuts: 'tree_nut', nut: 'tree_nut', almond: 'tree_nut', cashew: 'tree_nut',
  milk: 'dairy', lactose: 'dairy',
  wheat: 'gluten', eggs: 'egg', soya: 'soy', soybean: 'soy', soybeans: 'soy',
  shrimp: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', crab: 'shellfish', seafood_shellfish: 'shellfish',
};
export function normalizeAllergen(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const k = s.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!k) return null;
  return ALLERGEN_ALIASES[k] ?? k;
}
export function normalizeAllergens(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(normalizeAllergen).filter((x): x is string => !!x))];
}

/**
 * Defence in depth: dish allergen tags are the source of truth, but if a dish NAME visibly contains an
 * allergen word the tag list omits (data error), we still block it. Over-blocking is the safe failure.
 */
const NAME_KEYWORDS: Record<string, string[]> = {
  peanut: ['peanut', 'groundnut'],
  shellfish: ['prawn', 'shrimp', 'crab', 'lobster', 'shellfish'],
  egg: ['egg', 'omelette', 'omelet'],
  dairy: ['paneer', 'cheese', 'butter', 'ghee', 'cream', 'curd', 'yogurt', 'milk', 'rasmalai', 'custard', 'kheer', 'lassi'],
  gluten: ['wheat', 'paratha', 'naan', 'bhature', 'noodle', 'pasta'],
  soy: ['soy', 'tofu'],
  tree_nut: ['almond', 'cashew', 'pistachio', 'walnut', 'badam'],
};

export function dishViolations(profile: ProfileLike, dish: DishLike): Violation[] {
  const out: Violation[] = [];
  const tags = new Set(dish.allergens.map((a) => normalizeAllergen(a)));
  const lname = dish.name.toLowerCase();
  for (const a of profile.allergens) {
    if (tags.has(a)) {
      out.push({ code: 'ALLERGEN_BLOCKED', allergen: a, via: 'tag', message: `contains ${a.replace('_', ' ')} (on your allergen list)` });
      continue;
    }
    const kws = NAME_KEYWORDS[a] ?? [a.replace(/_/g, ' ')];
    if (kws.some((k) => new RegExp('\\b' + k, 'i').test(lname))) {
      out.push({ code: 'ALLERGEN_BLOCKED', allergen: a, via: 'name', message: `name suggests ${a.replace('_', ' ')} (on your allergen list), so it is blocked to be safe` });
    }
  }
  const dietOk =
    profile.diet === 'nonveg' ||
    (profile.diet === 'eggetarian' && dish.veg_type !== 'nonveg') ||
    (profile.diet === 'veg' && dish.veg_type === 'veg') ||
    (profile.diet === 'jain' && dish.veg_type === 'veg' && dish.jain_friendly);
  if (!dietOk) {
    const why = dish.veg_type === 'nonveg' ? 'is non-vegetarian' : dish.veg_type === 'egg' ? 'contains egg' : 'is not marked Jain-friendly';
    out.push({ code: 'DIET_BLOCKED', diet: profile.diet, message: `${why}, which does not fit your ${profile.diet} diet` });
  }
  return out;
}

export const isDishSafe = (p: ProfileLike, d: DishLike) => dishViolations(p, d).length === 0;

export type RiskFlag = 'HIGH_VALUE' | 'OVER_BUDGET';
export function riskFlags(total: number, opts: { budget?: number | null; highValueThreshold: number }): RiskFlag[] {
  const f: RiskFlag[] = [];
  if (total > opts.highValueThreshold) f.push('HIGH_VALUE');
  if (opts.budget != null && opts.budget > 0 && total > opts.budget) f.push('OVER_BUDGET');
  return f;
}
