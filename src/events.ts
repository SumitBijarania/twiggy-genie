import { EventEmitter } from 'node:events';
/** In-process pub/sub used to push live cart and order updates to SSE clients. */
export const bus = new EventEmitter();
bus.setMaxListeners(0);
export type UserEvent =
  | { type: 'cart'; cart: unknown }
  | { type: 'order'; order: unknown };
export const emitUser = (userId: string, e: UserEvent) => bus.emit(`u:${userId}`, e);
export const onUser = (userId: string, fn: (e: UserEvent) => void) => {
  bus.on(`u:${userId}`, fn);
  return () => bus.off(`u:${userId}`, fn);
};
