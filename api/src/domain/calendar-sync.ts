import type { CalendarSyncSource, ConnectionRef, ProviderEvent } from '../providers/calendar-sync.js';
import type { LeaseRef, Repositories } from '../repositories.js';
import type { Clock } from '../shared/clock.js';
import { newId } from '../shared/ids.js';
import { CLOCK_SKEW_MS, findTokenByCode, type HmacKeyring } from './booking-token.js';
import {
  OPEN_REQUEST_STATUSES,
  type Appointment,
  type CalendarConnection,
  type UnmatchedReason,
} from './types.js';

export type SyncOutcome = 'COMPLETED' | 'SKIPPED' | 'BUSY' | 'AUTH_FAILED' | 'TRANSIENT' | 'FAILED' | 'LEASE_LOST';

export interface SyncCounts {
  events: number;
  linked: number;
  unmatched: number;
  pending: number;
  cancelled: number;
  updated: number;
  ignored: number;
  errors: number;
}

/** Métrica de un ciclo. Solo conteos y la clase del error: sin ids, tokens, mensajes ni contenido. */
export interface SyncReport {
  outcome: SyncOutcome;
  fullSync: boolean;
  goneRecovered: boolean;
  counts: SyncCounts;
  errorClass: string | null;
}

export interface SyncDeps {
  repos: Repositories;
  clock: Clock;
  source: CalendarSyncSource;
  /** null = sin claves: no se puede correlacionar nada, el ciclo no se ejecuta. */
  keyring: HmacKeyring | null;
  report: (report: SyncReport) => void;
  leaseMs?: number;
}

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MAX_CONFLICT_RETRIES = 3;

type Step = 'done' | 'retry';

interface Ctx {
  deps: SyncDeps;
  conn: CalendarConnection;
  ref: ConnectionRef;
  lease: LeaseRef;
  fallbackZone: string;
  counts: SyncCounts;
}

const zeroCounts = (): SyncCounts => ({
  events: 0,
  linked: 0,
  unmatched: 0,
  pending: 0,
  cancelled: 0,
  updated: 0,
  ignored: 0,
  errors: 0,
});

/**
 * Un ciclo de sincronización de un asesor. Garantías:
 * - un solo ciclo por conexión (arrendamiento con barrera: un ciclo desplazado no puede confirmar);
 * - `syncToken` solo avanza al final, cuando todas las páginas se procesaron y guardaron;
 * - cualquier error técnico aborta el lote sin avanzar el token (se repite entero, idempotente);
 * - 410: se descarta el token, se hace una sincronización completa y se concilian las ausentes
 *   consultándolas una por una (la ausencia por sí sola nunca cancela).
 */
export async function runCalendarSync(deps: SyncDeps, advisorId: string): Promise<SyncOutcome> {
  const counts = zeroCounts();
  const meta = { fullSync: false, goneRecovered: false, errorClass: null as string | null };
  const finish = (outcome: SyncOutcome): SyncOutcome => {
    deps.report({ outcome, fullSync: meta.fullSync, goneRecovered: meta.goneRecovered, counts, errorClass: meta.errorClass });
    return outcome;
  };

  const known = await deps.repos.connections.get(advisorId);
  if (!known || known.status !== 'ACTIVE' || deps.keyring === null) return finish('SKIPPED');

  const owner = newId();
  const start = deps.clock.now();
  const conn = await deps.repos.connections.acquireLease(
    advisorId,
    owner,
    start,
    new Date(start.getTime() + (deps.leaseMs ?? DEFAULT_LEASE_MS)),
  );
  if (!conn) return finish('BUSY');
  // Propietario y generación del arrendamiento obtenido: lo que exigen commit y release.
  const lease: LeaseRef = { owner, generation: conn.lease.generation };

  try {
    const advisor = await deps.repos.advisors.get(advisorId);
    const ctx: Ctx = {
      deps,
      conn,
      ref: { advisorId, calendarId: conn.calendarId },
      lease,
      fallbackZone: advisor?.bookingConfig?.timezone ?? 'UTC',
      counts,
    };
    return finish(await syncLocked(ctx, meta));
  } catch (error) {
    meta.errorClass = error instanceof Error ? error.name : 'unknown';
    counts.errors++;
    // Si el almacenamiento es lo que falla, este intento también puede fallar: no importa, el token no avanzó.
    await deps.repos.connections
      .commit(advisorId, lease, { consecutiveFailures: conn.consecutiveFailures + 1 })
      .catch(() => false);
    return finish('FAILED');
  } finally {
    await deps.repos.connections.release(advisorId, lease).catch(() => undefined);
  }
}

