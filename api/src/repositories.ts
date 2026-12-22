import type { Advisor, BookingConfig, Consent, ConsultationRequest } from './domain/types.js';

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

export interface ConsentRepository {
  get(id: string): Promise<Consent | undefined>;

  /** Consentimiento SHARE_WITH_ADVISOR vigente del usuario hacia ese asesor, si existe. */
  findActiveShare(userId: string, advisorId: string, now: Date): Promise<Consent | undefined>;

  /**
   * Atómica. Si ya hay uno vigente con la misma versión y el mismo alcance, lo devuelve
   * (`existing`). Si hay uno vigente distinto (otra versión u otro alcance), lo revoca como
   * SUPERSEDED y guarda el nuevo (`created`).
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
}

export interface Repositories {
  advisors: AdvisorRepository;
  consents: ConsentRepository;
  requests: ConsultationRequestRepository;
}
