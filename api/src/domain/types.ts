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
  /** Lo fija el servidor con su reloj al crear la solicitud; nunca llega del cliente y no cambia. */
  createdAt: Date;
}

/** Estado observado en el proveedor de calendario (no es un estado de FinanCore). */
export type ProviderStatus = 'ACTIVE' | 'CANCELLED';

/** Motivos de una cita sin vincular. Pocos y uniformes: no deben servir de oráculo de tokens. */
export type UnmatchedReason = 'NO_CODE' | 'CODE_NOT_RECOGNIZED' | 'AMBIGUOUS' | 'DUPLICATE_ACTIVE';

/** Campos del proveedor y de versión comunes a toda cita observada. Nada personal. */
interface AppointmentBase {
  id: string;
  advisorId: string;
  provider: BookingProvider;
  providerBookingId: string;
  /** Marcas del proveedor para ordenar versiones; nunca se reciben de un cliente. */
  providerUpdated: Date | null;
  providerEtag: string | null;
  startAtUTC: Date;
  endAtUTC: Date;
  timezone: string;
  /** Sube en cada cambio efectivo. Base de la comparación y escritura optimista. */
  version: number;
}

/** Reserva verificada y asociada a una solicitud. Solo aquí existe `BOOKED`. */
export interface LinkedAppointment extends AppointmentBase {
  link: 'LINKED';
  requestId: string;
  /** Token que originó el vínculo; permite repetir de forma idempotente sus efectos tras una interrupción. */
  tokenId: string;
  bookingStatus: Extract<BookingStatus, 'BOOKED' | 'CANCELLED'>;
  confirmationStatus: ConfirmationStatus;
  welcomeStatus: WelcomeStatus;
}

/**
 * Reserva observada sin asociación verificable. Sin `requestId` y sin `bookingStatus`: no puede
 * representar `BOOKED`. Una transición futura a `LINKED` exigirá evidencia, autorización e
 * idempotencia (docs/ARCHITECTURE.md); la sincronización nunca la promueve.
 */
export interface UnmatchedAppointment extends AppointmentBase {
  link: 'UNMATCHED';
  reason: UnmatchedReason;
  providerStatus: ProviderStatus;
}

/** Reserva con código válido pero sin `created` confiable: queda pendiente, sin vincular. */
export interface PendingValidationAppointment extends AppointmentBase {
  link: 'PENDING_VALIDATION';
  reason: 'CREATED_MISSING';
  providerStatus: ProviderStatus;
}

export type Appointment = LinkedAppointment | UnmatchedAppointment | PendingValidationAppointment;

export const OPEN_REQUEST_STATUSES: readonly RequestStatus[] = ['REQUESTED', 'CONTACT_PENDING', 'CONTACT_CONFIRMED'];

export type BookingTokenStatus = 'ACTIVE' | 'LINKED' | 'REVOKED';
export type BookingTokenRevocation = 'REISSUED' | 'CONSENT_REVOKED';

/**
 * Referencia de correlación entre una reserva externa y una solicitud. Se guarda solo el HMAC.
 * No concede acceso a ningún dato. `EXPIRED` no se almacena: se calcula con `expiresAt`.
 */
export interface BookingToken {
  id: string;
  requestId: string;
  userId: string;
  advisorId: string;
  hash: string;
  /**
   * Versión de la clave HMAC con que se calculó `hash`. Ausente solo en tokens heredados
   * (anteriores al versionado): equivalen a `k1` y deben migrarse antes de rotar en un entorno
   * persistente (`backfillLegacyKeyId`).
   */
  keyId?: string;
  status: BookingTokenStatus;
  revokedReason: BookingTokenRevocation | null;
  issuedAt: Date;
  expiresAt: Date;
  linkedAt: Date | null;
}

export type ConnectionStatus = 'ACTIVE' | 'NEEDS_REAUTH' | 'DISABLED';

/**
 * Conexión de un asesor con su calendario. NO guarda credenciales (irán en una bóveda en la
 * Fase B). `calendarId` puede ser un correo: nunca se expone ni se registra.
 */
export interface CalendarConnection {
  advisorId: string;
  provider: BookingProvider;
  calendarId: string;
  status: ConnectionStatus;
  /** Momento de la autorización. Permite el seguimiento operativo de una primera sincronización que no llega. */
  connectedAt: Date;
  syncToken: string | null;
  needsFullSync: boolean;
  lastSuccessAt: Date | null;
  consecutiveFailures: number;
  /**
   * Arrendamiento de sincronización. `generation` sube en cada `acquireLease`, nunca baja ni se
   * reutiliza (barrera de fencing): un ciclo desplazado conserva su generación vieja y no puede confirmar.
   */
  lease: { owner: string; until: Date; generation: number } | null;
}

/** Conexión devuelta por `acquireLease`: el arrendamiento ya existe. */
export type LeasedConnection = CalendarConnection & { lease: NonNullable<CalendarConnection['lease']> };
export interface Reminder {
  id: string;
  appointmentId: string;
  appointmentVersion: number;
  kind: 'H24' | 'H3';
  scheduledAt: Date;
  status: ReminderStatus;
  providerMessageId: string | null;
}
