import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, makeUser, findDish } from './helpers.js';
import { addToCart, removeFromCart, viewCart } from '../src/services/cart.js';
import { previewOrder, placeOrder, trackOrder, cancelOrder } from '../src/services/orders.js';
import { searchRestaurants, getMenu } from '../src/services/catalog.js';
import { advanceClock, resetClock } from '../src/clock.js';
import { TwiggyError } from '../src/errors.js';

const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as TwiggyError).code; } return 'NO_ERROR'; };

test('seed loads 120 restaurants and 3000 dishes', () => {
  const ctx = makeDb();
  assert.equal(ctx.catalog.restaurants.size, 120);
  assert.equal(ctx.catalog.dishes.size, 3000);
});

test('allergen and diet are enforced in code on add_to_cart', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  const peanut = findDish(ctx, 'Bengaluru', (d) => d.allergens.includes('peanut') && d.veg_type === 'veg');
  assert.equal(code(() => addToCart(ctx, user.id, { dish_id: peanut.id })), 'ALLERGEN_BLOCKED');
  const chicken = findDish(ctx, 'Bengaluru', (d) => d.veg_type === 'nonveg');
  assert.equal(code(() => addToCart(ctx, user.id, { dish_id: chicken.id })), 'DIET_BLOCKED');
  const egg = findDish(ctx, 'Bengaluru', (d) => d.veg_type === 'egg');
  assert.equal(code(() => addToCart(ctx, user.id, { dish_id: egg.id })), 'DIET_BLOCKED');
  assert.equal(viewCart(ctx, user.id).is_empty, true);
});

test('jain diet needs jain_friendly; eggetarian accepts egg but not meat', () => {
  const ctx = makeDb();
  const jain = makeUser(ctx, { diet: 'jain', city: 'Mumbai' }).user;
  const nonJainVeg = findDish(ctx, 'Mumbai', (d) => d.veg_type === 'veg' && !d.jain_friendly);
  assert.equal(code(() => addToCart(ctx, jain.id, { dish_id: nonJainVeg.id })), 'DIET_BLOCKED');
  const egg = makeUser(ctx, { diet: 'eggetarian', city: 'Mumbai' }).user;
  const eggDish = findDish(ctx, 'Mumbai', (d) => d.veg_type === 'egg');
  assert.doesNotThrow(() => addToCart(ctx, egg.id, { dish_id: eggDish.id }));
  const meat = findDish(ctx, 'Mumbai', (d) => d.veg_type === 'nonveg');
  assert.equal(code(() => addToCart(ctx, egg.id, { dish_id: meat.id })), 'DIET_BLOCKED');
});

test('closed restaurants cannot take orders', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Bengaluru' });
  const closed = [...ctx.catalog.restaurants.values()].find((r) => r.city === 'Bengaluru' && !r.is_open)!;
  const dish = ctx.catalog.dishesByRestaurant.get(closed.id)![0];
  assert.equal(code(() => addToCart(ctx, user.id, { dish_id: dish.id })), 'RESTAURANT_CLOSED');
  assert.equal(searchRestaurants(ctx, user.id, { limit: 20 }).restaurants.some((r: any) => r.restaurant_id === closed.id), false);
});

