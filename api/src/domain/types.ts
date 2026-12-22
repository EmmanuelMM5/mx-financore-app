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

/** Proveedores de reservas configurables en el MVP. Lista cerrada. */
export const BOOKING_PROVIDERS = ['GOOGLE_CALENDAR'] as const;
export type BookingProvider = (typeof BOOKING_PROVIDERS)[number];

/** Configuración de reservas del asesor. No contiene credenciales: solo un enlace público. */
export interface BookingConfig {
  provider: BookingProvider;
  pageUrl: string;
  /** Zona IANA en la que el asesor publica su disponibilidad. */
  timezone: string;
  /** Interruptor del propio asesor; independiente de `Advisor.status`. */
  enabled: boolean;
  updatedAt: Date;
  /** `userId` autenticado que hizo el último cambio efectivo. */
  updatedBy: string;
}

export interface Advisor {
  id: string;
  tenantId: string;
  /** Estado en la plataforma (lo habilita FinanCore). */
  status: 'ACTIVE' | 'INACTIVE';
  bookingConfig: BookingConfig | null;
  contactChannels: ('WHATSAPP' | 'EMAIL')[];
}

/** Datos que el usuario puede autorizar a compartir. Lista cerrada. */
export const CONSENT_SCOPES = ['assessment', 'prequalification', 'contact'] as const;
export type ConsentScope = (typeof CONSENT_SCOPES)[number];

/** Campos comunes a toda finalidad. Nada aquí depende de un asesor. */
export interface ConsentBase {
  id: string;
  userId: string;
  /** Versión del texto de consentimiento que el usuario aceptó. */
  version: string;
  grantedAt: Date;
  revokedAt: Date | null;
  revocationReason: 'USER_REQUEST' | 'SUPERSEDED' | null;
  /** Id del consentimiento que lo reemplazó (solo si revocationReason === 'SUPERSEDED'). */
  supersededBy: string | null;
}

export interface ShareWithAdvisorConsent extends ConsentBase {
  type: 'SHARE_WITH_ADVISOR';
  advisorId: string;
  scope: ConsentScope[];
}

/** Unión discriminada por `type`: una finalidad nueva se añade como otra variante. */
export type Consent = ShareWithAdvisorConsent;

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
