import type {
  Advisor,
  Appointment,
  BookingConfig,
  BookingProvider,
  BookingToken,
  BookingTokenRevocation,
  CalendarConnection,
  Consent,
  ConnectionStatus,
  ConsultationRequest,
  LeasedConnection,
  LinkedAppointment,
  RequestStatus,
} from './domain/types.js';

/**
 * Contratos de persistencia. Son asíncronos para que una base real (Firestore o PostgreSQL,
 * aún sin decidir) no obligue a reescribir los servicios.
 *
 * Las operaciones marcadas "atómica" deben ser indivisibles: en una base real exigen una
 * transacción o una restricción de unicidad, porque dos peticiones pueden ejecutarse a la vez.
 */

export interface AdvisorRepository {
  get(id: string): Promise<Advisor | undefined>;

  /**
   * Atómica. Reemplaza por completo la configuración de reservas y devuelve el asesor
   * actualizado, o `undefined` si no existe. No modifica ningún otro campo del asesor.
   */
  updateBookingConfig(id: string, config: BookingConfig): Promise<Advisor | undefined>;
}

export type GrantOutcome = 'created' | 'existing';

/** `grantedAt` posterior a «ahora»: viola la invariante del consentimiento. No lleva datos ni ids. */
export class ConsentInvariantError extends Error {
  constructor() {
    super('Consentimiento con fecha de aceptación futura.');
    this.name = 'ConsentInvariantError';
  }
}

export interface ConsentRepository {
  get(id: string): Promise<Consent | undefined>;

  /** Consentimiento SHARE_WITH_ADVISOR vigente del usuario hacia ese asesor, si existe. */
  findActiveShare(userId: string, advisorId: string, now: Date): Promise<Consent | undefined>;

  /**
   * Atómica. Si ya hay uno vigente con la misma versión y el mismo alcance, lo devuelve
   * (`existing`). Si hay uno vigente distinto (otra versión u otro alcance), lo revoca como
   * SUPERSEDED y guarda el nuevo (`created`). Rechaza con `ConsentInvariantError` un
   * `grantedAt` posterior a `now`: nunca lo ajusta ni guarda nada.
   */
  grantShare(consent: Consent, now: Date): Promise<{ consent: Consent; outcome: GrantOutcome }>;

  /**
   * Atómica. Revoca un consentimiento del usuario indicado. Devuelve `undefined` si no existe
   * o pertenece a otro usuario. Si ya estaba revocado, lo devuelve sin cambios (idempotente).
   */
  revoke(id: string, userId: string, now: Date): Promise<Consent | undefined>;
}

export type CreateRequestResult =
  | { kind: 'created'; request: ConsultationRequest }
  | { kind: 'replayed'; request: ConsultationRequest }
  | { kind: 'active-duplicate' };

export interface ConsultationRequestRepository {
  get(id: string): Promise<ConsultationRequest | undefined>;
  listByAdvisor(advisorId: string): Promise<ConsultationRequest[]>;
  findByIdempotencyKey(userId: string, key: string): Promise<ConsultationRequest | undefined>;

  /**
   * Atómica. Repite la solicitud si la clave ya se usó (`replayed`), rechaza una segunda
   * solicitud activa del mismo usuario con el mismo asesor (`active-duplicate`) y, si no,
   * guarda la nueva (`created`).
   */
  create(request: ConsultationRequest, idempotencyKey: string): Promise<CreateRequestResult>;

  /**
   * Atómica (comparar y cambiar). Pasa la solicitud a `to` solo si su estado actual está en
   * `from`. Devuelve la solicitud actualizada o `undefined` si no existe o el estado no coincide.
   */
  transition(id: string, from: readonly RequestStatus[], to: RequestStatus): Promise<ConsultationRequest | undefined>;
}

export interface SyncPatch {
  status?: ConnectionStatus;
  syncToken?: string | null;
  needsFullSync?: boolean;
  lastSuccessAt?: Date;
  consecutiveFailures?: number;
}

/** Identifica un arrendamiento concreto: propietario y generación. */
export interface LeaseRef {
  readonly owner: string;
  readonly generation: number;
}

/**
 * Una cita viola una invariante de identidad o de asesor (referencias de otro asesor, solicitud o
 * token inexistentes, o cambio de enlace, solicitud o token en una actualización). Es un error de
 * programación, no una carrera: no lleva datos ni identificadores.
 */
export class AppointmentInvariantError extends Error {
  constructor() {
    super('La cita viola una invariante de identidad o de asesor.');
    this.name = 'AppointmentInvariantError';
  }
}

export interface CalendarConnectionRepository {
  get(advisorId: string): Promise<CalendarConnection | undefined>;

  /**
   * Atómica. Toma el arrendamiento si no existe, fue liberado o venció (`until <= now`), incrementa
   * la generación (monótona, nunca se reutiliza) y devuelve la conexión con `lease.generation`.
   * Devuelve `undefined` si no hay conexión o si otro ciclo tiene un arrendamiento vigente.
   */
  acquireLease(advisorId: string, owner: string, now: Date, until: Date): Promise<LeasedConnection | undefined>;

