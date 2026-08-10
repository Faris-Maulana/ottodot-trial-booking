# AI Usage

## Tools

- **Claude Code (Claude Opus)** — the main tool. Used as a pair programmer in the repo: schema
  drafting, service implementation, test generation, and as a fast second opinion on concurrency
  design.
- **Postgres itself** as the referee. Every claim about locking or constraint behaviour was settled
  by running it against a real database, not by asking a model whether it was right.

I build AI systems for a living, so my prior is that these tools are excellent at volume and
structure, and unreliable exactly where this take-home is scored: concurrency, money, and failure
ordering. I used it accordingly.

## What I used it for

| Task | How much was AI |
| --- | --- |
| Schema DDL, constraint and trigger syntax | Mostly AI, heavily edited |
| The booking/payment service | Structure AI, ordering and failure semantics mine |
| Test suite | Mostly AI from cases I specified |
| Seed data | Mostly AI |
| API routes, UI | Mostly AI — this is boilerplate |
| Race-condition design | Mine. This was the decision I actually spent time on. |
| README | Mine, drafted with AI |

## Where it made me faster

The test suite. I decided what had to be proven — 10 payers on 1 seat, 12 on an empty class, a child
racing themselves across two tabs, a forced fifth booking through raw SQL for every seat number
1 through 5 — and got 36 tests with correct `Promise.allSettled` fan-out and helpers in a fraction of
the time it takes me to type them. Same for seed data: writing five interlocking edge cases with
stable UUIDs by hand is 30 tedious minutes.

The other genuine win was constraint syntax. The `bookings_seat_iff_confirmed` check — a booking has
a seat *iff* it is confirmed — is the constraint I care most about, and getting the two-sided `CHECK`
expressed correctly first time saved a fiddly iteration loop.

## Where I disagreed with it

**1. Where the capacity guarantee lives.**

The first design I was offered enforced capacity in the service layer: count confirmed bookings
inside a transaction, insert if under capacity. That is the classic lost update — under `READ
COMMITTED`, two transactions both read 3 and both write a 4th. Adding `BEGIN` doesn't fix it;
isolation is not mutual exclusion.

I pushed it two levels further. The row lock is now only the fast path. The actual guarantee is a
partial unique index on `(trial_class_id, seat_number)` plus a trigger bounding `seat_number` to
`1..capacity` — together, by pigeonhole, a fifth confirmed booking is unrepresentable.
`tests/constraints.test.ts` proves it by bypassing every line of application code. If someone rewrites
my service badly next quarter, the database still holds.

**2. Holding a lock across the payment call.**

An early version had the gateway call sitting inside the seat-allocation transaction. Clean-looking,
and wrong: it holds a row lock on the class for the entire duration of a third-party HTTP request. A
slow PSP turns a 50ms lock into a 30-second one, and every other parent booking that class queues
behind it. I restructured to authorise → allocate → capture, with the transaction sitting *between*
the two network calls and containing neither.

That reordering is also what produces the correct money behaviour: the loser of the last-seat race is
voided before capture, so they are never charged at all.

**3. A hold-at-selection model.**

Reserving the seat when the parent selects the class makes the race disappear. I rejected it — one
abandoned checkout would sit on 25% of a four-seat class, and the brief's own scenario requires User
B to be able to select the slot User A is paying for. I took advisory holds and mitigated the
downside instead: the UI says seats aren't reserved until payment, and losing costs nothing.

**4. A test that was wrong about my own code.**

I had a test asserting the losing parent's payment attempt ended as `voided`. It failed — there was
no payment attempt at all. Because that test lost *sequentially* rather than concurrently, the
fast-fail capacity check rejected the parent before the card was ever authorised, which is strictly
better. The code was right and the test's premise was wrong. I split it into two tests covering both
loss paths: sequential (never authorised) and concurrent (authorised, then voided).

Worth noting because the reflex when a test fails is to "fix" the code.

## Where my own tooling caught the AI

The invariant sweep I'd written (`every_confirmed_seat_is_paid`) failed on the very first full run —
against the **seed data**, not the logic. The generated seed had four confirmed students in the full
class with no `payment_attempts` rows behind them: four children on a roster that nobody had paid
for. Realistic-looking and quietly wrong, exactly the kind of thing that slips through a read-through.

This is the argument for machine-checkable invariants over careful review. I'd have merged that seed.

## What I'd change next time

**Write the invariants first.** I wrote them after the service, and they immediately found a problem.
Had they existed on day one, they'd have been the specification the implementation was written
against — closer to how I'd set up an eval suite before iterating on a prompt, which is the same
discipline applied to a different kind of non-determinism.

**Be more explicit that the database is a participant, not a persistence layer.** Untargeted, these
tools default to putting business rules in application code, because that's what most training data
looks like. Every constraint in this schema came from me pushing in that direction. Stating it once
at the start would have saved a round trip.

**Stop asking about concurrency and just run it.** I got confident, fluent, and subtly wrong answers
about lock behaviour more than once. Ten concurrent transactions against a real Postgres settle the
question in two seconds and don't hallucinate.

## How I verified the final implementation

Nothing here rests on a model's assurance that it works.

1. **36 tests against real Postgres in Docker.** No mocked database — the entire question is whether
   the database behaves under concurrency, so mocking it would test nothing.
2. **Genuine concurrency**, not simulated: a connection pool with real parallel transactions, fanned
   out with `Promise.allSettled`. The 10-way and 12-way stampedes would both fail under a naive
   count-then-insert.
3. **Adversarial constraint tests** that bypass the application and write raw SQL, including an
   attempt to force a fifth booking at every seat number from 1 to 5.
4. **Money assertions, not just row counts.** The mock gateway keeps a ledger, so tests assert that
   exactly 32.00 SGD was captured for one seat, and that the loser's authorisation ends `voided`
   rather than `captured`.
5. **Seven global invariants re-run after every single test.** A test cannot pass by corrupting
   something outside its own assertions.
6. **The scripted demo** (`npm run demo:race`) reproducing the brief's exact scenario deterministically.
7. **The API exercised over HTTP with curl** against the running server — every status code checked
   by hand (`409 already_confirmed`, `402 payment_declined`, `409 class_full`, `200` invariants).
8. **The UI walked end to end** in a browser: select child → select the last seat → pay → confirmed in
   seat 4 → roster reflects it → invariants still green.
9. **`tsc --noEmit` and a clean production build**, with the two build warnings that appeared actually
   fixed rather than silenced — the env loader was forcing Turbopack to trace the whole project into
   the server bundle, and the connection pool was being constructed at import time during the build.
