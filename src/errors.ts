export type ErrorCode =
  | 'UNAUTHORIZED' | 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT'
  | 'ALLERGEN_BLOCKED' | 'DIET_BLOCKED' | 'RESTAURANT_CLOSED' | 'OUT_OF_DELIVERY_RANGE'
  | 'CART_EMPTY' | 'CART_RESTAURANT_CONFLICT' | 'OVER_BUDGET_LIMIT'
  | 'CONFIRMATION_REQUIRED' | 'CONFIRMATION_INVALID' | 'CONFIRMATION_EXPIRED' | 'CONFIRMATION_STALE'
  | 'ACKNOWLEDGEMENT_REQUIRED' | 'USER_CONFIRMATION_REQUIRED' | 'CANNOT_CANCEL' | 'RATE_LIMITED';

/** Domain error: safe to show to an end user / LLM. `hint` tells the caller what to do next. */
export class TwiggyError extends Error {
  constructor(public code: ErrorCode, message: string, public hint?: string, public details?: Record<string, unknown>) {
    super(message);
  }
  toJSON() { return { code: this.code, message: this.message, hint: this.hint, details: this.details }; }
  get httpStatus() {
    switch (this.code) {
      case 'UNAUTHORIZED': return 401;
      case 'NOT_FOUND': return 404;
      case 'RATE_LIMITED': return 429;
      case 'CONFLICT': case 'CART_RESTAURANT_CONFLICT': case 'CONFIRMATION_STALE': return 409;
      default: return 422;
    }
  }
}