  /**
   * Atómica y con barrera (fencing): solo aplica el cambio si el arrendamiento sigue siendo el
   * indicado (mismo propietario y misma generación) y no fue liberado. NO comprueba la caducidad:
   * un ciclo cuyo arrendamiento venció pero nadie reemplazó puede confirmar, porque solo los titulares
   * escriben la fila y, si la generación no cambió, nadie más lo ha hecho. Devuelve `false` si otro
   * ciclo lo tomó o si fue liberado, y entonces no cambia nada.
   */
  commit(advisorId: string, lease: LeaseRef, patch: SyncPatch): Promise<boolean>;

  /** Libera el arrendamiento solo si coinciden propietario y generación. Idempotente; no toca la generación. */
  release(advisorId: string, lease: LeaseRef): Promise<void>;
}

export interface BookingTokenRepository {
  /**
   * Atómica. Revoca (`REISSUED`) los tokens vigentes de la misma solicitud y guarda el nuevo.
   * No toca ninguna cita ya vinculada.
   */
  issue(token: BookingToken, now: Date): Promise<void>;

  /** Busca por HMAC dentro de un asesor, cualquiera que sea su estado. El dominio decide. */
  findByHash(advisorId: string, hash: string): Promise<BookingToken | undefined>;

  /**
   * Tokens utilizables (`ACTIVE` y no caducados) agrupados por versión de clave; los heredados
   * sin `keyId` cuentan como `k1`. Solo cuentas: sirve para decidir si una clave puede retirarse.
   */
  countUsableByKeyId(now: Date): Promise<Record<string, number>>;

  /**
   * Migración previa a rotar claves en un entorno persistente: asigna `keyId` a los tokens que
   * no lo tienen. Idempotente; devuelve cuántos cambió.
   */
  backfillLegacyKeyId(keyId: string): Promise<number>;

  /** Idempotente: `ACTIVE` pasa a `LINKED`; en cualquier otro estado no cambia nada. */
  markLinked(id: string, now: Date): Promise<void>;

  /** Idempotente. Revoca los tokens `ACTIVE` o `LINKED` de ese usuario hacia ese asesor. */
  revokeByUserAndAdvisor(userId: string, advisorId: string, reason: BookingTokenRevocation): Promise<void>;
}

export type SaveAppointmentResult = 'saved' | 'conflict' | 'duplicate-active';

export interface AppointmentPage {
  /** Posición de la última cita ya entregada, o `null` para empezar. */
  after: { startAtMs: number; id: string } | null;
  limit: number;
}

export interface AppointmentRepository {
  getByProviderId(advisorId: string, provider: BookingProvider, providerBookingId: string): Promise<Appointment | undefined>;

  /** Cita `LINKED` y `BOOKED` de la solicitud, si existe. */
  findActiveLinkedByRequest(requestId: string): Promise<LinkedAppointment | undefined>;

  /**
   * Atómica. Reglas (iguales en toda implementación):
   * - `expectedVersion === null` inserta: `conflict` si ya existe la pareja (asesor, proveedor, id
   *   externo) O el `id`; nunca sobrescribe.
   * - Con número, actualiza la cita con ese `id` y esa pareja solo si su versión guardada coincide
   *   (`conflict` si no existe o la versión difiere). La versión nueva se guarda tal como llega: no se
   *   exige `expectedVersion + 1`.
   * - `conflict` precede a `duplicate-active`. `duplicate-active` rechaza dejar dos citas `LINKED` y
   *   `BOOKED` para la misma solicitud. Ambos son resultados de negocio y no cambian nada.
   * - Lanza `AppointmentInvariantError` (sin datos) si una cita `LINKED` nueva referencia una solicitud o
   *   un token inexistentes, de otro asesor o que no se corresponden; o si una actualización cambia el
   *   tipo de enlace, la solicitud o el token (identidad inmutable). Se evalúa antes que `conflict` en
   *   inserciones y después en actualizaciones (una versión obsoleta es `conflict`).
   */
  save(appointment: Appointment, expectedVersion: number | null): Promise<SaveAppointmentResult>;

  /** Más recientes primero; orden estable por (inicio, id) y siempre dentro de un asesor. */
  listByAdvisor(advisorId: string, page: AppointmentPage): Promise<Appointment[]>;

  /** Citas no canceladas que empiezan después de `from` (estricto), orden (inicio, id) ascendente, para conciliar tras un 410. */
  listUpcomingActive(advisorId: string, from: Date): Promise<Appointment[]>;
}

export interface Repositories {
  advisors: AdvisorRepository;
  consents: ConsentRepository;
  requests: ConsultationRequestRepository;
  connections: CalendarConnectionRepository;
  bookingTokens: BookingTokenRepository;
  appointments: AppointmentRepository;
}
