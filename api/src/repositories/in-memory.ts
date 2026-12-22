import type { Advisor, BookingConfig, Consent, ConsultationRequest, RequestStatus } from '../domain/types.js';
import type {
  AdvisorRepository,
  ConsentRepository,
  ConsultationRequestRepository,
  CreateRequestResult,
  GrantOutcome,
  Repositories,
} from '../repositories.js';
import { ConsentInvariantError } from '../repositories.js';
import {
  InMemoryAppointmentRepository,
  InMemoryBookingTokenRepository,
  InMemoryCalendarConnectionRepository,
} from './in-memory-sync.js';

// Implementación para pruebas y desarrollo local. Cada método es síncrono por dentro, así que
// cada operación es atómica en un único proceso de Node. Una base real debe lograrlo con
// transacciones o restricciones de unicidad. Se guardan y devuelven copias para que ningún
// llamador modifique el estado interno por referencia.

const copy = <T>(value: T): T => structuredClone(value);

const sameScope = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((s) => b.includes(s));

const isActive = (c: Consent, now: Date): boolean =>
  c.grantedAt <= now && (c.revokedAt === null || c.revokedAt > now);

export class InMemoryAdvisorRepository implements AdvisorRepository {
  private readonly items = new Map<string, Advisor>();

  /** Solo para sembrar datos en pruebas; no forma parte del contrato. */
  seed(advisor: Advisor): void {
    this.items.set(advisor.id, copy(advisor));
  }

  async get(id: string): Promise<Advisor | undefined> {
    const found = this.items.get(id);
    return found && copy(found);
  }

  async updateBookingConfig(id: string, config: BookingConfig): Promise<Advisor | undefined> {
    const found = this.items.get(id);
    if (!found) return undefined;
    found.bookingConfig = copy(config);
    return copy(found);
  }
}

export class InMemoryConsentRepository implements ConsentRepository {
  private readonly items = new Map<string, Consent>();

  /** Solo para sembrar datos en pruebas; no forma parte del contrato. */
  seed(consent: Consent): void {
    this.items.set(consent.id, copy(consent));
  }

  async get(id: string): Promise<Consent | undefined> {
    const found = this.items.get(id);
    return found && copy(found);
  }

  async findActiveShare(userId: string, advisorId: string, now: Date): Promise<Consent | undefined> {
    const found = this.activeShare(userId, advisorId, now);
    return found && copy(found);
  }

  async grantShare(consent: Consent, now: Date): Promise<{ consent: Consent; outcome: GrantOutcome }> {
    // grantedAt es el momento real de aceptación (reloj del servidor): una fecha futura se rechaza, nunca se ajusta.
    if (consent.grantedAt.getTime() > now.getTime()) throw new ConsentInvariantError();
    const current = this.activeShare(consent.userId, consent.advisorId, now);
    if (current && current.version === consent.version && sameScope(current.scope, consent.scope)) {
      return { consent: copy(current), outcome: 'existing' };
    }
    if (current) {
      current.revokedAt = now;
      current.revocationReason = 'SUPERSEDED';
      current.supersededBy = consent.id;
    }
    this.items.set(consent.id, copy(consent));
    return { consent: copy(consent), outcome: 'created' };
  }

  async revoke(id: string, userId: string, now: Date): Promise<Consent | undefined> {
    const found = this.items.get(id);
    if (!found || found.userId !== userId) return undefined;
    if (found.revokedAt === null) {
      found.revokedAt = now;
      found.revocationReason = 'USER_REQUEST';
    }
    return copy(found);
  }

  private activeShare(userId: string, advisorId: string, now: Date): Consent | undefined {
    for (const c of this.items.values()) {
      if (c.userId === userId && c.advisorId === advisorId && isActive(c, now)) return c;
    }
    return undefined;
  }
}

export class InMemoryConsultationRequestRepository implements ConsultationRequestRepository {
  private readonly items = new Map<string, ConsultationRequest>();
  private readonly byKey = new Map<string, string>();

  async get(id: string): Promise<ConsultationRequest | undefined> {
    const found = this.items.get(id);
    return found && copy(found);
  }

  async listByAdvisor(advisorId: string): Promise<ConsultationRequest[]> {
    // Orden estable: createdAt DESC e id DESC (igual que PostgreSQL).
    return [...this.items.values()]
      .filter((r) => r.advisorId === advisorId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .map(copy);
  }

  /** Uso interno de las implementaciones en memoria (lectura SÍNCRONA, para no ceder el turno). */
  peek(id: string): ConsultationRequest | undefined {
    const found = this.items.get(id);
    return found && copy(found);
  }

  async findByIdempotencyKey(userId: string, key: string): Promise<ConsultationRequest | undefined> {
    const id = this.byKey.get(`${userId}:${key}`);
    const found = id ? this.items.get(id) : undefined;
    return found && copy(found);
  }

  async create(request: ConsultationRequest, idempotencyKey: string): Promise<CreateRequestResult> {
    const keyId = `${request.userId}:${idempotencyKey}`;
    const replayedId = this.byKey.get(keyId);
    const replayed = replayedId ? this.items.get(replayedId) : undefined;
    if (replayed) return { kind: 'replayed', request: copy(replayed) };

    for (const other of this.items.values()) {
      if (other.userId === request.userId && other.advisorId === request.advisorId && other.status !== 'CLOSED') {
        return { kind: 'active-duplicate' };
      }
    }
    this.items.set(request.id, copy(request));
    this.byKey.set(keyId, request.id);
    return { kind: 'created', request: copy(request) };
  }

  async transition(
    id: string,
    from: readonly RequestStatus[],
    to: RequestStatus,
  ): Promise<ConsultationRequest | undefined> {
    const found = this.items.get(id);
    if (!found || !from.includes(found.status)) return undefined;
    found.status = to;
    return copy(found);
  }
}

export interface InMemoryRepositories extends Repositories {
  advisors: InMemoryAdvisorRepository;
  consents: InMemoryConsentRepository;
  requests: InMemoryConsultationRequestRepository;
  connections: InMemoryCalendarConnectionRepository;
  bookingTokens: InMemoryBookingTokenRepository;
  appointments: InMemoryAppointmentRepository;
}

export function createInMemoryRepositories(): InMemoryRepositories {
  const requests = new InMemoryConsultationRequestRepository();
  const bookingTokens = new InMemoryBookingTokenRepository();
  return {
    advisors: new InMemoryAdvisorRepository(),
    consents: new InMemoryConsentRepository(),
    requests,
    connections: new InMemoryCalendarConnectionRepository(),
    bookingTokens,
    appointments: new InMemoryAppointmentRepository({ request: (id) => requests.peek(id), token: (id) => bookingTokens.peek(id) }),
  };
}
