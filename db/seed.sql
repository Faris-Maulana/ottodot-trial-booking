-- Synthetic data covering every edge case the brief asks us to demonstrate.
--
-- IDs are fixed and readable so the README, the tests and the demo script can all
-- point at the same rows:
--   0000... parents   1000... students   2000... trial classes
--   3000... bookings  4000... payment attempts
--
-- Idempotent: safe to re-run.

BEGIN;

TRUNCATE booking_events, payment_attempts, bookings, trial_classes, students, parents
    RESTART IDENTITY CASCADE;

-- ---------------------------------------------------------------------------
-- Parents and their children
-- ---------------------------------------------------------------------------
INSERT INTO parents (id, full_name, email) VALUES
    ('00000000-0000-4000-8000-000000000001', 'Aisyah Rahman',  'aisyah@example.com'),
    ('00000000-0000-4000-8000-000000000002', 'Daniel Tan',     'daniel@example.com'),
    ('00000000-0000-4000-8000-000000000003', 'Priya Menon',    'priya@example.com'),
    ('00000000-0000-4000-8000-000000000004', 'Marcus Lee',     'marcus@example.com'),
    ('00000000-0000-4000-8000-000000000005', 'Hana Kobayashi', 'hana@example.com');

INSERT INTO students (id, parent_id, full_name, grade_level) VALUES
    ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', 'Nadia Rahman',   4),
    ('10000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', 'Iman Rahman',    2),
    ('10000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000002', 'Ethan Tan',      5),
    ('10000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000003', 'Arjun Menon',    4),
    ('10000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000004', 'Chloe Lee',      3),
    ('10000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000005', 'Yuki Kobayashi', 4);

-- ---------------------------------------------------------------------------
-- Trial classes (capacity 4 throughout)
-- ---------------------------------------------------------------------------
INSERT INTO trial_classes (id, subject, title, teacher_name, starts_at, ends_at, capacity, price_cents) VALUES
    -- A: wide open. The happy path.
    ('20000000-0000-4000-8000-000000000001', 'math',    'Intro to Fractions',
     'Ms. Farah',  now() + interval '2 days',  now() + interval '2 days 1 hour',  4, 2900),

    -- B: exactly 3 confirmed -> ONE seat left. This is the last-seat race target.
    ('20000000-0000-4000-8000-000000000002', 'science', 'Volcanoes & Earthquakes',
     'Mr. Ravi',   now() + interval '3 days',  now() + interval '3 days 1 hour',  4, 3200),

    -- C: full. Every booking attempt must be rejected.
    ('20000000-0000-4000-8000-000000000003', 'math',    'Speed Math Sprint',
     'Ms. Grace',  now() + interval '4 days',  now() + interval '4 days 1 hour',  4, 2900),

    -- D: mixed history - one confirmed, one declined payment, one abandoned hold.
    ('20000000-0000-4000-8000-000000000004', 'science', 'Simple Machines',
     'Mr. Ravi',   now() + interval '5 days',  now() + interval '5 days 1 hour',  4, 3200);

-- ---------------------------------------------------------------------------
-- CASE 1: class with exactly 3 confirmed students (class B, one seat left)
-- ---------------------------------------------------------------------------
INSERT INTO bookings (id, student_id, trial_class_id, status, seat_number, confirmed_at) VALUES
    ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000002', 'confirmed', 1, now() - interval '3 hours'),
    ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003',
     '20000000-0000-4000-8000-000000000002', 'confirmed', 2, now() - interval '2 hours'),
    ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000004',
     '20000000-0000-4000-8000-000000000002', 'confirmed', 3, now() - interval '1 hour');

-- ---------------------------------------------------------------------------
-- CASE 2: a full class (class C, all 4 seats taken)
-- ---------------------------------------------------------------------------
INSERT INTO bookings (id, student_id, trial_class_id, status, seat_number, confirmed_at) VALUES
    ('30000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000003', 'confirmed', 1, now() - interval '5 hours'),
    ('30000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000002',
     '20000000-0000-4000-8000-000000000003', 'confirmed', 2, now() - interval '5 hours'),
    ('30000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000003',
     '20000000-0000-4000-8000-000000000003', 'confirmed', 3, now() - interval '4 hours'),
    ('30000000-0000-4000-8000-000000000007', '10000000-0000-4000-8000-000000000005',
     '20000000-0000-4000-8000-000000000003', 'confirmed', 4, now() - interval '4 hours');