async function syncLocked(
  ctx: Ctx,
  meta: { fullSync: boolean; goneRecovered: boolean },
): Promise<SyncOutcome> {
  const { deps, conn, ref, lease } = ctx;
  const advisorId = ref.advisorId;
  let needFull = conn.needsFullSync || conn.syncToken === null;

  for (;;) {
    const full = needFull;
    meta.fullSync ||= full;
    const seen = new Set<string>();
    let pageToken: string | null = null;
    let nextSyncToken: string | null = null;
    let restart = false;

    for (;;) {
      const page = await deps.source.listChanges(
        ref,
        full
          ? { kind: 'FULL', pageToken }
          : { kind: 'INCREMENTAL', syncToken: conn.syncToken as string, pageToken },
      );
      if (page.kind === 'GONE') {
        if (full) return failTransient(ctx); // un 410 en una sincronización completa no es esperable
        meta.goneRecovered = true;
        if (!(await deps.repos.connections.commit(advisorId, lease, { syncToken: null, needsFullSync: true }))) {
          return 'LEASE_LOST';
        }
        needFull = true;
        restart = true;
        break;
      }
      if (page.kind === 'AUTH_FAILED') {
        // La conexión deja de usarse; las citas y los tokens existentes no se tocan.
        return (await deps.repos.connections.commit(advisorId, lease, { status: 'NEEDS_REAUTH' }))
          ? 'AUTH_FAILED'
          : 'LEASE_LOST';
      }
      if (page.kind === 'TRANSIENT') return failTransient(ctx);

      // Las cancelaciones primero: un evento nuevo de la misma solicitud no choca con su cita vieja.
      const ordered = [...page.events].sort((a, b) => Number(b.status === 'CANCELLED') - Number(a.status === 'CANCELLED'));
      for (const event of ordered) {
        seen.add(event.providerBookingId);
        ctx.counts.events++;
        await processEvent(ctx, event);
      }
      if (page.nextPageToken) {
        pageToken = page.nextPageToken;
        continue;
      }
      nextSyncToken = page.nextSyncToken;
      break;
    }
    if (restart) continue;

    if (nextSyncToken === null) throw new Error('MISSING_SYNC_TOKEN');
    if (full) await reconcileAbsent(ctx, seen);

    // Solo ahora, con todo procesado y guardado, avanza el token.
    const ok = await deps.repos.connections.commit(advisorId, lease, {
      syncToken: nextSyncToken,
      needsFullSync: false,
      lastSuccessAt: deps.clock.now(),
      consecutiveFailures: 0,
    });
    return ok ? 'COMPLETED' : 'LEASE_LOST';
  }
}

async function failTransient(ctx: Ctx): Promise<SyncOutcome> {
  const ok = await ctx.deps.repos.connections.commit(ctx.ref.advisorId, ctx.lease, {
    consecutiveFailures: ctx.conn.consecutiveFailures + 1,
  });
  return ok ? 'TRANSIENT' : 'LEASE_LOST';
}

/**
 * Tras una sincronización completa (p. ej. por un 410) una cancelación ocurrida durante el hueco
 * ya no aparece. Las citas futuras que no vinieron se consultan una por una; solo si el
 * proveedor confirma que están canceladas o que ya no existen se cancelan. Si la consulta falla,
 * el ciclo se aborta: nunca se cancela por ausencia.
 */
async function reconcileAbsent(ctx: Ctx, seen: Set<string>): Promise<void> {
  const upcoming = await ctx.deps.repos.appointments.listUpcomingActive(ctx.ref.advisorId, ctx.deps.clock.now());
  for (const appointment of upcoming) {
    if (seen.has(appointment.providerBookingId)) continue;
    const result = await ctx.deps.source.getEvent(ctx.ref, appointment.providerBookingId);
    if (result.kind === 'ERROR') throw new Error('RECONCILE_LOOKUP_FAILED');
    const event: ProviderEvent =
      result.kind === 'FOUND'
        ? result.event
        : {
            providerBookingId: appointment.providerBookingId,
            status: 'CANCELLED',
            updated: null,
            etag: null,
            createdAt: null,
            start: null,
            end: null,
            timezone: null,
            code: { kind: 'ABSENT' },
          };
    ctx.counts.events++;
    await processEvent(ctx, event);
  }
}

