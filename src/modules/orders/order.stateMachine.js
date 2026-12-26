import { AppError } from "../../utils/AppError.js";

export const PAYMENT_STATES = Object.freeze({
  CREATED: "created",
  PENDING: "pending",
  PAID: "paid",
  FAILED: "failed",
  REFUNDED: "refunded",
});

export const ALL_PAYMENT_STATES = Object.freeze(Object.values(PAYMENT_STATES));

/**
 * Explicit finite state machine for payment lifecycle.
 * Keys represent current state; values represent allowed next states.
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  [PAYMENT_STATES.CREATED]: [PAYMENT_STATES.PENDING, PAYMENT_STATES.FAILED],
  [PAYMENT_STATES.PENDING]: [PAYMENT_STATES.PAID, PAYMENT_STATES.FAILED],
  [PAYMENT_STATES.PAID]: [PAYMENT_STATES.REFUNDED],
  [PAYMENT_STATES.FAILED]: [],
  [PAYMENT_STATES.REFUNDED]: [],
});

export function isLegalTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!allowed) return false;
  return allowed.includes(toState);
}

export function assertLegalTransition(fromState, toState) {
  if (!isLegalTransition(fromState, toState)) {
    throw new AppError(
      `Illegal payment state transition from '${fromState}' to '${toState}'`,
      409,
      "INVALID_STATE_TRANSITION"
    );
  }
}

export function getAllowedFromStates(toState) {
  return Object.entries(ALLOWED_TRANSITIONS)
    .filter(([, targets]) => targets.includes(toState))
    .map(([from]) => from);
}
