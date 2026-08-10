# Ottodot — Trial Booking

A working slice of trial-class booking: a parent picks a child and a class, pays through a mock
gateway, and ends up on a roster — or doesn't, without being charged.

Trial classes seat **4**. The interesting part of this problem isn't the CRUD, it's making that `4`
hold when two parents pay for the last seat at the same moment, and making sure nobody pays for a
seat they didn't get.

---

## Running it

**Requirements:** Node 20.11+, Docker (or any Postgres 14+).

```bash
npm install
npm run setup      # starts Postgres in Docker, applies the schema, loads seed data
npm run dev        # http://localhost:3000
```

`npm run setup` is `db:up` + `db:migrate` + `db:seed`. If port `55434` is taken, or you'd rather use
your own Postgres (Supabase, Neon, local install), skip `db:up` and point at it instead:

```bash
echo 'DATABASE_URL=postgres://user:pass@host:5432/dbname' > .env.local
npm run db:reset
```

### Verify it

```bash
npm test            # 36 tests, incl. the concurrency and DB-constraint suites
npm run demo:race   # scripted reproduction of the last-seat race + a 10-way stampede
```

`npm run demo:race` is the fastest way to see the point of this submission. It runs the exact
scenario from the brief, prints who won, prints the loser's audit trail, and proves the loser's card
was authorised and then released rather than charged.

Other useful commands:

| Command | What it does |
| --- | --- |
| `npm run db:reset` | Rebuild schema from scratch and reload seed data |
| `npm run check:invariants` | Assert every global consistency property; exits non-zero on violation |
| `npm run db:down` | Stop Postgres and delete its volume |
| `npm run lint` | `tsc --noEmit` |

### Where to look

| Path | Why it matters |
| --- | --- |
| [`db/migrations/001_init.sql`](db/migrations/001_init.sql) | The schema, and the constraints that make overbooking impossible |
| [`src/server/bookings.ts`](src/server/bookings.ts) | Booking creation, the payment flow, and `allocateSeat` — the critical section |
| [`src/server/invariants.ts`](src/server/invariants.ts) | The seven properties that must always hold |
| [`tests/concurrency.test.ts`](tests/concurrency.test.ts) | The races |
| [`tests/constraints.test.ts`](tests/constraints.test.ts) | The database defending itself with the app bypassed |

---

## What I built

A parent flow (`/`), a booking status + payment screen (`/bookings/:id`), and an admin roster view
(`/admin`), all sitting on a JSON API that the UI consumes like any other client would.

Scope was capped at **trial booking only**. No regular enrolment, no auth, no real PSP, no emails.

The frontend is deliberately plain — no CSS framework, no component library, ~200 lines of CSS. The
brief said backend judgment over frontend polish, and I took that literally.

---

## The last-seat race

### The scenario

> A takes the last seat to payment. B takes the same seat. B pays first and confirms. A then pays.

### The approach

**A seat is allocated at payment time, never at selection time.** Selecting a class creates a
`pending_payment` booking that reserves nothing. The seat is claimed inside a short transaction, and
only if that claim succeeds does the money actually move.

The payment path is three ordered steps:

```
1. authorize   →  funds held on the card, nothing taken          (external call, no locks held)
2. allocate    →  lock the class row, find a free seat, claim it (transaction, no external calls)
3. capture     →  money actually moves                           (external call, no locks held)
```

A loses at step 2, so A never reaches step 3. A's authorisation is voided. **A is never charged.**

The critical section is in [`allocateSeat`](src/server/bookings.ts):

```sql
SELECT capacity FROM trial_classes WHERE id = $1 FOR UPDATE;   -- serialise this class

SELECT s.n FROM generate_series(1, $capacity) AS s(n)          -- lowest free seat
 WHERE NOT EXISTS (SELECT 1 FROM bookings b
                    WHERE b.trial_class_id = $1
                      AND b.status = 'confirmed'
                      AND b.seat_number = s.n)
 ORDER BY s.n LIMIT 1;

UPDATE bookings SET status = 'confirmed', seat_number = $seat
 WHERE id = $bookingId AND status = 'pending_payment';         -- compare-and-swap
```

`SELECT ... FOR UPDATE` on the class row is a **mutex keyed by class**. I'm not updating that row —
I'm using it to serialise confirmations for one class while leaving other classes fully parallel.

