import type {
  Appointment,
  BookingProvider,
  BookingToken,
  BookingTokenRevocation,
  CalendarConnection,
  LinkedAppointment,
} from '../domain/types.js';
import type {
  AppointmentPage,
  AppointmentRepository,
  BookingTokenRepository,
  CalendarConnectionRepository,
  SaveAppointmentResult,
  SyncPatch,
} from '../repositories.js';

// Implementaciones en memoria de FA-03 (pruebas y desarrollo). Cada método se ejecuta sin cederle
// el turno a otro, así que es atómico en un único proceso de Node; una base real lo logra con
// transacciones o restricciones de unicidad. Se guardan y devuelven copias.

const copy = <T>(value: T): T => structuredClone(value);

export class InMemoryCalendarConnectionRepository implements CalendarConnectionRepository {
  private readonly items = new Map<string, CalendarConnection>();

  /** Solo para sembrar datos en pruebas; no forma parte del contrato. */
  seed(connection: CalendarConnection): void {
    this.items.set(connection.advisorId, copy(connection));
  }

  /** Solo para pruebas: lectura directa de lo almacenado. */
  snapshot(advisorId: string): CalendarConnection {
    const found = this.items.get(advisorId);
    if (!found) throw new Error('conexión no sembrada');
    return copy(found);
  }

  /** Solo para pruebas. */
  remove(advisorId: string): void {
    this.items.delete(advisorId);
  }

  async get(advisorId: string): Promise<CalendarConnection | undefined> {
    const found = this.items.get(advisorId);
    return found && copy(found);
  }

  async acquireLease(advisorId: string, owner: string, now: Date, until: Date): Promise<CalendarConnection | undefined> {
    const found = this.items.get(advisorId);
    if (!found) return undefined;
    if (found.lease && found.lease.until > now) return undefined;
    found.lease = { owner, until };
    return copy(found);
  }

  async commit(advisorId: string, owner: string, patch: SyncPatch): Promise<boolean> {
    const found = this.items.get(advisorId);
    if (!found || found.lease?.owner !== owner) return false;
    if (patch.status !== undefined) found.status = patch.status;
    if (patch.syncToken !== undefined) found.syncToken = patch.syncToken;
    if (patch.needsFullSync !== undefined) found.needsFullSync = patch.needsFullSync;
    if (patch.lastSuccessAt !== undefined) found.lastSuccessAt = patch.lastSuccessAt;
    if (patch.consecutiveFailures !== undefined) found.consecutiveFailures = patch.consecutiveFailures;
    return true;
  }

  async release(advisorId: string, owner: string): Promise<void> {
    const found = this.items.get(advisorId);
    if (found?.lease?.owner === owner) found.lease = null;
  }
}

export class InMemoryBookingTokenRepository implements BookingTokenRepository {
  private readonly items = new Map<string, BookingToken>();

  /** Solo para pruebas: inspecciona lo almacenado (nunca contiene el token en claro). */
  all(): BookingToken[] {
    return [...this.items.values()].map(copy);
  }

  async issue(token: BookingToken): Promise<void> {
    for (const other of this.items.values()) {
      if (other.requestId === token.requestId && other.status !== 'REVOKED') {
        other.status = 'REVOKED';
        other.revokedReason = 'REISSUED';
      }
    }
    this.items.set(token.id, copy(token));
  }

  async findByHash(advisorId: string, hash: string): Promise<BookingToken | undefined> {
    for (const t of this.items.values()) {
      if (t.advisorId === advisorId && t.hash === hash) return copy(t);
    }
    return undefined;
  }

