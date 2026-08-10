/**
 * Mock payment gateway.
 *
 * It models a real PSP's two-step flow rather than a single "charge" call,
 * because that distinction is what lets us avoid taking money for a seat we
 * cannot deliver:
 *
 *   authorize -> funds are held on the card, nothing is taken yet
 *   capture   -> the money actually moves
 *   void      -> the hold is released, the parent is never charged
 *
 * Behaviour is keyed off the card token so tests and the demo are deterministic
 * instead of random.
 */

export const CARD_TOKENS = {
  /** Authorizes and captures cleanly. */
  SUCCESS: 'tok_visa_ok',
  /** Declined at authorization - the parent is never charged. */
  DECLINED: 'tok_declined',
  /** Authorizes, then fails at capture. Exercises the compensating path. */
  CAPTURE_FAILURE: 'tok_capture_fail',
  /** Authorizes slowly. Used to widen the last-seat race window in the demo. */
  SLOW: 'tok_slow',
} as const;

export type CardToken = (typeof CARD_TOKENS)[keyof typeof CARD_TOKENS];

export const ALL_CARD_TOKENS: CardToken[] = Object.values(CARD_TOKENS);

export interface AuthorizeInput {
  amountCents: number;
  currency: string;
  cardToken: string;
  /** Extra latency, in ms. Lets the demo script force a specific interleaving. */
  delayMs?: number;
}

export type AuthorizeResult =
  | { ok: true; authorizationId: string }
  | { ok: false; failureCode: string; failureMessage: string };

export type CaptureResult =
  | { ok: true; captureId: string }
  | { ok: false; failureCode: string; failureMessage: string };

interface LedgerEntry {
  authorizationId: string;
  cardToken: string;
  amountCents: number;
  currency: string;
  status: 'authorized' | 'captured' | 'voided' | 'capture_failed';
}

declare global {
  // eslint-disable-next-line no-var
  var __ottodotGatewayLedger: Map<string, LedgerEntry> | undefined;
}

/**
 * Stands in for the PSP's own records. Tests assert against this to prove that
 * a parent who lost the last-seat race was authorized and then voided, never
 * captured.
 */
const ledger: Map<string, LedgerEntry> = (globalThis.__ottodotGatewayLedger ??= new Map());

let authorizationCounter = 0;

function nextAuthorizationId(): string {
  authorizationCounter += 1;
  return `auth_${Date.now().toString(36)}_${authorizationCounter.toString(36)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function authorize(input: AuthorizeInput): Promise<AuthorizeResult> {
  const latency = input.delayMs ?? (input.cardToken === CARD_TOKENS.SLOW ? 250 : 5);
  await sleep(latency);

  if (input.amountCents <= 0) {
    return {
      ok: false,
      failureCode: 'invalid_amount',
      failureMessage: 'Authorization amount must be positive.',
    };
  }

  if (input.cardToken === CARD_TOKENS.DECLINED) {
    return {
      ok: false,
      failureCode: 'card_declined',
      failureMessage: 'The card was declined by the issuing bank.',
    };
  }

  if (!ALL_CARD_TOKENS.includes(input.cardToken as CardToken)) {
    return {
      ok: false,
      failureCode: 'invalid_card_token',
      failureMessage: `Unknown card token "${input.cardToken}".`,
    };
  }

  const authorizationId = nextAuthorizationId();
  ledger.set(authorizationId, {
    authorizationId,
    cardToken: input.cardToken,
    amountCents: input.amountCents,
    currency: input.currency,
    status: 'authorized',
  });

  return { ok: true, authorizationId };
}

export async function capture(authorizationId: string): Promise<CaptureResult> {
  await sleep(5);

  const entry = ledger.get(authorizationId);
  if (!entry) {
    return {
      ok: false,
      failureCode: 'unknown_authorization',
      failureMessage: `No authorization ${authorizationId}.`,
    };
  }

  if (entry.status === 'voided') {
    return {
      ok: false,
      failureCode: 'authorization_voided',
      failureMessage: 'This authorization was already released.',
    };
  }

  // Idempotent: capturing twice takes the money once.
  if (entry.status === 'captured') {
    return { ok: true, captureId: `cap_${authorizationId}` };
  }

  if (entry.cardToken === CARD_TOKENS.CAPTURE_FAILURE) {
    entry.status = 'capture_failed';
    return {
      ok: false,
      failureCode: 'capture_failed',
      failureMessage: 'The issuer rejected the capture.',
    };
  }

  entry.status = 'captured';
  return { ok: true, captureId: `cap_${authorizationId}` };
}

/** Releases a hold. Safe to call on an already-voided authorization. */
export async function voidAuthorization(authorizationId: string): Promise<void> {
  await sleep(5);

  const entry = ledger.get(authorizationId);
  if (!entry || entry.status === 'captured') return;

  entry.status = 'voided';
}

// --- test/demo helpers -----------------------------------------------------

export function getLedgerEntry(authorizationId: string): Readonly<LedgerEntry> | undefined {
  return ledger.get(authorizationId);
}

export function capturedTotalCents(): number {
  let total = 0;
  for (const entry of ledger.values()) {
    if (entry.status === 'captured') total += entry.amountCents;
  }
  return total;
}

export function resetLedger(): void {
  ledger.clear();
  authorizationCounter = 0;
}