async function processEvent(ctx: Ctx, event: ProviderEvent): Promise<void> {
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    const existing = await ctx.deps.repos.appointments.getByProviderId(
      ctx.ref.advisorId,
      ctx.conn.provider,
      event.providerBookingId,
    );
    const step = existing ? await applyToExisting(ctx, existing, event) : await createFromEvent(ctx, event);
    if (step === 'done') return;
  }
  throw new Error('CONFLICT_RETRIES_EXHAUSTED');
}

const isCancelled = (a: Appointment): boolean =>
  a.link === 'LINKED' ? a.bookingStatus === 'CANCELLED' : a.providerStatus === 'CANCELLED';

/** Una versión es vieja si su `updated` no es posterior al guardado; sin `updated` solo se acepta una cancelación. */
function isStale(existing: Appointment, event: ProviderEvent): boolean {
  if (event.updated && existing.providerUpdated) return event.updated <= existing.providerUpdated;
  if (!event.updated) return event.status !== 'CANCELLED';
  return false;
}

async function applyToExisting(ctx: Ctx, existing: Appointment, event: ProviderEvent): Promise<Step> {
  const { repos } = ctx.deps;
  const cancelling = event.status === 'CANCELLED';

  if (isStale(existing, event) || isCancelled(existing)) {
    // Repetido, viejo o sobre una cita ya cancelada: no cambia nada (cancelar es definitivo en la Fase A).
    await ensureEffects(ctx, existing);
    ctx.counts.ignored++;
    return 'done';
  }

  const common = {
    providerUpdated: event.updated ?? existing.providerUpdated,
    providerEtag: event.etag ?? existing.providerEtag,
    version: existing.version + 1,
  };
  let next: Appointment;
  if (cancelling) {
    next = existing.link === 'LINKED' ? { ...existing, ...common, bookingStatus: 'CANCELLED' } : { ...existing, ...common, providerStatus: 'CANCELLED' };
  } else {
    next = {
      ...existing,
      ...common,
      startAtUTC: event.start ?? existing.startAtUTC,
      endAtUTC: event.end ?? existing.endAtUTC,
      timezone: event.timezone ?? existing.timezone,
    };
  }
  const saved = await repos.appointments.save(next, existing.version);
  if (saved === 'conflict') return 'retry';
  if (saved === 'duplicate-active') throw new Error('UNEXPECTED_DUPLICATE_ACTIVE');
  if (cancelling) ctx.counts.cancelled++;
  else ctx.counts.updated++;
  await ensureEffects(ctx, next);
  return 'done';
}

type Verdict =
  | { kind: 'LINKED'; tokenId: string; requestId: string }
  | { kind: 'UNMATCHED'; reason: UnmatchedReason }
  | { kind: 'PENDING' };

async function classify(ctx: Ctx, event: ProviderEvent): Promise<Verdict> {
  const { repos, clock, keyring } = ctx.deps;
  const advisorId = ctx.ref.advisorId;
  const code = event.code;
  if (code.kind === 'EMPTY') return { kind: 'UNMATCHED', reason: 'NO_CODE' };
  if (code.kind === 'AMBIGUOUS') return { kind: 'UNMATCHED', reason: 'AMBIGUOUS' };
  if (code.kind !== 'VALUE' || keyring === null) return { kind: 'UNMATCHED', reason: 'CODE_NOT_RECOGNIZED' };
  const notRecognized: Verdict = { kind: 'UNMATCHED', reason: 'CODE_NOT_RECOGNIZED' };

  // El token se busca solo entre los de ESTE asesor: el de otro asesor es igual que uno inexistente.
  const token = await findTokenByCode(repos, keyring, advisorId, code.value);
  if (!token || token.status === 'REVOKED') return notRecognized;

  // Sin `created` confiable no se valida la caducidad ni se sustituye por `updated`.
  if (event.createdAt === null) return { kind: 'PENDING' };
  if (event.createdAt >= token.expiresAt || event.createdAt.getTime() < token.issuedAt.getTime() - CLOCK_SKEW_MS) {
    return notRecognized;
  }

  const consent = await repos.consents.findActiveShare(token.userId, advisorId, clock.now());
  if (!consent) return notRecognized;
  const request = await repos.requests.get(token.requestId);
  if (!request || request.advisorId !== advisorId || request.userId !== token.userId) return notRecognized;
  // Antes de exigir una solicitud abierta: una solicitud que ya tiene su cita activa deja de estar
  // «abierta» al vincularse, y una segunda reserva con el mismo código es un duplicado, no un código ajeno.
  if (await repos.appointments.findActiveLinkedByRequest(request.id)) return { kind: 'UNMATCHED', reason: 'DUPLICATE_ACTIVE' };
  if (!OPEN_REQUEST_STATUSES.includes(request.status)) return notRecognized;
  return { kind: 'LINKED', tokenId: token.id, requestId: request.id };
}