  async countUsableByKeyId(now: Date): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const t of this.items.values()) {
      if (t.status !== 'ACTIVE' || t.expiresAt <= now) continue;
      const id = t.keyId ?? 'k1';
      counts[id] = (counts[id] ?? 0) + 1;
    }
    return counts;
  }

  async backfillLegacyKeyId(keyId: string): Promise<number> {
    let changed = 0;
    for (const t of this.items.values()) {
      if (t.keyId === undefined) {
        t.keyId = keyId;
        changed++;
      }
    }
    return changed;
  }

  /** Solo para pruebas: simula un token anterior al versionado. */
  seedLegacy(token: BookingToken): void {
    const { keyId: _omit, ...legacy } = token;
    void _omit;
    this.items.set(token.id, copy(legacy));
  }

  async markLinked(id: string, now: Date): Promise<void> {
    const found = this.items.get(id);
    if (found?.status === 'ACTIVE') {
      found.status = 'LINKED';
      found.linkedAt = now;
    }
  }

  async revokeByUserAndAdvisor(userId: string, advisorId: string, reason: BookingTokenRevocation): Promise<void> {
    for (const t of this.items.values()) {
      if (t.userId === userId && t.advisorId === advisorId && t.status !== 'REVOKED') {
        t.status = 'REVOKED';
        t.revokedReason = reason;
      }
    }
  }
}

const isActiveLinked = (a: Appointment): a is LinkedAppointment => a.link === 'LINKED' && a.bookingStatus === 'BOOKED';

const isCancelled = (a: Appointment): boolean => (a.link === 'LINKED' ? a.bookingStatus === 'CANCELLED' : a.providerStatus === 'CANCELLED');

export class InMemoryAppointmentRepository implements AppointmentRepository {
  private readonly items = new Map<string, Appointment>();

  /** Solo para pruebas: contenido almacenado, para comprobar que no hay datos de más. */
  all(): Appointment[] {
    return [...this.items.values()].map(copy);
  }

  async getByProviderId(
    advisorId: string,
    provider: BookingProvider,
    providerBookingId: string,
  ): Promise<Appointment | undefined> {
    for (const a of this.items.values()) {
      if (a.advisorId === advisorId && a.provider === provider && a.providerBookingId === providerBookingId) return copy(a);
    }
    return undefined;
  }

  async findActiveLinkedByRequest(requestId: string): Promise<LinkedAppointment | undefined> {
    for (const a of this.items.values()) {
      if (isActiveLinked(a) && a.requestId === requestId) return copy(a);
    }
    return undefined;
  }

  async save(appointment: Appointment, expectedVersion: number | null): Promise<SaveAppointmentResult> {
    const existing = [...this.items.values()].find(
      (a) =>
        a.advisorId === appointment.advisorId &&
        a.provider === appointment.provider &&
        a.providerBookingId === appointment.providerBookingId,
    );
    if (expectedVersion === null) {
      if (existing) return 'conflict';
    } else if (!existing || existing.id !== appointment.id || existing.version !== expectedVersion) {
      return 'conflict';
    }
    if (isActiveLinked(appointment)) {
      for (const other of this.items.values()) {
        if (isActiveLinked(other) && other.requestId === appointment.requestId && other.id !== appointment.id) {
          return 'duplicate-active';
        }
      }
    }
    this.items.set(appointment.id, copy(appointment));
    return 'saved';
  }

  async listByAdvisor(advisorId: string, page: AppointmentPage): Promise<Appointment[]> {
    const ordered = [...this.items.values()]
      .filter((a) => a.advisorId === advisorId)
      .sort((a, b) => b.startAtUTC.getTime() - a.startAtUTC.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const after = page.after;
    const rest = after
      ? ordered.filter((a) => {
          const t = a.startAtUTC.getTime();
          return t < after.startAtMs || (t === after.startAtMs && a.id < after.id);
        })
      : ordered;
    return rest.slice(0, page.limit).map(copy);
  }

  async listUpcomingActive(advisorId: string, from: Date): Promise<Appointment[]> {
    return [...this.items.values()]
      .filter((a) => a.advisorId === advisorId && !isCancelled(a) && a.startAtUTC > from)
      .map(copy);
  }
}
