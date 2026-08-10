'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';

const CARDS = [
  { token: 'tok_visa_ok', label: 'Card that works', hint: 'Authorises and captures' },
  { token: 'tok_declined', label: 'Card that is declined', hint: 'Fails at authorization' },
  {
    token: 'tok_capture_fail',
    label: 'Card that fails at capture',
    hint: 'Authorises, then the capture fails and the seat is handed back',
  },
  {
    token: 'tok_slow',
    label: 'Slow card',
    hint: 'Adds latency — use two tabs to reproduce the last-seat race',
  },
] as const;

export function PaymentPanel({
  bookingId,
  priceCents,
  currency,
  seatsRemaining,
}: {
  bookingId: string;
  priceCents: number;
  currency: string;
  seatsRemaining: number;
}) {
  const router = useRouter();
  const [cardToken, setCardToken] = useState<string>(CARDS[0].token);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  /**
   * Generated once per mounted checkout rather than per click, so a double-click
   * or an impatient retry replays the same key instead of charging twice.
   */
  const idempotencyKey = useMemo(
    () => `web-${bookingId}-${Math.random().toString(36).slice(2, 10)}`,
    [bookingId],
  );

  async function pay() {
    setSubmitting(true);
    setError(null);

    try {
      const response = await fetch(`/api/bookings/${bookingId}/payment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cardToken, idempotencyKey }),
      });
      const payload = await response.json();

      if (!response.ok) {
        setError(payload.error?.message ?? 'The payment could not be completed.');
        router.refresh();
        return;
      }
      router.refresh();
    } catch {
      setError('Could not reach the server.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <h2>Payment</h2>
      <p className="muted" style={{ marginBottom: 12 }}>
        Mock gateway. Pick an outcome to exercise a path — {seatsRemaining} seat
        {seatsRemaining === 1 ? '' : 's'} left right now.
      </p>

      <div className="grid">
        {CARDS.map((card) => (
          <button
            key={card.token}
            type="button"
            className="option"
            aria-pressed={cardToken === card.token}
            onClick={() => setCardToken(card.token)}
          >
            <span>
              <strong>{card.label}</strong>
              <small>{card.hint}</small>
            </span>
            <code>{card.token}</code>
          </button>
        ))}
      </div>

      {error ? <div className="notice notice-danger">{error}</div> : null}

      <div className="row" style={{ marginTop: 20 }}>
        <button type="button" className="primary" disabled={submitting} onClick={pay}>
          {submitting ? 'Processing…' : `Pay ${(priceCents / 100).toFixed(2)} ${currency}`}
        </button>
        <span className="muted">
          Idempotency key <code>{idempotencyKey}</code>
        </span>
      </div>
    </>
  );
}
