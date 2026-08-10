export type BookingStatus =
  | 'pending_payment'
  | 'confirmed'
  | 'payment_failed'
  | 'cancelled'
  | 'expired';

export type PaymentAttemptStatus =
  | 'authorized'
  | 'captured'
  | 'declined'
  | 'voided'
  | 'capture_failed';

export interface Parent {
  id: string;
  full_name: string;
  email: string;
}

export interface Student {
  id: string;
  parent_id: string;
  full_name: string;
  grade_level: number;
}

export interface TrialClass {
  id: string;
  subject: 'math' | 'science';
  title: string;
  teacher_name: string;
  starts_at: Date;
  ends_at: Date;
  capacity: number;
  price_cents: number;
  currency: string;
}

export interface TrialClassWithAvailability extends TrialClass {
  confirmed_count: number;
  seats_remaining: number;
  /** Checkouts in flight right now. Advisory only - these do NOT hold seats. */
  pending_count: number;
}

export interface Booking {
  id: string;
  student_id: string;
  trial_class_id: string;
  status: BookingStatus;
  seat_number: number | null;
  hold_expires_at: Date | null;
  cancellation_reason: string | null;
  confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface RosterEntry {
  seat_number: number;
  booking_id: string;
  student_id: string;
  student_name: string;
  grade_level: number;
  parent_name: string;
  parent_email: string;
  confirmed_at: Date;
}

export interface Roster {
  trial_class: TrialClass;
  capacity: number;
  confirmed_count: number;
  seats_remaining: number;
  entries: RosterEntry[];
}