Without it, this is the textbook lost update: under Postgres's default `READ COMMITTED`, two
transactions can both read "3 confirmed" and both insert a fourth. Wrapping the code in `BEGIN` does
not fix that — isolation is not mutual exclusion.

### Why this and not the alternatives

| Option | Why not |
| --- | --- |
| `SERIALIZABLE` isolation + retry | Correct, but pushes a retry loop into every caller and makes failures probabilistic. Harder to reason about and harder to demo. |
| Denormalised `confirmed_count` + `CHECK` | One atomic `UPDATE ... WHERE count < capacity` is elegant, but the counter can drift from the bookings table, and a wrong seat count on a 4-seat class is worse than an extra index scan. |
| Pre-materialised seat rows, `UPDATE ... WHERE booking_id IS NULL` | Genuinely good — finer-grained contention than a class-level lock. Rejected only because it adds a table and a seeding step for a problem that has four seats. I'd reach for this at 200 seats. |
| Advisory locks (`pg_advisory_xact_lock`) | Same serialisation without touching a row, but the lock lives outside the data model — easy to forget, invisible in a schema review. |

At four seats per class, the class-level lock costs nothing and is the easiest thing for the next
engineer to read correctly.

### Defence in depth: the app lock is the fast path, the database is the guarantee

The lock stops races cheaply. It is **not** what makes overbooking impossible. Two constraints do
that, and they hold even if the service layer is rewritten badly or someone runs an `UPDATE` by hand
during an incident:

```sql
-- (a) two confirmed bookings can never share a seat
CREATE UNIQUE INDEX bookings_one_booking_per_seat
    ON bookings (trial_class_id, seat_number) WHERE status = 'confirmed';

-- (b) a seat number must fall inside 1..capacity   (trigger, since it spans two tables)
CREATE TRIGGER bookings_seat_within_capacity BEFORE INSERT OR UPDATE ...
```

Together, by pigeonhole, at most `capacity` bookings can be confirmed. There is no value of
`seat_number` that gets a fifth child into a four-seat class — `tests/constraints.test.ts` proves it
by trying all five.

### Tradeoffs I accepted

**Holds are advisory. Seat counts in the UI are a snapshot, not a reservation.**

The alternative is a hard hold: reserve the seat at selection, release it on a timer. That prevents
the race entirely — but it also means one parent who opens checkout and wanders off sits on 25% of a
four-seat class for the whole timeout. It also contradicts the brief's own scenario, which requires B
to be able to select a slot A is paying for.

So I optimised for *never overselling and never wrongly charging*, and accepted that a parent can
reach the payment screen and be turned away. The mitigations are that the UI says so up front, and
that losing costs the parent nothing.

**Authorise-then-capture instead of a single charge.** More moving parts, and it needs a PSP that
supports it (Stripe, Adyen, Braintree all do). In exchange, the losing parent's card is never
actually charged — no refund to process, no "why is there a pending charge" support ticket.

**A window exists between claiming the seat and capturing.** If capture fails after the seat is
committed, a compensating transaction releases the seat and marks the booking `payment_failed`
(`tok_capture_fail` exercises this). This is a saga, not a distributed transaction, because there
isn't one — a database and a payment provider cannot commit atomically. You pick which side is
authoritative and reconcile. I made the database authoritative and made the gap observable.

---

## Backend design

### Data model

```
parents ──< students ──< bookings >── trial_classes
                            │
                            ├──< payment_attempts
                            └──< booking_events
```

| Table | Notes |
| --- | --- |
| `parents` | Stands in for an account. Case-insensitive unique email. |
| `students` | The child being booked. |
| `trial_classes` | `capacity` defaults to 4 but is per-row, so nothing hardcodes the number. |
| `bookings` | The join, plus `status`, `seat_number`, `hold_expires_at`. |
| `payment_attempts` | One row per payment try, with a unique `idempotency_key`. |
| `booking_events` | Append-only audit trail. |

`booking_events` is the one addition beyond the suggested model. Seats and money both move through
this system; "what happened to this booking, in what order" needs to be answerable after the fact,
and reconstructing that from mutable status columns is guesswork.

Constraints doing real work:

| Constraint | Guarantees |
| --- | --- |
| `bookings_seat_iff_confirmed` | A booking holds a seat **iff** it's confirmed. This is what makes "a failed payment never reaches the roster" a schema property rather than a hope about the code. |
| `bookings_one_confirmed_per_student_class` | No duplicate confirmed bookings. Partial, so history and retries don't collide. |
| `bookings_one_booking_per_seat` | No two confirmed bookings share a seat. |
| `bookings_seat_within_capacity` (trigger) | Seat numbers stay inside `1..capacity`. |
| `bookings_hold_iff_pending` | Only an in-flight checkout carries an expiry. |
| `payment_attempts.idempotency_key` unique | A retried request can't double-charge. |

