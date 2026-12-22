import {
  projectEvent,
  type CalendarSyncSource,
  type ConnectionRef,
  type GetEventResult,
  type RawCalendarEvent,
  type SyncCursor,
  type SyncPage,
} from './calendar-sync.js';

/** Calendario simulado de un asesor: eventos, registro de cambios y tokens de sincronización. */
export class FakeCalendar {
  private seq = 0;
  private readonly log: { seq: number; raw: RawCalendarEvent }[] = [];
  private readonly current = new Map<string, RawCalendarEvent>();
  private minValidSeq = 0;

  get latestSeq(): number {
    return this.seq;
  }

  /** Crea o modifica un evento. */
  upsert(raw: RawCalendarEvent): void {
    const id = raw.id as string;
    this.current.set(id, structuredClone(raw));
    this.log.push({ seq: ++this.seq, raw: structuredClone(raw) });
  }

  /** Cancela: el cambio solo garantiza el id (y, si se indica, `updated`), como en Google. */
  cancel(id: string, updated?: string): void {
    const previous = this.current.get(id);
    if (previous) this.current.set(id, { ...structuredClone(previous), status: 'cancelled', ...(updated ? { updated } : {}) });
    this.log.push({ seq: ++this.seq, raw: { id, status: 'cancelled', ...(updated ? { updated } : {}) } });
  }

  /** Borrado definitivo: el cambio aparece como cancelado y `getEvent` ya no lo encuentra. */
  remove(id: string): void {
    this.current.delete(id);
    this.log.push({ seq: ++this.seq, raw: { id, status: 'cancelled' } });
  }

  /** Invalida todos los syncToken emitidos hasta ahora (el siguiente uso responde 410). */
  expireSyncTokens(): void {
    this.minValidSeq = ++this.seq;
  }

  snapshot(): RawCalendarEvent[] {
    return [...this.current.values()].filter((e) => e.status !== 'cancelled').map((e) => structuredClone(e));
  }

  changesSince(seq: number): RawCalendarEvent[] {
    const latest = new Map<string, RawCalendarEvent>();
    for (const entry of this.log) if (entry.seq > seq) latest.set(entry.raw.id as string, structuredClone(entry.raw));
    return [...latest.values()];
  }

  isValidToken(seq: number): boolean {
    return seq >= this.minValidSeq && seq <= this.seq;
  }

  get(id: string): RawCalendarEvent | undefined {
    const found = this.current.get(id);
    return found && structuredClone(found);
  }
}

export type InjectedFailure = 'TRANSIENT' | 'AUTH_FAILED' | 'GONE';

/** Google simulado: sin red ni credenciales. Permite inyectar fallos en una llamada concreta. */
export class MockCalendarSyncSource implements CalendarSyncSource {
  pageSize = 100;
  calls = 0;
  getEventCalls = 0;
  failGetEvent = false;
  private readonly calendars = new Map<string, FakeCalendar>();
  private readonly failures = new Map<number, InjectedFailure>();

  calendar(advisorId: string): FakeCalendar {
    let found = this.calendars.get(advisorId);
    if (!found) {
      found = new FakeCalendar();
      this.calendars.set(advisorId, found);
    }
    return found;
  }

  /** La llamada número `call` (desde 1, acumulada) a `listChanges` falla con ese resultado. */
  failOnCall(call: number, failure: InjectedFailure): void {
    this.failures.set(call, failure);
  }

  async listChanges(connection: ConnectionRef, cursor: SyncCursor): Promise<SyncPage> {
    this.calls++;
    const injected = this.failures.get(this.calls);
    if (injected) return { kind: injected };

    const calendar = this.calendar(connection.advisorId);
    let raws: RawCalendarEvent[];
    if (cursor.kind === 'FULL') {
      raws = calendar.snapshot();
    } else {
      const match = /^s(\d+)$/.exec(cursor.syncToken);
      const seq = match ? Number(match[1]) : -1;
      if (!calendar.isValidToken(seq)) return { kind: 'GONE' };
      raws = calendar.changesSince(seq);
    }
    const offset = cursor.pageToken ? Number(/^p(\d+)$/.exec(cursor.pageToken)?.[1] ?? 0) : 0;
    const slice = raws.slice(offset, offset + this.pageSize);
    const last = offset + this.pageSize >= raws.length;
    return {
      kind: 'PAGE',
      events: slice.map(projectEvent).filter((e) => e !== null),
      nextPageToken: last ? null : `p${offset + this.pageSize}`,
      nextSyncToken: last ? `s${calendar.latestSeq}` : null,
    };
  }

  async getEvent(connection: ConnectionRef, providerBookingId: string): Promise<GetEventResult> {
    this.getEventCalls++;
    if (this.failGetEvent) return { kind: 'ERROR' };
    const raw = this.calendar(connection.advisorId).get(providerBookingId);
    if (!raw) return { kind: 'NOT_FOUND' };
    const event = projectEvent(raw);
    return event ? { kind: 'FOUND', event } : { kind: 'NOT_FOUND' };
  }
}