test('place_order is impossible without a valid, unexpired, matching confirmation id', () => {
  resetClock();
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Bengaluru' });
  const other = makeUser(ctx, { city: 'Bengaluru' }).user;
  const dish = findDish(ctx, 'Bengaluru', (d) => d.price < 400);
  addToCart(ctx, user.id, { dish_id: dish.id, quantity: 2 });

  assert.equal(code(() => placeOrder(ctx, user.id, { confirmation_id: 'cnf_made_up', user_confirmed: true })), 'CONFIRMATION_INVALID');
  const pv = previewOrder(ctx, user.id);
  // another user cannot use my confirmation
  assert.equal(code(() => placeOrder(ctx, other.id, { confirmation_id: pv.confirmation_id, user_confirmed: true })), 'CONFIRMATION_INVALID');
  // missing explicit user yes
  assert.equal(code(() => placeOrder(ctx, user.id, { confirmation_id: pv.confirmation_id, user_confirmed: false })), 'USER_CONFIRMATION_REQUIRED');
  // cart edits invalidate it
  addToCart(ctx, user.id, { dish_id: dish.id, quantity: 1 });
  assert.equal(code(() => placeOrder(ctx, user.id, { confirmation_id: pv.confirmation_id, user_confirmed: true })), 'CONFIRMATION_STALE');
  // a fresh preview works, then expires
  const pv2 = previewOrder(ctx, user.id);
  advanceClock(11 * 60_000);
  assert.equal(code(() => placeOrder(ctx, user.id, { confirmation_id: pv2.confirmation_id, user_confirmed: true })), 'CONFIRMATION_EXPIRED');
  resetClock();
  const pv3 = previewOrder(ctx, user.id);
  const order = placeOrder(ctx, user.id, { confirmation_id: pv3.confirmation_id, user_confirmed: true });
  assert.equal(order.status, 'PLACED');
  assert.equal(viewCart(ctx, user.id).is_empty, true);
  // replay is idempotent, not a second order
  const again = placeOrder(ctx, user.id, { confirmation_id: pv3.confirmation_id, user_confirmed: true });
  assert.equal(again.order_id, order.order_id);
  assert.equal(again.idempotent_replay, true);
});

test('orders above 2000 need a second acknowledgement; so does exceeding profile budget', () => {
  resetClock();
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Delhi', diet: 'nonveg', budget: 500 });
  const dish = findDish(ctx, 'Delhi', (d) => d.price > 300);
  addToCart(ctx, user.id, { dish_id: dish.id, quantity: 10 });
  const pv = previewOrder(ctx, user.id);
  assert.ok(pv.cart.total > 2000);
  assert.deepEqual(pv.requires_acknowledgement.sort(), ['HIGH_VALUE', 'OVER_BUDGET']);
  assert.equal(code(() => placeOrder(ctx, user.id, { confirmation_id: pv.confirmation_id, user_confirmed: true })), 'ACKNOWLEDGEMENT_REQUIRED');
  assert.equal(code(() => placeOrder(ctx, user.id, { confirmation_id: pv.confirmation_id, user_confirmed: true, acknowledged_flags: ['HIGH_VALUE'] })), 'ACKNOWLEDGEMENT_REQUIRED');
  const o = placeOrder(ctx, user.id, { confirmation_id: pv.confirmation_id, user_confirmed: true, acknowledged_flags: ['HIGH_VALUE', 'OVER_BUDGET'] });
  assert.equal(o.status, 'PLACED');
});

test('add_to_cart max_total refuses and leaves the cart unchanged', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Pune' });
  const dish = findDish(ctx, 'Pune', (d) => d.price > 200);
  assert.equal(code(() => addToCart(ctx, user.id, { dish_id: dish.id, quantity: 1, max_total: 100 })), 'OVER_BUDGET_LIMIT');
  assert.equal(viewCart(ctx, user.id).is_empty, true);
});

test('one restaurant per cart unless replace_cart', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Mumbai' });
  const rs = [...ctx.catalog.restaurants.values()].filter((r) => r.city === 'Mumbai' && r.is_open).slice(0, 2);
  const [a, b] = rs.map((r) => ctx.catalog.dishesByRestaurant.get(r.id)![0]);
  addToCart(ctx, user.id, { dish_id: a.id });
  assert.equal(code(() => addToCart(ctx, user.id, { dish_id: b.id })), 'CART_RESTAURANT_CONFLICT');
  const c = addToCart(ctx, user.id, { dish_id: b.id, replace_cart: true });
  assert.equal(c.restaurant!.restaurant_id, b.restaurant_id);
  assert.equal(removeFromCart(ctx, user.id).is_empty, true);
});