### Booking statuses

| Status | Meaning | Holds a seat? |
| --- | --- | --- |
| `pending_payment` | Checkout open, hold expiring | No |
| `confirmed` | Paid and seated | **Yes** |
| `payment_failed` | Authorisation declined, or capture failed after allocation | No |
| `cancelled` | Lost the last-seat race, or duplicate detected at payment | No |
| `expired` | Checkout abandoned; swept by the background job | No |

Terminal states are terminal. A parent whose card was declined starts a fresh booking rather than
resurrecting the old one — it keeps the audit trail honest about how many attempts really happened.

### API

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/trial-classes` | Live availability |
| `GET` | `/api/trial-classes/:id/roster` | Confirmed students only |
| `GET` | `/api/parents` | Parents + children (stands in for a session) |
| `POST` | `/api/bookings` | Open a checkout. `201` new, `200` reused |
| `GET` | `/api/bookings/:id` | Status for the parent |
| `POST` | `/api/bookings/:id/payment` | Authorise → allocate → capture |
| `POST` | `/api/admin/expire-holds` | The sweeper, exposed for the demo |
| `GET` | `/api/admin/invariants` | All consistency checks; `500` if any fail |

Failure codes from the payment endpoint:

| Status | Code | Charged? |
| --- | --- | --- |
| `402` | `payment_declined` | No |
| `402` | `payment_capture_failed` | No — voided, seat released |
| `409` | `class_full` | **No** — authorisation voided |
| `409` | `already_confirmed` | **No** — authorisation voided |
| `409` | `booking_not_payable` | No |

Try it:

```bash
BOOKING=$(curl -s -X POST localhost:3000/api/bookings -H 'content-type: application/json' \
  -d '{"studentId":"10000000-0000-4000-8000-000000000006",
       "trialClassId":"20000000-0000-4000-8000-000000000002"}' | jq -r .booking.id)

curl -s -X POST localhost:3000/api/bookings/$BOOKING/payment -H 'content-type: application/json' \
  -d '{"cardToken":"tok_visa_ok","idempotencyKey":"demo-1"}' | jq