-- ---------------------------------------------------------------------------
-- CASE 3: duplicate booking attempt.
-- Chloe Lee is already confirmed in class D. Booking her again must be rejected
-- by the app, and is impossible at the DB level via the partial unique index.
-- ---------------------------------------------------------------------------
INSERT INTO bookings (id, student_id, trial_class_id, status, seat_number, confirmed_at) VALUES
    ('30000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000005',
     '20000000-0000-4000-8000-000000000004', 'confirmed', 1, now() - interval '6 hours');

-- ---------------------------------------------------------------------------
-- CASE 4: payment failure. Yuki's card was declined on class D.
-- The booking exists for auditing but holds NO seat and is NOT on the roster.
-- ---------------------------------------------------------------------------
INSERT INTO bookings (id, student_id, trial_class_id, status, cancellation_reason) VALUES
    ('30000000-0000-4000-8000-000000000009', '10000000-0000-4000-8000-000000000006',
     '20000000-0000-4000-8000-000000000004', 'payment_failed', 'card_declined');

-- ---------------------------------------------------------------------------
-- CASE 5: abandoned checkout. Hold already expired, waiting for the sweeper.
-- ---------------------------------------------------------------------------
INSERT INTO bookings (id, student_id, trial_class_id, status, hold_expires_at) VALUES
    ('30000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-000000000004',
     '20000000-0000-4000-8000-000000000004', 'pending_payment', now() - interval '20 minutes');

-- ---------------------------------------------------------------------------
-- Payment attempts backing the bookings above
-- ---------------------------------------------------------------------------
INSERT INTO payment_attempts
    (id, booking_id, idempotency_key, amount_cents, currency, status, provider_ref, failure_code, failure_message)
VALUES
    ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001',
     'seed-b-seat-1', 3200, 'SGD', 'captured', 'auth_seed_0001', NULL, NULL),
    ('40000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000002',
     'seed-b-seat-2', 3200, 'SGD', 'captured', 'auth_seed_0002', NULL, NULL),
    ('40000000-0000-4000-8000-000000000003', '30000000-0000-4000-8000-000000000003',
     'seed-b-seat-3', 3200, 'SGD', 'captured', 'auth_seed_0003', NULL, NULL),
    ('40000000-0000-4000-8000-000000000004', '30000000-0000-4000-8000-000000000008',
     'seed-d-seat-1', 3200, 'SGD', 'captured', 'auth_seed_0004', NULL, NULL),
    -- The declined one.
    ('40000000-0000-4000-8000-000000000005', '30000000-0000-4000-8000-000000000009',
     'seed-d-declined', 3200, 'SGD', 'declined', NULL, 'card_declined',
     'The card was declined by the issuing bank.'),
    -- The full class. Every seat must have money behind it, otherwise the
    -- every_confirmed_seat_is_paid invariant fails - which is exactly how this
    -- gap was caught the first time the seed was written.
    ('40000000-0000-4000-8000-000000000006', '30000000-0000-4000-8000-000000000004',
     'seed-c-seat-1', 2900, 'SGD', 'captured', 'auth_seed_0006', NULL, NULL),
    ('40000000-0000-4000-8000-000000000007', '30000000-0000-4000-8000-000000000005',
     'seed-c-seat-2', 2900, 'SGD', 'captured', 'auth_seed_0007', NULL, NULL),
    ('40000000-0000-4000-8000-000000000008', '30000000-0000-4000-8000-000000000006',
     'seed-c-seat-3', 2900, 'SGD', 'captured', 'auth_seed_0008', NULL, NULL),
    ('40000000-0000-4000-8000-000000000009', '30000000-0000-4000-8000-000000000007',
     'seed-c-seat-4', 2900, 'SGD', 'captured', 'auth_seed_0009', NULL, NULL);

INSERT INTO booking_events (booking_id, event_type, from_status, to_status, detail) VALUES
    ('30000000-0000-4000-8000-000000000009', 'payment_declined', 'pending_payment', 'payment_failed',
     '{"failure_code": "card_declined", "seed": true}'::jsonb);

COMMIT;
