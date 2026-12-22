// Entidades y estados mínimos de docs/ARCHITECTURE.md §4–§5. Los instantes se guardan como Date (UTC).

export type BookingStatus = 'BOOKED' | 'RESCHEDULED' | 'CANCELLED' | 'COMPLETED' | 'NO_SHOW';
export type WelcomeStatus = 'PENDING' | 'SENT' | 'FAILED';
export type ConfirmationStatus = 'PENDING' | 'CONFIRMED';
export type ReminderStatus = 'SCHEDULED' | 'SENT' | 'FAILED' | 'CANCELLED';
export type RequestStatus =
  | 'REQUESTED'
  | 'CONTACT_PENDING'
  | 'CONTACT_CONFIRMED'
  | 'APPOINTMENT_SCHEDULED'
  | 'ASSESSMENT_IN_PROGRESS'
  | 'CLOSED';

export interface Advisor {
  id: string;
  tenantId: string;
  status: 'ACTIVE' | 'INACTIVE';
  bookingProvider: string | null;
  bookingPageUrl: string | null;
  contactChannels: ('WHATSAPP' | 'EMAIL')[];
}

export interface Consent {
  id: string;
  userId: string;
  advisorId: string;
  purpose: 'SHARE_WITH_ADVISOR' | 'MARKETING';
  scope: string[];
  version: string;
  grantedAt: Date;
  revokedAt: Date | null;
}

export interface ConsultationRequest {
  id: string;
  opaqueFolio: string;
  userId: string;
  advisorId: string;
  source: string;
  status: RequestStatus;
  consentId: string;
}

export interface Appointment {
  id: string;
  requestId: string;
  advisorId: string;
  provider: string;
  providerBookingId: string;
  startAtUTC: Date;
  endAtUTC: Date;
  timezone: string;
  bookingStatus: BookingStatus;
  confirmationStatus: ConfirmationStatus;
  welcomeStatus: WelcomeStatus;
  version: number;
}

export interface Reminder {
  id: string;
  appointmentId: string;
  appointmentVersion: number;
  kind: 'H24' | 'H3';
  scheduledAt: Date;
  status: ReminderStatus;
  providerMessageId: string | null;
}
