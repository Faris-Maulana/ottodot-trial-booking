-- Trial booking schema.
--
-- Design note: the capacity invariant ("at most `capacity` confirmed students in a
-- trial class") is enforced by the DATABASE, not by application code. Application
-- code takes a row lock to avoid losing races cheaply, but even if that logic is
-- wrong or bypassed, the two constraints at the bottom of this file make an
-- overbooked class physically unrepresentable.

BEGIN;

CREATE TABLE parents (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name  text        NOT NULL,
    email      text        NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Case-insensitive uniqueness without requiring the citext extension.
CREATE UNIQUE INDEX parents_email_lower_key ON parents (lower(email));

CREATE TABLE students (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_id   uuid        NOT NULL REFERENCES parents (id) ON DELETE CASCADE,
    full_name   text        NOT NULL,
    grade_level smallint    NOT NULL CHECK (grade_level BETWEEN 1 AND 12),
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX students_parent_id_idx ON students (parent_id);

CREATE TABLE trial_classes (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subject      text        NOT NULL CHECK (subject IN ('math', 'science')),
    title        text        NOT NULL,
    teacher_name text        NOT NULL,
    starts_at    timestamptz NOT NULL,
    ends_at      timestamptz NOT NULL,
    capacity     smallint    NOT NULL DEFAULT 4 CHECK (capacity > 0),
    price_cents  integer     NOT NULL CHECK (price_cents >= 0),
    currency     char(3)     NOT NULL DEFAULT 'SGD',
    created_at   timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT trial_classes_ends_after_start CHECK (ends_at > starts_at)
);

CREATE TYPE booking_status AS ENUM (
    'pending_payment',  -- parent started checkout; seat NOT yet reserved
    'confirmed',        -- paid and holding a numbered seat
    'payment_failed',   -- authorization or capture failed; no seat
    'cancelled',        -- cancelled by parent, or lost the last-seat race
    'expired'           -- checkout abandoned; hold swept by background job
);

CREATE TYPE payment_attempt_status AS ENUM (
    'pending',          -- row written BEFORE calling the PSP, so a crash mid-call
                        -- still leaves evidence that we may owe a reconciliation
    'authorized',       -- funds held, not yet taken
    'captured',         -- money actually taken
    'declined',         -- authorization refused
    'voided',           -- authorization released without charging
    'capture_failed'    -- authorized but capture failed; compensated
);

CREATE TABLE bookings (
    id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    student_id          uuid           NOT NULL REFERENCES students (id) ON DELETE CASCADE,
    trial_class_id      uuid           NOT NULL REFERENCES trial_classes (id) ON DELETE CASCADE,
    status              booking_status NOT NULL DEFAULT 'pending_payment',
    -- Seat is allocated at confirmation time, never at selection time.
    seat_number         smallint,
    hold_expires_at     timestamptz,
    cancellation_reason text,
    confirmed_at        timestamptz,
    created_at          timestamptz    NOT NULL DEFAULT now(),
    updated_at          timestamptz    NOT NULL DEFAULT now(),

    -- A booking holds a seat if and only if it is confirmed. This is what stops a
    -- failed payment from leaking onto the roster.
    CONSTRAINT bookings_seat_iff_confirmed CHECK (
        (status = 'confirmed' AND seat_number IS NOT NULL AND seat_number >= 1)
        OR
        (status <> 'confirmed' AND seat_number IS NULL)
    ),

    -- Only an in-flight checkout carries an expiry.
    CONSTRAINT bookings_hold_iff_pending CHECK (
        (status = 'pending_payment' AND hold_expires_at IS NOT NULL)
        OR
        (status <> 'pending_payment' AND hold_expires_at IS NULL)
    )
);

CREATE INDEX bookings_trial_class_id_idx ON bookings (trial_class_id);
CREATE INDEX bookings_student_id_idx ON bookings (student_id);

-- Sweeper lookup: find abandoned checkouts.
CREATE INDEX bookings_open_holds_idx
    ON bookings (hold_expires_at)
    WHERE status = 'pending_payment';

-- ---------------------------------------------------------------------------
-- INVARIANT 1: a child cannot hold two confirmed seats in the same class.
-- ---------------------------------------------------------------------------
-- Partial, so a parent may retry after a declined payment, and so historical
-- cancelled/expired rows never block a fresh attempt.
CREATE UNIQUE INDEX bookings_one_confirmed_per_student_class
    ON bookings (student_id, trial_class_id)
    WHERE status = 'confirmed';

-- ---------------------------------------------------------------------------
-- INVARIANT 2: a class can never exceed its capacity.
-- ---------------------------------------------------------------------------
-- Enforced structurally by a pair of constraints rather than by counting rows:
--
--   (a) two confirmed bookings can never share a seat number  -> unique index
--   (b) a seat number must fall within 1..capacity            -> trigger
--
-- Together these bound the number of confirmed bookings at `capacity` by
-- pigeonhole. No application code is trusted to get this right.
CREATE UNIQUE INDEX bookings_one_booking_per_seat
    ON bookings (trial_class_id, seat_number)
    WHERE status = 'confirmed';

CREATE OR REPLACE FUNCTION enforce_seat_within_capacity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    class_capacity smallint;
BEGIN
    IF NEW.status <> 'confirmed' THEN
        RETURN NEW;
    END IF;

    SELECT capacity INTO class_capacity
    FROM trial_classes
    WHERE id = NEW.trial_class_id;

    IF NEW.seat_number < 1 OR NEW.seat_number > class_capacity THEN
        RAISE EXCEPTION
            'seat_number % is outside 1..% for trial class %',
            NEW.seat_number, class_capacity, NEW.trial_class_id
            USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER bookings_seat_within_capacity
    BEFORE INSERT OR UPDATE OF status, seat_number, trial_class_id ON bookings
    FOR EACH ROW
    EXECUTE FUNCTION enforce_seat_within_capacity();

CREATE TABLE payment_attempts (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    booking_id      uuid                   NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
    -- Client-supplied key. A retried request reuses the stored outcome instead of
    -- charging the card a second time.
    idempotency_key text                   NOT NULL UNIQUE,
    amount_cents    integer                NOT NULL CHECK (amount_cents >= 0),
    currency        char(3)                NOT NULL,
    status          payment_attempt_status NOT NULL,
    provider_ref    text,
    failure_code    text,
    failure_message text,
    created_at      timestamptz            NOT NULL DEFAULT now(),
    updated_at      timestamptz            NOT NULL DEFAULT now()
);

CREATE INDEX payment_attempts_booking_id_idx ON payment_attempts (booking_id);

-- Append-only audit trail. Money and seats both move here, so "what happened to
-- this booking and in what order" needs to be answerable after the fact.
CREATE TABLE booking_events (
    id          bigserial PRIMARY KEY,
    booking_id  uuid        NOT NULL REFERENCES bookings (id) ON DELETE CASCADE,
    event_type  text        NOT NULL,
    from_status booking_status,
    to_status   booking_status,
    detail      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX booking_events_booking_id_idx ON booking_events (booking_id, id);

COMMIT;