curl -s localhost:3000/api/admin/invariants | jq
```

Mock cards: `tok_visa_ok`, `tok_declined`, `tok_capture_fail`, `tok_slow`.

### How duplicates are prevented

Three layers, deliberately redundant:

1. **UI** — a child already booked doesn't get an actionable button.
2. **Backend** — `createBooking` rejects with `already_confirmed`; `allocateSeat` re-checks *inside*
   the transaction, because the state can change between the two.
3. **Database** — `bookings_one_confirmed_per_student_class`. Even a direct `INSERT` fails.

Only layer 3 is a guarantee. Layers 1 and 2 exist to produce a good error message instead of a
constraint violation.

Re-posting `POST /api/bookings` for the same child and class returns the existing checkout instead of
creating a second one, so a refreshed tab doesn't litter the table.

### How payment failure is handled

Authorisation is attempted **before** any seat is touched, so a declined card can't affect a roster —
the booking moves to `payment_failed` with `seat_number` still `NULL`, and the
`bookings_seat_iff_confirmed` constraint means it could not have been otherwise.

If authorisation succeeds but **capture** fails, the seat has already been committed. A compensating
transaction releases it, sets `payment_failed`, and voids the authorisation. The seat returns to the
pool; the parent is not charged; `booking_events` records the whole sequence.

### Where each check lives

| Layer | Responsibility | Why there |
| --- | --- | --- |
| **UI** | Disable full classes, show seat counts, state that seats aren't reserved until payment | Fast feedback. Advisory only — never trusted. |
| **Backend** | Order the authorise/allocate/capture sequence, own the state machine, compensate on failure, generate good errors | Where the transaction boundary and the money live. |
| **Database** | Capacity, uniqueness, seat/status coupling, idempotency | The only layer that holds under concurrency, bad deploys, and manual `UPDATE`s. |
| **Background job** | Expire abandoned holds; run the invariant sweep and alert | Time-based transitions can't be driven by a request that never comes. |

---

## Verification

36 tests across three files, run against real Postgres — not mocks, because the whole question is
whether the *database* behaves.

**`tests/concurrency.test.ts`**

- The brief's exact scenario: A slow, B fast → one confirmed, loser voided not charged
- 10 parents paying for 1 seat at the same instant → exactly 1 confirmed, exactly 1 card charged
- 12 parents on an empty class → exactly 4 confirmed, seats `[1,2,3,4]`
- One child racing themselves from two tabs → one confirmed
- Two different classes in parallel → both succeed (the lock isn't global)

**`tests/constraints.test.ts`** — bypasses the application entirely and writes raw SQL: forced fifth
bookings, duplicate seat numbers, confirmed-without-a-seat, failed-payment-holding-a-seat, reused
idempotency keys. All rejected by Postgres.

**`tests/bookings.test.ts`** — happy path, duplicate prevention, declines, capture failure,
idempotent replay, double-clicked pay button, hold expiry, roster filtering, and a checkout whose
class starts while the parent is still on the payment screen.

Every test ends with `expectInvariantsHold()`, which runs all seven global checks. A test can't pass
by breaking something elsewhere.

Seed data covers each case the brief asked for: an open class, a class with exactly 3 confirmed, a
full class, a duplicate-booking setup, a declined payment, and an abandoned hold.

---

## Assumptions

- **No auth.** `GET /api/parents` stands in for a session. Every endpoint would need an ownership
  check before this ships; the admin routes especially.
- **Payment is mocked** but modelled on a real two-step PSP. Card outcomes are keyed off the token so
  tests are deterministic.
- **Money is SGD, integer cents.** No floats anywhere near a currency amount.
- **One trial per child per class.** A child in *different* trial classes is fine.
- **Capacity is per class**, defaulting to 4 — nothing hardcodes the number.
- **A 10-minute hold** on an open checkout (`BOOKING_HOLD_MINUTES`).
- **Single Postgres, no read replicas.** Availability counts are read from the primary; a lagging
  replica would show stale seat counts.

## What I deliberately cut

- Regular enrolment — explicitly out of scope
- Authentication, authorisation, rate limiting
- A real payment provider, webhooks, and the reconciliation job that consumes them
- Waitlists, cancellations, refunds, rescheduling
- Email/SMS confirmations
- Timezone handling beyond `timestamptz` (real scheduling needs per-parent display zones)
- Frontend polish: no loading skeletons, no optimistic UI, no client-side validation library

## What I'd monitor after release

**Correctness**
- The invariant sweep on a schedule — page immediately on any violation. That's data corruption.
- `payment_attempts` stuck in `pending` or `authorized` for > 5 min: an orphaned authorisation, i.e.
  a hold on a real card with nothing to show for it.
- Captured payments whose booking isn't `confirmed`, and confirmed bookings with no captured payment.
  Both are already invariants; in production they'd be alerts.

**Money**
- Void rate. A rising rate means parents are routinely reaching payment for seats that are gone —
  either traffic outgrew advisory holds, or the UI is showing stale counts.
- Capture-failure rate, split by failure code.

**Behaviour**
- Lock wait time on `trial_classes` — the leading indicator that class-level serialisation stopped
  being free.
- Checkout abandonment (`expired` / created), and time from booking creation to confirmation.
- Deadlocks and serialisation failures — should be zero given consistent lock ordering.

## What I'd do next

1. **Auth and ownership checks.** The most important missing thing by a wide margin.
2. **Webhook-driven payment state.** Right now capture success is decided by a synchronous response.
   Real PSPs are eventually consistent; the webhook should be the source of truth, with the sync
   response as a hint.
3. **A reconciliation job** that walks `payment_attempts` older than N minutes, asks the PSP what
   really happened, and repairs the local record. This is the piece that makes the saga safe rather
   than merely observable.
4. **Move the hold sweeper to a real scheduler** with a distributed lock, instead of an HTTP endpoint.
5. **Seat-row allocation** if class sizes ever grow past a handful, to cut lock contention.
6. **Idempotency keys from the client on booking creation too**, not just payment.
7. **Load-test the lock** — a few hundred concurrent confirmations on one class to find where
   class-level serialisation starts to hurt.

## Time spent

Roughly 4 hours: ~45 min on the data model and constraints, ~90 min on the booking/payment service
and the race handling, ~60 min on tests and the demo script, ~45 min on the UI and this README.

The schema took the largest share relative to its size, and that was the right call — most of the
guarantees here are constraints, not code.