test('per-user isolation: carts and orders are private', () => {
  resetClock();
  const ctx = makeDb();
  const a = makeUser(ctx, { city: 'Chennai' }).user, b = makeUser(ctx, { city: 'Chennai' }).user;
  const d = findDish(ctx, 'Chennai', () => true);
  addToCart(ctx, a.id, { dish_id: d.id });
  assert.equal(viewCart(ctx, b.id).is_empty, true);
  const o = placeOrder(ctx, a.id, { confirmation_id: previewOrder(ctx, a.id).confirmation_id, user_confirmed: true });
  assert.equal(code(() => trackOrder(ctx, b.id, o.order_id)), 'NOT_FOUND');
  assert.equal(code(() => cancelOrder(ctx, b.id, o.order_id)), 'NOT_FOUND');
});

test('lifecycle PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED; cancel only early', () => {
  resetClock();
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Hyderabad' });
  const d = findDish(ctx, 'Hyderabad', () => true);
  addToCart(ctx, user.id, { dish_id: d.id });
  const o = placeOrder(ctx, user.id, { confirmation_id: previewOrder(ctx, user.id).confirmation_id, user_confirmed: true });
  assert.equal(trackOrder(ctx, user.id).status, 'PLACED');
  advanceClock(700);     // 0.7 sim-min at SIM_SPEED=60 (1 sim-min per real second)
  assert.equal(trackOrder(ctx, user.id).status, 'ACCEPTED');
  advanceClock(500);
  assert.equal(trackOrder(ctx, user.id).status, 'PREPARING');
  assert.equal(code(() => cancelOrder(ctx, user.id, o.order_id)), 'CANNOT_CANCEL');
  advanceClock(d.prep_minutes * 1000);
  assert.equal(trackOrder(ctx, user.id).status, 'OUT_FOR_DELIVERY');
  advanceClock(o.eta_minutes * 1000);
  const done = trackOrder(ctx, user.id);
  assert.equal(done.status, 'DELIVERED');
  assert.deepEqual(done.timeline.map((t) => t.status), ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  resetClock();
  // early cancel works
  addToCart(ctx, user.id, { dish_id: d.id });
  const o2 = placeOrder(ctx, user.id, { confirmation_id: previewOrder(ctx, user.id).confirmation_id, user_confirmed: true });
  assert.equal(cancelOrder(ctx, user.id, o2.order_id).status, 'CANCELLED');
});

test('search filters: cuisine, price, spice, ETA = prep + distance-based travel', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] });
  const res = searchRestaurants(ctx, user.id, { min_spice: 3, max_price: 300, max_eta_minutes: 30, limit: 20 });
  assert.ok(res.restaurants.length > 0);
  for (const r of res.restaurants as any[]) for (const d of r.matching_dishes) {
    assert.ok(d.spice_level >= 3 && d.price <= 300 && d.eta_minutes <= 30);
    assert.equal(d.veg_type, 'veg');
    assert.ok(!d.allergens.includes('peanut'));
    assert.equal(d.eta_minutes, d.prep_minutes + r.travel_minutes);
  }
  const cn = searchRestaurants(ctx, user.id, { cuisine: 'chinese', limit: 20 });
  assert.ok(cn.restaurants.every((r: any) => r.cuisine === 'Chinese'));
});

test('prawn curry with shellfish allergy: search explains the exclusion instead of returning it', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Chennai', diet: 'nonveg', allergens: ['shellfish'] });
  const res = searchRestaurants(ctx, user.id, { query: 'prawn curry' });
  assert.equal(res.restaurants.length, 0);
  assert.ok(res.excluded_by_your_profile!.count > 0);
});

test('menu hides unsafe dishes but lists why', () => {
  const ctx = makeDb();
  const { user } = makeUser(ctx, { city: 'Bengaluru', diet: 'veg', allergens: ['dairy'] });
  const r = [...ctx.catalog.restaurants.values()].find((x) => x.city === 'Bengaluru' && x.is_open)!;
  const m = getMenu(ctx, user.id, r.id);
  assert.ok(m.dishes.every((d) => d.veg_type === 'veg' && !d.allergens.includes('dairy')));
  assert.equal(m.dishes.length + m.unavailable_for_your_profile.count, 25);
});
