import { describe, expect, it } from 'vitest';
import type {
  Appointment,
  BookingToken,
  CalendarConnection,
  Consent,
  ConsultationRequest,
  LinkedAppointment,
  UnmatchedAppointment,
} from '../../src/domain/types.js';
import { AppointmentInvariantError, ConsentInvariantError, type Repositories } from '../../src/repositories.js';

/**
 * Contrato compartido de los repositorios (FA-03 B1.0).
 *
 * Se ejecuta contra CADA implementación (hoy memoria; PostgreSQL en B1.1 a B1.5) mediante una
 * `ContractFixture`. Solo usa las interfaces de `src/repositories.ts`: sembrar datos que el
 * contrato no puede crear por sí mismo (asesores, conexiones, tokens heredados) es trabajo de la
 * fixture, porque cada backend lo hace a su manera (SQL en PostgreSQL).
 *
 * Orden de creación: asesor -> consentimiento -> solicitud -> token/cita. Respeta las claves
 * foráneas que tendrá PostgreSQL, de modo que el mismo contrato sirve sin cambios.
 */
export interface ContractFixture {
  repos: Repositories;
  seedAdvisor(advisor: { id: string; tenantId: string }): Promise<void>;
  seedConnection(connection: CalendarConnection): Promise<void>;
  /**
   * Capacidad explícita: ¿admite el backend tokens anteriores al versionado (sin `keyId`)? La memoria
   * sí; PostgreSQL no (`key_id NOT NULL`: nunca existen), y ahí `backfillLegacyKeyId` devuelve 0.
   */
  readonly supportsLegacyTokens: boolean;
  /** Un token anterior al versionado: sin `keyId`. Solo se llama si `supportsLegacyTokens`. */
  seedLegacyToken(token: BookingToken): Promise<void>;
  dispose(): Promise<void>;
}

/** Todos los métodos del contrato. Un método nuevo en una interfaz obliga a cubrirlo aquí. */
export const CONTRACT_METHODS = [
  'advisors.get',
  'advisors.updateBookingConfig',
  'consents.get',
  'consents.findActiveShare',
  'consents.grantShare',
  'consents.revoke',
  'requests.get',
  'requests.listByAdvisor',
  'requests.findByIdempotencyKey',
  'requests.create',
  'requests.transition',
  'connections.get',
  'connections.acquireLease',
  'connections.commit',
  'connections.release',
  'bookingTokens.issue',
  'bookingTokens.findByHash',
  'bookingTokens.countUsableByKeyId',
  'bookingTokens.backfillLegacyKeyId',
  'bookingTokens.markLinked',
  'bookingTokens.revokeByUserAndAdvisor',
  'appointments.getByProviderId',
  'appointments.findActiveLinkedByRequest',
  'appointments.save',
  'appointments.listByAdvisor',
  'appointments.listUpcomingActive',
] as const;

const T0 = new Date('2027-03-01T12:00:00Z');
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;
const N = 10; // peticiones simultáneas en las pruebas de concurrencia

let seq = 0;
const uid = (prefix: string) => `${prefix}-${++seq}`;

const consentOf = (userId: string, advisorId: string, patch: Partial<Consent> = {}): Consent => ({
  id: uid('consent'),
  type: 'SHARE_WITH_ADVISOR',
  userId,
  advisorId,
  scope: ['assessment'],
  version: '1',
  grantedAt: T0,
  revokedAt: null,
  revocationReason: null,
  supersededBy: null,
  ...patch,
});

const requestOf = (userId: string, advisorId: string, consentId: string, patch: Partial<ConsultationRequest> = {}): ConsultationRequest => ({
  id: uid('req'),
  opaqueFolio: uid('FOLIO').replace('-', '').padEnd(16, '0').slice(0, 16),
  userId,
  advisorId,
  source: 'contract-test',
  status: 'REQUESTED',
  consentId,
  createdAt: T0,
  ...patch,
});

const connectionOf = (advisorId: string, patch: Partial<CalendarConnection> = {}): CalendarConnection => ({
  advisorId,
  provider: 'GOOGLE_CALENDAR',
  calendarId: `calendar-of-${advisorId}`,
  status: 'ACTIVE',
  connectedAt: at(-60 * MIN),
  syncToken: null,
  needsFullSync: false,
  lastSuccessAt: null,
  consecutiveFailures: 0,
  lease: null,
  ...patch,
});

const tokenOf = (requestId: string, userId: string, advisorId: string, patch: Partial<BookingToken> = {}): BookingToken => ({
  id: uid('tok'),
  requestId,
  userId,
  advisorId,
  hash: uid('hash'),
  keyId: 'k1',
  status: 'ACTIVE',
  revokedReason: null,
  issuedAt: T0,
  expiresAt: at(72 * 60 * MIN),
  linkedAt: null,
  ...patch,
});

const linkedOf = (advisorId: string, requestId: string, patch: Partial<LinkedAppointment> = {}): LinkedAppointment => ({
  id: uid('appt'),
  advisorId,
  provider: 'GOOGLE_CALENDAR',
  providerBookingId: uid('ev'),
  providerUpdated: at(1000),
  providerEtag: '"etag-1"',
  startAtUTC: at(24 * 60 * MIN),
  endAtUTC: at(24 * 60 * MIN + 30 * MIN),
  timezone: 'America/Mexico_City',
  version: 1,
  link: 'LINKED',
  requestId,
  tokenId: uid('tok'),
  bookingStatus: 'BOOKED',
  confirmationStatus: 'PENDING',
  welcomeStatus: 'PENDING',
  ...patch,
});

const unmatchedOf = (advisorId: string, patch: Partial<UnmatchedAppointment> = {}): UnmatchedAppointment => ({
  id: uid('appt'),
  advisorId,
  provider: 'GOOGLE_CALENDAR',
  providerBookingId: uid('ev'),
  providerUpdated: null,
  providerEtag: null,
  startAtUTC: at(24 * 60 * MIN),
  endAtUTC: at(24 * 60 * MIN + 30 * MIN),
  timezone: 'America/Mexico_City',
  version: 1,
  link: 'UNMATCHED',
  reason: 'NO_CODE',
  providerStatus: 'ACTIVE',
  ...patch,
});