async function createFromEvent(ctx: Ctx, event: ProviderEvent): Promise<Step> {
  const { repos } = ctx.deps;
  // Cancelaciones de eventos desconocidos, eventos ajenos (sin nuestra etiqueta) y de día completo:
  // no se guarda nada.
  if (event.status === 'CANCELLED' || event.code.kind === 'ABSENT' || !event.start || !event.end) {
    ctx.counts.ignored++;
    return 'done';
  }
  const base = {
    id: newId(),
    advisorId: ctx.ref.advisorId,
    provider: ctx.conn.provider,
    providerBookingId: event.providerBookingId,
    providerUpdated: event.updated,
    providerEtag: event.etag,
    startAtUTC: event.start,
    endAtUTC: event.end,
    timezone: event.timezone ?? ctx.fallbackZone,
    version: 1,
  };
  const verdict = await classify(ctx, event);
  const unmatched = (reason: UnmatchedReason): Appointment => ({ ...base, link: 'UNMATCHED', reason, providerStatus: 'ACTIVE' });

  let appointment: Appointment;
  if (verdict.kind === 'LINKED') {
    appointment = {
      ...base,
      link: 'LINKED',
      requestId: verdict.requestId,
      tokenId: verdict.tokenId,
      bookingStatus: 'BOOKED',
      confirmationStatus: 'PENDING',
      welcomeStatus: 'PENDING',
    };
  } else if (verdict.kind === 'PENDING') {
    appointment = { ...base, link: 'PENDING_VALIDATION', reason: 'CREATED_MISSING', providerStatus: 'ACTIVE' };
  } else {
    appointment = unmatched(verdict.reason);
  }

  let saved = await repos.appointments.save(appointment, null);
  if (saved === 'duplicate-active') {
    appointment = unmatched('DUPLICATE_ACTIVE');
    saved = await repos.appointments.save(appointment, null);
  }
  if (saved !== 'saved') return 'retry';

  if (appointment.link === 'LINKED') ctx.counts.linked++;
  else if (appointment.link === 'PENDING_VALIDATION') ctx.counts.pending++;
  else ctx.counts.unmatched++;
  await ensureEffects(ctx, appointment);
  return 'done';
}

/**
 * Efectos sobre el token y la solicitud, repetibles: se aplican como función del estado de la
 * cita, así que si el proceso se interrumpió entre guardar la cita y aplicarlos, el reintento
 * los completa sin duplicar nada.
 */
async function ensureEffects(ctx: Ctx, appointment: Appointment): Promise<void> {
  if (appointment.link !== 'LINKED') return;
  const { repos, clock } = ctx.deps;
  if (appointment.bookingStatus === 'BOOKED') {
    await repos.bookingTokens.markLinked(appointment.tokenId, clock.now());
    await repos.requests.transition(appointment.requestId, OPEN_REQUEST_STATUSES, 'APPOINTMENT_SCHEDULED');
    return;
  }
  // Cancelada: la solicitud vuelve a REQUESTED solo si no hay otra reserva activa.
  if (!(await repos.appointments.findActiveLinkedByRequest(appointment.requestId))) {
    await repos.requests.transition(appointment.requestId, ['APPOINTMENT_SCHEDULED'], 'REQUESTED');
  }
}