/** Envuelve los repositorios para registrar qué métodos ejercita el contrato. */
function instrument(repos: Repositories, called: Set<string>): Repositories {
  const wrap = <T extends object>(name: string, repo: T): T =>
    new Proxy(repo, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          called.add(`${name}.${String(prop)}`);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  return {
    advisors: wrap('advisors', repos.advisors),
    consents: wrap('consents', repos.consents),
    requests: wrap('requests', repos.requests),
    connections: wrap('connections', repos.connections),
    bookingTokens: wrap('bookingTokens', repos.bookingTokens),
    appointments: wrap('appointments', repos.appointments),
  };
}

export type ContractGroup = 'asesores' | 'consentimientos' | 'solicitudes' | 'conexiones' | 'bookingTokens' | 'appointments';
export const ALL_GROUPS: readonly ContractGroup[] = ['asesores', 'consentimientos', 'solicitudes', 'conexiones', 'bookingTokens', 'appointments'];

/** Métodos que ejerce cada grupo; la guarda de cobertura solo exige los de los grupos ejecutados. */
const GROUP_METHODS: Record<ContractGroup, string> = {
  asesores: 'advisors.',
  consentimientos: 'consents.',
  solicitudes: 'requests.',
  conexiones: 'connections.',
  bookingTokens: 'bookingTokens.',
  appointments: 'appointments.',
};

export interface ContractOptions {
  /** Grupos a ejecutar. Por omisión, todos. PostgreSQL ejecuta solo los de B1.2 hasta B1.3. */
  groups?: readonly ContractGroup[];
}

export function repositoryContract(name: string, create: () => Promise<ContractFixture>, options: ContractOptions = {}): void {
  const groups = new Set<ContractGroup>(options.groups ?? ALL_GROUPS);
  const only = (g: ContractGroup) => (groups.has(g) ? describe : describe.skip);
  describe(`contrato de repositorios: ${name}`, () => {
    const called = new Set<string>();

    /** Mundo mínimo: dos asesores con conexión y una fixture limpia por prueba. */
    async function world() {
      const fixture = await create();
      const repos = instrument(fixture.repos, called);
      for (const id of ['adv-1', 'adv-2']) {
        await fixture.seedAdvisor({ id, tenantId: `t-${id}` });
        await fixture.seedConnection(connectionOf(id));
      }
      /** Consentimiento y solicitud de un usuario con un asesor, en el orden de las claves foráneas. */
      const newRequest = async (userId: string, advisorId: string, patch: Partial<ConsultationRequest> = {}) => {
        const { consent } = await repos.consents.grantShare(consentOf(userId, advisorId), T0);
        const created = await repos.requests.create(requestOf(userId, advisorId, consent.id, patch), uid('key'));
        if (created.kind !== 'created') throw new Error(`no se pudo crear la solicitud: ${created.kind}`);
        return created.request;
      };
      /** Cita LINKED de una solicitud con un token REAL del mismo asesor (clave foránea y validación de asesor). */
      const newLinked = async (request: ConsultationRequest, patch: Partial<LinkedAppointment> = {}) => {
        const token = tokenOf(request.id, request.userId, request.advisorId);
        await repos.bookingTokens.issue(token, T0);
        return linkedOf(request.advisorId, request.id, { tokenId: token.id, ...patch });
      };
      return { fixture, repos, newRequest, newLinked };
    }

    // ---------------------------------------------------------------- asesores
    only('asesores')('asesores', () => {
      it('get: inexistente => undefined', async () => {
        const { repos, fixture } = await world();
        expect(await repos.advisors.get('no-existe')).toBeUndefined();
        expect((await repos.advisors.get('adv-1'))?.id).toBe('adv-1');
        await fixture.dispose();
      });

      it('updateBookingConfig: reemplaza solo la configuración y devuelve el asesor; inexistente => undefined', async () => {
        const { repos, fixture } = await world();
        const config = {
          provider: 'GOOGLE_CALENDAR' as const,
          pageUrl: 'https://calendar.app.google/abc',
          timezone: 'America/Mexico_City',
          enabled: true,
          updatedAt: T0,
          updatedBy: 'u-1',
        };
        const before = await repos.advisors.get('adv-1');
        const updated = await repos.advisors.updateBookingConfig('adv-1', config);
        expect(updated?.bookingConfig).toEqual(config);
        expect(updated?.tenantId).toBe(before?.tenantId);
        expect(updated?.status).toBe(before?.status);
        expect((await repos.advisors.get('adv-1'))?.bookingConfig).toEqual(config);
        expect((await repos.advisors.get('adv-2'))?.bookingConfig).toBeNull();
        expect(await repos.advisors.updateBookingConfig('no-existe', config)).toBeUndefined();
        await fixture.dispose();
      });

    });

    // ---------------------------------------------------------- consentimientos
    only('consentimientos')('consentimientos', () => {
      it('grantShare: primero created; mismo alcance y versión => existing con el mismo id', async () => {
        const { repos, fixture } = await world();
        const first = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        expect(first.outcome).toBe('created');
        const again = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), at(MIN));
        expect(again.outcome).toBe('existing');
        expect(again.consent.id).toBe(first.consent.id);
        expect((await repos.consents.get(first.consent.id))?.revokedAt).toBeNull();
        await fixture.dispose();
      });

      it('grantShare: otro alcance revoca el vigente como SUPERSEDED y deja uno solo vigente', async () => {
        const { repos, fixture } = await world();
        const first = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const next = await repos.consents.grantShare(consentOf('u-1', 'adv-1', { scope: ['assessment', 'contact'] }), at(MIN));
        expect(next.outcome).toBe('created');
        const old = await repos.consents.get(first.consent.id);
        expect(old).toMatchObject({ revocationReason: 'SUPERSEDED', supersededBy: next.consent.id });
        expect(old?.revokedAt).toEqual(at(MIN));
        expect((await repos.consents.findActiveShare('u-1', 'adv-1', at(2 * MIN)))?.id).toBe(next.consent.id);
        await fixture.dispose();
      });

      it('grantShare: grantedAt futuro => ConsentInvariantError sin datos, no guarda nada y no altera el vigente', async () => {
        const { repos, fixture } = await world();
        const current = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const future = consentOf('u-1', 'adv-1', { id: 'consent-futuro-secreto', scope: ['assessment', 'contact'], grantedAt: at(MIN) });
        const error = await repos.consents.grantShare(future, T0).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(ConsentInvariantError);
        // El error no lleva ids, usuario ni valores.
        const text = JSON.stringify({ m: (error as Error).message, n: (error as Error).name, s: String((error as Error).stack ?? '').split('\n')[0] });
        expect(text).not.toMatch(/consent-futuro-secreto|u-1|adv-1/);
        expect(await repos.consents.get('consent-futuro-secreto')).toBeUndefined();
        expect((await repos.consents.get(current.consent.id))?.revokedAt).toBeNull();
        expect((await repos.consents.findActiveShare('u-1', 'adv-1', at(2 * MIN)))?.id).toBe(current.consent.id);
        await fixture.dispose();
      });

      it('grantShare: grantedAt igual a now es válido; un milisegundo en el futuro no', async () => {
        const { repos, fixture } = await world();
        expect((await repos.consents.grantShare(consentOf('u-1', 'adv-1', { grantedAt: T0 }), T0)).outcome).toBe('created');
        await expect(repos.consents.grantShare(consentOf('u-2', 'adv-1', { grantedAt: at(1) }), T0)).rejects.toBeInstanceOf(ConsentInvariantError);
        await fixture.dispose();
      });

      it('findActiveShare: respeta la hora, el usuario y el asesor', async () => {
        const { repos, fixture } = await world();
        await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        expect(await repos.consents.findActiveShare('u-1', 'adv-1', at(-1))).toBeUndefined();
        expect(await repos.consents.findActiveShare('u-1', 'adv-1', T0)).toBeDefined();
        expect(await repos.consents.findActiveShare('u-2', 'adv-1', T0)).toBeUndefined();
        expect(await repos.consents.findActiveShare('u-1', 'adv-2', T0)).toBeUndefined();
        await fixture.dispose();
      });

      it('revoke: propio => USER_REQUEST; repetir es idempotente y conserva la primera hora', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const first = await repos.consents.revoke(consent.id, 'u-1', at(MIN));
        expect(first).toMatchObject({ revocationReason: 'USER_REQUEST' });
        expect(first?.revokedAt).toEqual(at(MIN));
        const second = await repos.consents.revoke(consent.id, 'u-1', at(5 * MIN));
        expect(second?.revokedAt).toEqual(at(MIN));
        expect(await repos.consents.findActiveShare('u-1', 'adv-1', at(2 * MIN))).toBeUndefined();
        await fixture.dispose();
      });

      it('revoke: ajeno o inexistente => undefined y no cambia nada', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        expect(await repos.consents.revoke(consent.id, 'u-2', at(MIN))).toBeUndefined();
        expect(await repos.consents.revoke('no-existe', 'u-1', at(MIN))).toBeUndefined();
        expect((await repos.consents.get(consent.id))?.revokedAt).toBeNull();
        await fixture.dispose();
      });

      it('concurrencia: N grantShare iguales => un created, el resto existing y un solo vigente', async () => {
        const { repos, fixture } = await world();
        const results = await Promise.all(
          Array.from({ length: N }, () => repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0)),
        );
        expect(results.filter((r) => r.outcome === 'created')).toHaveLength(1);
        expect(new Set(results.map((r) => r.consent.id)).size).toBe(1);
        await fixture.dispose();
      });

      it('concurrencia: N grantShare con alcances distintos => queda exactamente uno vigente', async () => {
        const { repos, fixture } = await world();
        const scopes = [['assessment'], ['contact'], ['prequalification'], ['assessment', 'contact']] as const;
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) =>
            repos.consents.grantShare(consentOf('u-1', 'adv-1', { scope: [...(scopes[i % scopes.length] ?? ['assessment'])] }), at(i)),
          ),
        );
        const active = await repos.consents.findActiveShare('u-1', 'adv-1', at(N + 1));
        expect(active).toBeDefined();
        const ids = new Set(results.map((r) => r.consent.id));
        let vigentes = 0;
        for (const id of ids) {
          const c = await repos.consents.get(id);
          if (c && c.revokedAt === null) vigentes++;
        }
        expect(vigentes).toBe(1);
        await fixture.dispose();
      });
    });

    // --------------------------------------------------------------- solicitudes
    only('solicitudes')('solicitudes e idempotencia', () => {
      it('create: created; get y listByAdvisor la devuelven, aisladas por asesor', async () => {
        const { repos, fixture, newRequest } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        await newRequest('u-2', 'adv-2');
        expect(await repos.requests.get(r1.id)).toEqual(r1);
        expect(await repos.requests.get('no-existe')).toBeUndefined();
        expect((await repos.requests.listByAdvisor('adv-1')).map((r) => r.id)).toEqual([r1.id]);
        expect(await repos.requests.listByAdvisor('adv-vacio')).toEqual([]);
        await fixture.dispose();
      });

      it('createdAt: se conserva exacto (milisegundos), no cambia con transition y se devuelve igual en get y list', async () => {
        const { repos, fixture } = await world();
        const created = at(1234);
        const r = await (async () => {
          const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
          const res = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id, { createdAt: created }), 'k-created');
          if (res.kind !== 'created') throw new Error('no creada');
          return res.request;
        })();
        expect(r.createdAt).toEqual(created);
        expect((await repos.requests.get(r.id))?.createdAt).toEqual(created);
        const moved = await repos.requests.transition(r.id, ['REQUESTED'], 'CONTACT_PENDING');
        expect(moved?.createdAt).toEqual(created);
        expect((await repos.requests.listByAdvisor('adv-1'))[0]?.createdAt).toEqual(created);
        await fixture.dispose();
      });

      it('listByAdvisor: createdAt DESC, desempata por id DESC, estable y aislado por asesor', async () => {
        const { repos, fixture } = await world();
        const mk = async (user: string, adv: string, id: string, createdAt: Date) => {
          const { consent } = await repos.consents.grantShare(consentOf(user, adv), T0);
          const res = await repos.requests.create(requestOf(user, adv, consent.id, { id, createdAt }), uid('k'));
          if (res.kind !== 'created') throw new Error('no creada');
        };
        // Insertadas en desorden a propósito: el orden no puede ser el de inserción.
        await mk('u-1', 'adv-1', 'req-b', at(2 * MIN));
        await mk('u-2', 'adv-1', 'req-a', at(3 * MIN));
        await mk('u-3', 'adv-1', 'req-c', at(MIN));
        await mk('u-4', 'adv-1', 'req-z', at(2 * MIN)); // mismo instante que req-b: gana el id mayor
        await mk('u-5', 'adv-2', 'req-x', at(9 * MIN));
        const ids = (await repos.requests.listByAdvisor('adv-1')).map((r) => r.id);
        expect(ids).toEqual(['req-a', 'req-z', 'req-b', 'req-c']);
        expect((await repos.requests.listByAdvisor('adv-1')).map((r) => r.id)).toEqual(ids);
        expect((await repos.requests.listByAdvisor('adv-2')).map((r) => r.id)).toEqual(['req-x']);
        await fixture.dispose();
      });

      it('replayed devuelve la solicitud ORIGINAL con su createdAt original, aunque el reintento traiga otra fecha', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const first = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id, { createdAt: at(MIN) }), 'k-fecha');
        const replay = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id, { createdAt: at(99 * MIN) }), 'k-fecha');
        expect(replay.kind).toBe('replayed');
        if (first.kind !== 'created' || replay.kind !== 'replayed') throw new Error('inesperado');
        expect(replay.request.createdAt).toEqual(at(MIN));
        expect((await repos.requests.get(first.request.id))?.createdAt).toEqual(at(MIN));
        await fixture.dispose();
      });

      it('misma clave => replayed con la solicitud original, aunque llegue otro id', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const first = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), 'key-fija');
        const replay = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), 'key-fija');
        expect(first.kind).toBe('created');
        expect(replay.kind).toBe('replayed');
        if (first.kind === 'created' && replay.kind === 'replayed') expect(replay.request.id).toBe(first.request.id);
        expect((await repos.requests.listByAdvisor('adv-1')).length).toBe(1);
        await fixture.dispose();
      });

      it('findByIdempotencyKey: acotada al usuario', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const created = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), 'key-x');
        if (created.kind !== 'created') throw new Error('esperaba created');
        expect((await repos.requests.findByIdempotencyKey('u-1', 'key-x'))?.id).toBe(created.request.id);
        expect(await repos.requests.findByIdempotencyKey('u-2', 'key-x')).toBeUndefined();
        expect(await repos.requests.findByIdempotencyKey('u-1', 'otra')).toBeUndefined();
        await fixture.dispose();
      });

      it('otra clave, mismo usuario y asesor, con la primera activa => active-duplicate; sin guardar nada', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), 'k1');
        const dup = await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), 'k2');
        expect(dup.kind).toBe('active-duplicate');
        expect(await repos.requests.findByIdempotencyKey('u-1', 'k2')).toBeUndefined();
        expect((await repos.requests.listByAdvisor('adv-1')).length).toBe(1);
        await fixture.dispose();
      });

      it('con la solicitud CLOSED se permite otra; otro usuario u otro asesor no chocan', async () => {
        const { repos, fixture, newRequest } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        expect((await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), uid('k'))).kind).toBe('active-duplicate');
        await repos.requests.transition(r1.id, ['REQUESTED'], 'CLOSED');
        expect((await repos.requests.create(requestOf('u-1', 'adv-1', consent.id), uid('k'))).kind).toBe('created');
        await newRequest('u-2', 'adv-1');
        await newRequest('u-1', 'adv-2');
        await fixture.dispose();
      });

      it('transition: compara y cambia; si el estado no está en `from` o no existe => undefined sin cambiar', async () => {
        const { repos, fixture, newRequest } = await world();
        const r = await newRequest('u-1', 'adv-1');
        expect(await repos.requests.transition(r.id, ['CONTACT_PENDING'], 'CLOSED')).toBeUndefined();
        expect((await repos.requests.get(r.id))?.status).toBe('REQUESTED');
        expect((await repos.requests.transition(r.id, ['REQUESTED', 'CONTACT_PENDING'], 'APPOINTMENT_SCHEDULED'))?.status).toBe(
          'APPOINTMENT_SCHEDULED',
        );
        expect(await repos.requests.transition('no-existe', ['REQUESTED'], 'CLOSED')).toBeUndefined();
        await fixture.dispose();
      });

      it('concurrencia: N transition desde el mismo estado => exactamente una gana', async () => {
        const { repos, fixture, newRequest } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const results = await Promise.all(
          Array.from({ length: N }, () => repos.requests.transition(r.id, ['REQUESTED'], 'APPOINTMENT_SCHEDULED')),
        );
        expect(results.filter((x) => x !== undefined)).toHaveLength(1);
        await fixture.dispose();
      });

      it('concurrencia: N create con la MISMA clave => un created, el resto replayed, una sola solicitud', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const results = await Promise.all(
          Array.from({ length: N }, () => repos.requests.create(requestOf('u-1', 'adv-1', consent.id), 'misma-clave')),
        );
        expect(results.filter((r) => r.kind === 'created')).toHaveLength(1);
        expect(results.filter((r) => r.kind === 'replayed')).toHaveLength(N - 1);
        expect((await repos.requests.listByAdvisor('adv-1')).length).toBe(1);
        await fixture.dispose();
      });

      it('concurrencia: N create con claves DISTINTAS (mismo usuario y asesor) => una sola activa', async () => {
        const { repos, fixture } = await world();
        const { consent } = await repos.consents.grantShare(consentOf('u-1', 'adv-1'), T0);
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) => repos.requests.create(requestOf('u-1', 'adv-1', consent.id), `clave-${i}`)),
        );
        expect(results.filter((r) => r.kind === 'created')).toHaveLength(1);
        expect(results.filter((r) => r.kind === 'active-duplicate')).toHaveLength(N - 1);
        expect((await repos.requests.listByAdvisor('adv-1')).length).toBe(1);
        await fixture.dispose();
      });
    });

    // --------------------------------------------------------------- conexiones
    only('conexiones')('conexiones, arrendamiento y fencing', () => {
      it('get: inexistente => undefined; acquireLease sin conexión => undefined', async () => {
        const { repos, fixture } = await world();
        expect(await repos.connections.get('adv-sin-conexion')).toBeUndefined();
        expect(await repos.connections.acquireLease('adv-sin-conexion', 'A', T0, at(MIN))).toBeUndefined();
        expect((await repos.connections.get('adv-1'))?.lease).toBeNull();
        await fixture.dispose();
      });

      it('acquireLease: toma el arrendamiento con generación 1; otro dueño no puede mientras esté vigente', async () => {
        const { repos, fixture } = await world();
        const mine = await repos.connections.acquireLease('adv-1', 'A', T0, at(5 * MIN));
        expect(mine?.lease).toEqual({ owner: 'A', until: at(5 * MIN), generation: 1 });
        expect(await repos.connections.acquireLease('adv-1', 'B', at(MIN), at(6 * MIN))).toBeUndefined();
        expect((await repos.connections.get('adv-1'))?.lease).toEqual({ owner: 'A', until: at(5 * MIN), generation: 1 });
        expect(await repos.connections.acquireLease('adv-sin-conexion', 'A', T0, at(5 * MIN))).toBeUndefined();
        await fixture.dispose();
      });

      it('acquireLease: frontera exacta de vencimiento (until <= now libera; until > now ocupa)', async () => {
        const { repos, fixture } = await world();
        await repos.connections.acquireLease('adv-1', 'A', T0, at(1000));
        expect(await repos.connections.acquireLease('adv-1', 'B', at(999), at(9000))).toBeUndefined();
        const taken = await repos.connections.acquireLease('adv-1', 'B', at(1000), at(9000));
        expect(taken?.lease).toEqual({ owner: 'B', until: at(9000), generation: 2 });
        await fixture.dispose();
      });

      it('fencing: vencido => otro dueño lo retoma y el ciclo atrasado (generación vieja) queda rechazado', async () => {
        const { repos, fixture } = await world();
        const a = await repos.connections.acquireLease('adv-1', 'A', T0, at(5 * MIN));
        const b = await repos.connections.acquireLease('adv-1', 'B', at(6 * MIN), at(11 * MIN));
        expect(b?.lease?.owner).toBe('B');
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: a?.lease.generation ?? -1 }, { syncToken: 'viejo' })).toBe(false);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBeNull();
        expect(await repos.connections.commit('adv-1', { owner: 'B', generation: b?.lease.generation ?? -1 }, { syncToken: 'nuevo' })).toBe(true);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBe('nuevo');
        await fixture.dispose();
      });

      it('fencing: el MISMO propietario que readquiere recibe otra generación y la anterior ya no confirma', async () => {
        const { repos, fixture } = await world();
        const first = await repos.connections.acquireLease('adv-1', 'A', T0, at(MIN));
        const second = await repos.connections.acquireLease('adv-1', 'A', at(2 * MIN), at(7 * MIN));
        expect(first?.lease.generation).toBe(1);
        expect(second?.lease.generation).toBe(2);
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { syncToken: 'tardio' })).toBe(false);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBeNull();
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: 2 }, { syncToken: 'vigente' })).toBe(true);
        await fixture.dispose();
      });

      it('commit NO comprueba caducidad: vencido pero sin reemplazo, el titular aún confirma (decisión de diseño)', async () => {
        const { repos, fixture } = await world();
        const a = await repos.connections.acquireLease('adv-1', 'A', T0, at(MIN));
        // Mucho después de until, y nadie lo tomó: la generación sigue siendo la vigente.
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: a?.lease.generation ?? -1 }, { syncToken: 'tarde' })).toBe(true);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBe('tarde');
        await fixture.dispose();
      });

      it('commit: aplica solo los campos del parche y conserva los demás', async () => {
        const { repos, fixture } = await world();
        const lease = await repos.connections.acquireLease('adv-1', 'A', T0, at(5 * MIN));
        const ref = { owner: 'A', generation: lease?.lease.generation ?? -1 };
        expect(
          await repos.connections.commit('adv-1', ref, {
            status: 'NEEDS_REAUTH',
            syncToken: 'st-1',
            needsFullSync: true,
            lastSuccessAt: at(MIN),
            consecutiveFailures: 3,
          }),
        ).toBe(true);
        expect(await repos.connections.get('adv-1')).toMatchObject({
          status: 'NEEDS_REAUTH',
          syncToken: 'st-1',
          needsFullSync: true,
          lastSuccessAt: at(MIN),
          consecutiveFailures: 3,
          calendarId: 'calendar-of-adv-1',
          lease: { owner: 'A', generation: 1 },
        });
        expect(await repos.connections.commit('adv-1', ref, { syncToken: null })).toBe(true);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBeNull();
        expect((await repos.connections.get('adv-1'))?.status).toBe('NEEDS_REAUTH');
        expect(await repos.connections.commit('adv-1', ref, {})).toBe(true); // parche vacío: no cambia nada
        expect((await repos.connections.get('adv-1'))?.consecutiveFailures).toBe(3);
        await fixture.dispose();
      });

      it('commit sin ser titular, con otra generación o sin arrendamiento => false y no cambia nada', async () => {
        const { repos, fixture } = await world();
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { syncToken: 'x' })).toBe(false);
        await repos.connections.acquireLease('adv-1', 'A', T0, at(5 * MIN));
        expect(await repos.connections.commit('adv-1', { owner: 'B', generation: 1 }, { syncToken: 'x' })).toBe(false);
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: 2 }, { syncToken: 'x' })).toBe(false);
        expect(await repos.connections.commit('adv-1', { owner: 'A', generation: 0 }, { syncToken: 'x' })).toBe(false);
        expect(await repos.connections.commit('adv-sin-conexion', { owner: 'A', generation: 1 }, { syncToken: 'x' })).toBe(false);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBeNull();
        await fixture.dispose();
      });

      it('release: solo el titular con su generación libera; es idempotente y después commit falla', async () => {
        const { repos, fixture } = await world();
        const a = await repos.connections.acquireLease('adv-1', 'A', T0, at(5 * MIN));
        const ref = { owner: 'A', generation: a?.lease.generation ?? -1 };
        await repos.connections.release('adv-1', { owner: 'B', generation: ref.generation });
        await repos.connections.release('adv-1', { owner: 'A', generation: ref.generation + 1 });
        expect((await repos.connections.get('adv-1'))?.lease?.owner).toBe('A');
        await repos.connections.release('adv-1', ref);
        expect((await repos.connections.get('adv-1'))?.lease).toBeNull();
        await repos.connections.release('adv-1', ref); // idempotente
        expect(await repos.connections.commit('adv-1', ref, { syncToken: 'x' })).toBe(false);
        expect((await repos.connections.get('adv-1'))?.syncToken).toBeNull();
        expect((await repos.connections.acquireLease('adv-1', 'B', at(MIN), at(6 * MIN)))?.lease?.owner).toBe('B');
        await fixture.dispose();
      });

      it('la generación es monótona: sube tras liberar, tras vencer y tras readquirir; nunca se reutiliza', async () => {
        const { repos, fixture } = await world();
        const seen: number[] = [];
        const take = async (owner: string, now: Date, until: Date) => {
          const c = await repos.connections.acquireLease('adv-1', owner, now, until);
          seen.push(c?.lease.generation ?? -1);
          return c;
        };
        const c1 = await take('A', T0, at(MIN));
        await repos.connections.release('adv-1', { owner: 'A', generation: c1?.lease.generation ?? -1 }); // liberado
        await take('A', at(10), at(MIN)); // tras liberar
        await take('B', at(2 * MIN), at(3 * MIN)); // tras vencer
        const last = await take('A', at(4 * MIN), at(5 * MIN)); // tras vencer otra vez
        await repos.connections.release('adv-1', { owner: 'A', generation: last?.lease.generation ?? -1 });
        await take('C', at(6 * MIN), at(7 * MIN));
        expect(seen).toEqual([1, 2, 3, 4, 5]);
        await fixture.dispose();
      });

      it('aislamiento: el arrendamiento, la generación y los cambios de un asesor no afectan a otro', async () => {
        const { repos, fixture } = await world();
        await repos.connections.acquireLease('adv-1', 'A', T0, at(5 * MIN));
        await repos.connections.commit('adv-1', { owner: 'A', generation: 1 }, { syncToken: 'solo-1' });
        expect((await repos.connections.get('adv-2'))?.syncToken).toBeNull();
        expect((await repos.connections.get('adv-2'))?.lease).toBeNull();
        expect((await repos.connections.acquireLease('adv-2', 'B', T0, at(5 * MIN)))?.lease).toEqual({ owner: 'B', until: at(5 * MIN), generation: 1 });
        await fixture.dispose();
      });

      it('concurrencia: N acquireLease con dueños distintos => exactamente uno gana (generación 1)', async () => {
        const { repos, fixture } = await world();
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) => repos.connections.acquireLease('adv-1', `owner-${i}`, T0, at(5 * MIN))),
        );
        const winners = results.filter((r) => r !== undefined);
        expect(winners).toHaveLength(1);
        expect(winners[0]?.lease.generation).toBe(1);
        expect((await repos.connections.get('adv-1'))?.lease?.owner).toBe(winners[0]?.lease.owner);
        await fixture.dispose();
      });

      it('concurrencia: tras un cambio de titular, solo el nuevo puede confirmar', async () => {
        const { repos, fixture } = await world();
        const a = await repos.connections.acquireLease('adv-1', 'A', T0, at(MIN));
        const b = await repos.connections.acquireLease('adv-1', 'B', at(2 * MIN), at(7 * MIN));
        const refA = { owner: 'A', generation: a?.lease.generation ?? -1 };
        const refB = { owner: 'B', generation: b?.lease.generation ?? -1 };
        const commits = await Promise.all([
          repos.connections.commit('adv-1', refA, { consecutiveFailures: 1 }),
          repos.connections.commit('adv-1', refB, { consecutiveFailures: 2 }),
          repos.connections.commit('adv-1', refA, { consecutiveFailures: 3 }),
        ]);
        expect(commits).toEqual([false, true, false]);
        expect((await repos.connections.get('adv-1'))?.consecutiveFailures).toBe(2);
        await fixture.dispose();
      });
    });

    // ------------------------------------------------------------------- tokens
    only('bookingTokens')('bookingTokens', () => {
      it('issue + findByHash: acotada al asesor; devuelve el estado guardado', async () => {
        const { repos, fixture, newRequest } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const t = tokenOf(r.id, 'u-1', 'adv-1');
        await repos.bookingTokens.issue(t, T0);
        expect(await repos.bookingTokens.findByHash('adv-1', t.hash)).toEqual(t);
        expect(await repos.bookingTokens.findByHash('adv-2', t.hash)).toBeUndefined();
        expect(await repos.bookingTokens.findByHash('adv-1', 'otro-hash')).toBeUndefined();
        await fixture.dispose();
      });

      it('issue: reemitir para la misma solicitud revoca el anterior (REISSUED) y no toca otras solicitudes', async () => {
        const { repos, fixture, newRequest } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        const r2 = await newRequest('u-2', 'adv-1');
        const a = tokenOf(r1.id, 'u-1', 'adv-1');
        const other = tokenOf(r2.id, 'u-2', 'adv-1');
        const b = tokenOf(r1.id, 'u-1', 'adv-1');
        await repos.bookingTokens.issue(a, T0);
        await repos.bookingTokens.issue(other, T0);
        await repos.bookingTokens.issue(b, at(MIN));
        expect(await repos.bookingTokens.findByHash('adv-1', a.hash)).toMatchObject({ status: 'REVOKED', revokedReason: 'REISSUED' });
        expect((await repos.bookingTokens.findByHash('adv-1', b.hash))?.status).toBe('ACTIVE');
        expect((await repos.bookingTokens.findByHash('adv-1', other.hash))?.status).toBe('ACTIVE');
        await fixture.dispose();
      });

      it('concurrencia: N issue para la misma solicitud => queda exactamente un token vigente', async () => {
        const { repos, fixture, newRequest } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const tokens = Array.from({ length: N }, () => tokenOf(r.id, 'u-1', 'adv-1'));
        await Promise.all(tokens.map((t) => repos.bookingTokens.issue(t, T0)));
        let vigentes = 0;
        for (const t of tokens) {
          const stored = await repos.bookingTokens.findByHash('adv-1', t.hash);
          if (stored && stored.status !== 'REVOKED') vigentes++;
        }
        expect(vigentes).toBe(1);
        await fixture.dispose();
      });

      it('markLinked: ACTIVE => LINKED con linkedAt; repetir no cambia; un revocado no se vincula', async () => {
        const { repos, fixture, newRequest } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const t = tokenOf(r.id, 'u-1', 'adv-1');
        await repos.bookingTokens.issue(t, T0);
        await repos.bookingTokens.markLinked(t.id, at(MIN));
        await repos.bookingTokens.markLinked(t.id, at(9 * MIN));
        expect(await repos.bookingTokens.findByHash('adv-1', t.hash)).toMatchObject({ status: 'LINKED', linkedAt: at(MIN) });
        await repos.bookingTokens.markLinked('no-existe', at(MIN)); // no falla

        const r2 = await newRequest('u-2', 'adv-1');
        const revoked = tokenOf(r2.id, 'u-2', 'adv-1');
        await repos.bookingTokens.issue(revoked, T0);
        await repos.bookingTokens.revokeByUserAndAdvisor('u-2', 'adv-1', 'CONSENT_REVOKED');
        await repos.bookingTokens.markLinked(revoked.id, at(MIN));
        expect((await repos.bookingTokens.findByHash('adv-1', revoked.hash))?.status).toBe('REVOKED');
        await fixture.dispose();
      });

      it('revokeByUserAndAdvisor: revoca ACTIVE y LINKED de ese par; no toca otros; idempotente y conserva el motivo', async () => {
        const { repos, fixture, newRequest } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        const r2 = await newRequest('u-1', 'adv-2');
        const r3 = await newRequest('u-2', 'adv-1');
        const active = tokenOf(r1.id, 'u-1', 'adv-1');
        const linked = tokenOf(r1.id, 'u-1', 'adv-1'); // reemitir revoca `active`; este queda vigente
        const otherAdvisor = tokenOf(r2.id, 'u-1', 'adv-2');
        const otherUser = tokenOf(r3.id, 'u-2', 'adv-1');
        await repos.bookingTokens.issue(active, T0);
        await repos.bookingTokens.issue(linked, T0);
        await repos.bookingTokens.markLinked(linked.id, at(MIN));
        await repos.bookingTokens.issue(otherAdvisor, T0);
        await repos.bookingTokens.issue(otherUser, T0);

        await repos.bookingTokens.revokeByUserAndAdvisor('u-1', 'adv-1', 'CONSENT_REVOKED');
        await repos.bookingTokens.revokeByUserAndAdvisor('u-1', 'adv-1', 'REISSUED'); // no reescribe el motivo
        expect(await repos.bookingTokens.findByHash('adv-1', linked.hash)).toMatchObject({ status: 'REVOKED', revokedReason: 'CONSENT_REVOKED' });
        expect((await repos.bookingTokens.findByHash('adv-2', otherAdvisor.hash))?.status).toBe('ACTIVE');
        expect((await repos.bookingTokens.findByHash('adv-1', otherUser.hash))?.status).toBe('ACTIVE');
        await fixture.dispose();
      });

      it('countUsableByKeyId: solo ACTIVE no caducados, por keyId; un caducado o vinculado no cuenta', async () => {
        const { repos, fixture, newRequest } = await world();
        const reqs = await Promise.all(['u-1', 'u-2', 'u-3', 'u-4', 'u-5'].map((u) => newRequest(u, 'adv-1')));
        const [r1, r2, r3, r4, r5] = reqs as [ConsultationRequest, ConsultationRequest, ConsultationRequest, ConsultationRequest, ConsultationRequest];
        await repos.bookingTokens.issue(tokenOf(r1.id, 'u-1', 'adv-1', { keyId: 'k1' }), T0);
        await repos.bookingTokens.issue(tokenOf(r2.id, 'u-2', 'adv-1', { keyId: 'k2' }), T0);
        await repos.bookingTokens.issue(tokenOf(r3.id, 'u-3', 'adv-1', { keyId: 'k2' }), T0);
        await repos.bookingTokens.issue(tokenOf(r4.id, 'u-4', 'adv-1', { keyId: 'k1', expiresAt: at(MIN) }), T0);
        const linked = tokenOf(r5.id, 'u-5', 'adv-1', { keyId: 'k1' });
        await repos.bookingTokens.issue(linked, T0);
        await repos.bookingTokens.markLinked(linked.id, T0);
        expect(await repos.bookingTokens.countUsableByKeyId(at(2 * MIN))).toEqual({ k1: 1, k2: 2 });
        expect(await repos.bookingTokens.countUsableByKeyId(at(0))).toEqual({ k1: 2, k2: 2 });
        await fixture.dispose();
      });

      it('sin tokens heredados (PostgreSQL): backfillLegacyKeyId no cambia nada y devuelve 0', async () => {
        const { repos, fixture } = await world();
        if (fixture.supportsLegacyTokens) return; // la memoria lo cubre en el caso siguiente
        expect(await repos.bookingTokens.backfillLegacyKeyId('k1')).toBe(0);
        await fixture.dispose();
      });

      it('heredados sin keyId: cuentan como k1; backfill los asigna, es idempotente y verificable', async () => {
        const { repos, fixture, newRequest } = await world();
        if (!fixture.supportsLegacyTokens) return; // PostgreSQL: key_id NOT NULL
        const r1 = await newRequest('u-1', 'adv-1');
        const r2 = await newRequest('u-2', 'adv-1');
        const legacy = tokenOf(r1.id, 'u-1', 'adv-1');
        await fixture.seedLegacyToken(legacy);
        const modern = tokenOf(r2.id, 'u-2', 'adv-1', { keyId: 'k2' });
        await repos.bookingTokens.issue(modern, T0);

        expect((await repos.bookingTokens.findByHash('adv-1', legacy.hash))?.keyId).toBeUndefined();
        expect(await repos.bookingTokens.countUsableByKeyId(T0)).toEqual({ k1: 1, k2: 1 });

        expect(await repos.bookingTokens.backfillLegacyKeyId('k1')).toBe(1);
        expect(await repos.bookingTokens.backfillLegacyKeyId('k1')).toBe(0);
        expect((await repos.bookingTokens.findByHash('adv-1', legacy.hash))?.keyId).toBe('k1');
        expect((await repos.bookingTokens.findByHash('adv-1', modern.hash))?.keyId).toBe('k2'); // no toca los que ya tienen
        expect(await repos.bookingTokens.countUsableByKeyId(T0)).toEqual({ k1: 1, k2: 1 });
        await fixture.dispose();
      });
    });

    // -------------------------------------------------------------------- citas
    only('appointments')('appointments', () => {
      const invariant = async (promise: Promise<unknown>): Promise<Error> => {
        const error = await promise.then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(AppointmentInvariantError);
        return error as Error;
      };

      it('save: mismo id con OTRA pareja => conflict y la cita original no se sobrescribe', async () => {
        const { repos, fixture } = await world();
        const a = unmatchedOf('adv-1', { providerBookingId: 'ev-original' });
        expect(await repos.appointments.save(a, null)).toBe('saved');
        const intruder = unmatchedOf('adv-1', { id: a.id, providerBookingId: 'ev-otra-pareja' });
        expect(await repos.appointments.save(intruder, null)).toBe('conflict');
        expect(await repos.appointments.save({ ...intruder, advisorId: 'adv-2' }, null)).toBe('conflict'); // otro asesor, mismo id
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', 'ev-original')).toEqual(a);
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', 'ev-otra-pareja')).toBeUndefined();
        expect(await repos.appointments.getByProviderId('adv-2', 'GOOGLE_CALENDAR', 'ev-otra-pareja')).toBeUndefined();
        await fixture.dispose();
      });

      it('save: conflict precede a duplicate-active (misma pareja Y otra cita activa para la solicitud)', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const first = await newLinked(r);
        expect(await repos.appointments.save(first, null)).toBe('saved');
        const clash = await newLinked(r, { providerBookingId: first.providerBookingId }); // misma pareja que `first`
        expect(await repos.appointments.save(clash, null)).toBe('conflict');
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', first.providerBookingId)).toEqual(first);
        await fixture.dispose();
      });

      it('save: una actualización que crearía una segunda cita activa => duplicate-active y no cambia nada', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const active = await newLinked(r);
        const cancelled = await newLinked(r, { bookingStatus: 'CANCELLED' });
        expect(await repos.appointments.save(active, null)).toBe('saved');
        expect(await repos.appointments.save(cancelled, null)).toBe('saved');
        const revived: Appointment = { ...cancelled, version: 2, bookingStatus: 'BOOKED' };
        expect(await repos.appointments.save(revived, 1)).toBe('duplicate-active');
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', cancelled.providerBookingId)).toEqual(cancelled);
        await fixture.dispose();
      });

      it('save: la versión nueva se guarda tal como llega (no se exige expectedVersion + 1)', async () => {
        const { repos, fixture } = await world();
        const a = unmatchedOf('adv-1');
        await repos.appointments.save(a, null);
        expect(await repos.appointments.save({ ...a, version: 7 }, 1)).toBe('saved');
        expect((await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', a.providerBookingId))?.version).toBe(7);
        await fixture.dispose();
      });

      it('save: LINKED con solicitud o token inexistentes, de otro asesor o ajenos entre sí => AppointmentInvariantError sin datos', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        const r2 = await newRequest('u-2', 'adv-2');
        const good = await newLinked(r1);
        const tokenOtherAdvisor = (await newLinked(r2)).tokenId;
        const tokenOtherRequest = (await newLinked(await newRequest('u-3', 'adv-1'))).tokenId;
        const centinela = 'CENTINELA-id-privado';
        const bad: LinkedAppointment[] = [
          { ...good, requestId: centinela }, // solicitud inexistente
          { ...good, tokenId: centinela }, // token inexistente
          { ...good, requestId: r2.id, tokenId: tokenOtherAdvisor }, // solicitud y token de OTRO asesor
          { ...good, tokenId: tokenOtherAdvisor }, // token de otro asesor
          { ...good, tokenId: tokenOtherRequest }, // token de otra solicitud (mismo asesor)
        ];
        for (const candidate of bad) {
          const error = await invariant(repos.appointments.save(candidate, null));
          expect(JSON.stringify([error.message, error.name])).not.toContain(centinela);
          expect(error.message).not.toContain(r1.id);
        }
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', good.providerBookingId)).toBeUndefined();
        expect(await repos.appointments.save(good, null)).toBe('saved'); // nada quedó a medias
        await fixture.dispose();
      });

      it('save: una actualización no puede cambiar el tipo de enlace, la solicitud ni el token (identidad inmutable)', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        const r2 = await newRequest('u-2', 'adv-1');
        const a = await newLinked(r1);
        const other = await newLinked(r2);
        await repos.appointments.save(a, null);
        await invariant(repos.appointments.save({ ...a, version: 2, requestId: r2.id, tokenId: other.tokenId }, 1));
        await invariant(repos.appointments.save({ ...a, version: 2, tokenId: other.tokenId }, 1));
        await invariant(repos.appointments.save({ ...a, version: 2, requestId: r2.id }, 1));
        const asUnmatched = unmatchedOf('adv-1', { id: a.id, providerBookingId: a.providerBookingId, version: 2 });
        await invariant(repos.appointments.save(asUnmatched, 1));
        const u = unmatchedOf('adv-1');
        await repos.appointments.save(u, null);
        await invariant(repos.appointments.save({ ...(await newLinked(r2)), id: u.id, providerBookingId: u.providerBookingId, version: 2 }, 1));
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', a.providerBookingId)).toEqual(a);
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', u.providerBookingId)).toEqual(u);
        await fixture.dispose();
      });

      it('save: con versión obsoleta gana conflict aunque la identidad cambie (carrera legítima, no error)', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r1 = await newRequest('u-1', 'adv-1');
        const r2 = await newRequest('u-2', 'adv-1');
        const a = await newLinked(r1);
        const other = await newLinked(r2);
        await repos.appointments.save(a, null);
        expect(await repos.appointments.save({ ...a, version: 3, requestId: r2.id, tokenId: other.tokenId }, 2)).toBe('conflict');
        await fixture.dispose();
      });

      it('concurrencia: N actualizaciones con la misma versión esperada => una saved, el resto conflict', async () => {
        const { repos, fixture } = await world();
        const a = unmatchedOf('adv-1');
        await repos.appointments.save(a, null);
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) => repos.appointments.save({ ...a, version: 2, providerEtag: `"e${i}"` }, 1)),
        );
        expect(results.filter((x) => x === 'saved')).toHaveLength(1);
        expect(results.filter((x) => x === 'conflict')).toHaveLength(N - 1);
        await fixture.dispose();
      });

      it('listUpcomingActive: estricto (start > from) y ordenada por inicio y luego id, ascendente', async () => {
        const { repos, fixture } = await world();
        const early = unmatchedOf('adv-1', { id: 'z-late-id', startAtUTC: at(2 * 60 * MIN) });
        const tieA = unmatchedOf('adv-1', { id: 'a-tie', startAtUTC: at(3 * 60 * MIN) });
        const tieB = unmatchedOf('adv-1', { id: 'b-tie', startAtUTC: at(3 * 60 * MIN) });
        const exactlyFrom = unmatchedOf('adv-1', { id: 'exacta', startAtUTC: at(60 * MIN) });
        for (const a of [tieB, early, exactlyFrom, tieA]) await repos.appointments.save(a, null);
        const ids = (await repos.appointments.listUpcomingActive('adv-1', at(60 * MIN))).map((a) => a.id);
        expect(ids).toEqual(['z-late-id', 'a-tie', 'b-tie']);
        await fixture.dispose();
      });

            it('lo devuelto es una copia: modificarlo no altera lo almacenado', async () => {
        const { repos, fixture } = await world();
        const a = await repos.advisors.get('adv-1');
        if (!a) throw new Error('falta');
        a.status = 'INACTIVE';
        expect((await repos.advisors.get('adv-1'))?.status).toBe('ACTIVE');
        await fixture.dispose();
      });

      it('save: inserta; repetir la misma pareja (asesor, proveedor, id) => conflict', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const a = await newLinked(r);
        expect(await repos.appointments.save(a, null)).toBe('saved');
        expect(await repos.appointments.save({ ...a, id: uid('appt') }, null)).toBe('conflict');
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', a.providerBookingId)).toEqual(a);
        await fixture.dispose();
      });

      it('save: actualizar exige la versión esperada; versión distinta o cita inexistente => conflict', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const a = await newLinked(r);
        await repos.appointments.save(a, null);
        const v2: Appointment = { ...a, version: 2, bookingStatus: 'CANCELLED' };
        expect(await repos.appointments.save(v2, 1)).toBe('saved');
        expect(await repos.appointments.save({ ...v2, version: 3 }, 1)).toBe('conflict'); // versión vieja
        expect(await repos.appointments.save({ ...a, id: uid('appt'), providerBookingId: uid('ev'), version: 2 }, 1)).toBe('conflict');
        const stored = await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', a.providerBookingId);
        expect(stored).toMatchObject({ version: 2, bookingStatus: 'CANCELLED' });
        await fixture.dispose();
      });

      it('getByProviderId: acotada por asesor y por proveedor', async () => {
        const { repos, fixture } = await world();
        const a = unmatchedOf('adv-1');
        await repos.appointments.save(a, null);
        expect(await repos.appointments.getByProviderId('adv-2', 'GOOGLE_CALENDAR', a.providerBookingId)).toBeUndefined();
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', 'otro')).toBeUndefined();
        await fixture.dispose();
      });

      it('un mismo providerBookingId puede existir en dos asesores distintos', async () => {
        const { repos, fixture } = await world();
        const shared = 'ev-compartido';
        expect(await repos.appointments.save(unmatchedOf('adv-1', { providerBookingId: shared }), null)).toBe('saved');
        expect(await repos.appointments.save(unmatchedOf('adv-2', { providerBookingId: shared }), null)).toBe('saved');
        await fixture.dispose();
      });

      it('una cita UNMATCHED no ocupa la solicitud: findActiveLinkedByRequest solo ve LINKED y BOOKED', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        await repos.appointments.save(unmatchedOf('adv-1'), null);
        expect(await repos.appointments.findActiveLinkedByRequest(r.id)).toBeUndefined();
        const linked = await newLinked(r);
        await repos.appointments.save(linked, null);
        expect((await repos.appointments.findActiveLinkedByRequest(r.id))?.id).toBe(linked.id);
        await repos.appointments.save({ ...linked, version: 2, bookingStatus: 'CANCELLED' }, 1);
        expect(await repos.appointments.findActiveLinkedByRequest(r.id)).toBeUndefined();
        await fixture.dispose();
      });

      it('duplicate-active: una segunda LINKED y BOOKED para la solicitud; se permite si la primera se canceló', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const first = await newLinked(r);
        expect(await repos.appointments.save(first, null)).toBe('saved');
        const second = await newLinked(r);
        expect(await repos.appointments.save(second, null)).toBe('duplicate-active');
        expect(await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', second.providerBookingId)).toBeUndefined();
        // actualizar la propia cita no cuenta como duplicado de sí misma
        expect(await repos.appointments.save({ ...first, version: 2, startAtUTC: at(48 * 60 * MIN), endAtUTC: at(48 * 60 * MIN + 30 * MIN) }, 1)).toBe('saved');
        await repos.appointments.save({ ...first, version: 3, bookingStatus: 'CANCELLED' }, 2);
        expect(await repos.appointments.save(second, null)).toBe('saved');
        await fixture.dispose();
      });

      it('concurrencia: N citas LINKED y BOOKED para la misma solicitud => exactamente una se guarda', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const candidates = [];
        for (let i = 0; i < N; i++) candidates.push(await newLinked(r));
        const results = await Promise.all(candidates.map((c) => repos.appointments.save(c, null)));
        expect(results.filter((x) => x === 'saved')).toHaveLength(1);
        expect(results.filter((x) => x === 'duplicate-active')).toHaveLength(N - 1);
        await fixture.dispose();
      });

      it('concurrencia: N inserciones de la misma pareja (asesor, proveedor, id) => una saved, el resto conflict', async () => {
        const { repos, fixture } = await world();
        const results = await Promise.all(
          Array.from({ length: N }, () => repos.appointments.save(unmatchedOf('adv-1', { providerBookingId: 'ev-mismo' }), null)),
        );
        expect(results.filter((x) => x === 'saved')).toHaveLength(1);
        expect(results.filter((x) => x === 'conflict')).toHaveLength(N - 1);
        await fixture.dispose();
      });

      it('concurrencia: N actualizaciones con la misma versión esperada => exactamente una gana', async () => {
        const { repos, fixture } = await world();
        const a = unmatchedOf('adv-1');
        await repos.appointments.save(a, null);
        const results = await Promise.all(
          Array.from({ length: N }, (_, i) => repos.appointments.save({ ...a, version: 2, timezone: `Zona/${i}` }, 1)),
        );
        expect(results.filter((x) => x === 'saved')).toHaveLength(1);
        expect(results.filter((x) => x === 'conflict')).toHaveLength(N - 1);
        await fixture.dispose();
      });

      it('listByAdvisor: orden (inicio desc, id desc), paginación sin huecos ni repetidos y aislada por asesor', async () => {
        const { repos, fixture } = await world();
        const starts = [3, 1, 2, 2, 5, 4, 2]; // varios con el mismo inicio: desempata el id
        const mine: UnmatchedAppointment[] = starts.map((d, i) =>
          unmatchedOf('adv-1', { id: `a-${String(i).padStart(2, '0')}`, startAtUTC: at(d * 60 * MIN), endAtUTC: at(d * 60 * MIN + MIN) }),
        );
        for (const a of mine) await repos.appointments.save(a, null);
        await repos.appointments.save(unmatchedOf('adv-2', { id: 'z-ajena', startAtUTC: at(9 * 60 * MIN) }), null);

        const expected = [...mine]
          .sort((a, b) => b.startAtUTC.getTime() - a.startAtUTC.getTime() || (a.id < b.id ? 1 : -1))
          .map((a) => a.id);

        const seen: string[] = [];
        let after: { startAtMs: number; id: string } | null = null;
        for (let guard = 0; guard < 20; guard++) {
          const page = await repos.appointments.listByAdvisor('adv-1', { after, limit: 3 });
          expect(page.length).toBeLessThanOrEqual(3);
          if (page.length === 0) break;
          seen.push(...page.map((a) => a.id));
          const last = page[page.length - 1] as Appointment;
          after = { startAtMs: last.startAtUTC.getTime(), id: last.id };
        }
        expect(seen).toEqual(expected);
        expect(seen).not.toContain('z-ajena');
        expect((await repos.appointments.listByAdvisor('adv-sin-citas', { after: null, limit: 5 }))).toEqual([]);
        await fixture.dispose();
      });

      it('listUpcomingActive: solo futuras y no canceladas, de cualquier vínculo; aislada por asesor', async () => {
        const { repos, fixture, newRequest, newLinked } = await world();
        const r = await newRequest('u-1', 'adv-1');
        const future = unmatchedOf('adv-1', { startAtUTC: at(10 * 60 * MIN) });
        const past = unmatchedOf('adv-1', { startAtUTC: at(-10 * 60 * MIN), endAtUTC: at(-10 * 60 * MIN + MIN) });
        const cancelled = unmatchedOf('adv-1', { startAtUTC: at(11 * 60 * MIN), providerStatus: 'CANCELLED' });
        const linked = await newLinked(r, { startAtUTC: at(12 * 60 * MIN) });
        // La solicitud y el token de `linkedCancelled` deben existir (clave foránea): se crean de verdad.
        const rc = await newRequest('u-2', 'adv-1');
        const linkedCancelled = await newLinked(rc, { startAtUTC: at(13 * 60 * MIN), bookingStatus: 'CANCELLED' });
        const other = unmatchedOf('adv-2', { startAtUTC: at(10 * 60 * MIN) });
        for (const a of [future, past, cancelled, linked, linkedCancelled, other]) {
          await repos.appointments.save(a, null);
        }
        const ids = (await repos.appointments.listUpcomingActive('adv-1', T0)).map((a) => a.id).sort();
        expect(ids).toEqual([future.id, linked.id].sort());
        await fixture.dispose();
      });

      it('lo devuelto es una copia: modificarlo no altera lo almacenado', async () => {
        const { repos, fixture } = await world();
        const a = unmatchedOf('adv-1');
        await repos.appointments.save(a, null);
        const got = await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', a.providerBookingId);
        if (!got || got.link !== 'UNMATCHED') throw new Error('falta');
        got.reason = 'AMBIGUOUS';
        expect((await repos.appointments.getByProviderId('adv-1', 'GOOGLE_CALENDAR', a.providerBookingId))).toMatchObject({ reason: 'NO_CODE' });
        await fixture.dispose();
      });
    });

    // --------------------------------------------------------------- cobertura
    it('cobertura: el contrato ejerció todos los métodos de todas las interfaces', () => {
      const wanted = [...groups].map((g) => GROUP_METHODS[g]);
      const missing = CONTRACT_METHODS.filter((m) => wanted.some((p) => m.startsWith(p)) && !called.has(m));
      expect(missing).toEqual([]);
    });
  });
}
