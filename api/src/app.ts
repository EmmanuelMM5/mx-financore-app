import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import { assertCanReadRequest } from './domain/access.js';
import {
  DEFAULT_CONNECTION_LIMITS,
  loadAdvisorForBookingConfig,
  replaceBookingConfig,
  toBookingConfigResponse,
  toClientBookingView,
  type ConnectionLimits,
} from './domain/booking-config.js';
import { listAdvisorAppointments, toConnectionResponse } from './domain/appointments.js';
import { issueBookingToken, type BookingTokenSettings } from './domain/booking-token.js';
import { consentStatusFor, grantConsent, revokeConsent, toConsentResponse } from './domain/consents.js';
import { createConsultationRequest } from './domain/requests.js';
import type { CalendarProvider } from './providers/calendar.js';
import { AppointmentInvariantError, ConsentInvariantError, type Repositories } from './repositories.js';
import { isUnavailableCode, PersistenceError } from './repositories/postgres/executor.js';
import { authenticate, requireAdvisor, type TokenVerifier } from './shared/auth.js';
import type { Clock } from './shared/clock.js';
import { AppError, invalidRequest, notFound, RETRY_AFTER_SECONDS, serviceUnavailable } from './shared/errors.js';
import { MAX_ID_LENGTH, OPAQUE_ID_PATTERN } from './shared/ids.js';

export interface AppDeps {
  repos: Repositories;
  clock: Clock;
  verifier: TokenVerifier;
  calendar: CalendarProvider;
  /** Emisión de códigos de reserva. Sin hmacKey la emisión queda desactivada (503). */
  bookingTokens?: BookingTokenSettings;
  /** Umbrales de la conexión con el calendario para ofrecer reservas. Valores por omisión: 24 h y 60 min. */
  connectionLimits?: ConnectionLimits;
  /** Destino de logs. Sin él no se registra nada (pruebas). main.ts pasa la salida estándar. */
  logStream?: { write(line: string): void };
}

const PROBLEM = 'application/problem+json';

/**
 * Política de logs (docs/ARCHITECTURE.md §8.1): solo método, patrón de ruta (nunca la URL real ni
 * la query), código y duración. Sin cabeceras, cuerpos ni direcciones remotas. Los errores 5xx se
 * registran por nombre de clase: el mensaje puede contener datos del usuario.
 */
function buildLoggerOptions(stream: { write(line: string): void }) {
  return {
    level: 'info',
    stream,
    redact: { paths: ['req.headers', 'res.headers'], remove: true },
    serializers: {
      req: (req: { method: string; routeOptions?: { url?: string } }) => ({
        method: req.method,
        route: req.routeOptions?.url ?? 'unmatched',
      }),
      res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
    },
  };
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { repos, clock, verifier, calendar } = deps;
  const limits = deps.connectionLimits ?? DEFAULT_CONNECTION_LIMITS;
  const app = Fastify({
    logger: deps.logStream ? buildLoggerOptions(deps.logStream) : false,
    // Un id más largo que esto nunca es válido; el router lo rechaza sin ejecutar handlers.
    routerOptions: { maxParamLength: MAX_ID_LENGTH },
    // Errores del propio Fastify (URL mal formada, parámetro demasiado largo) traen la ruta en el
    // mensaje: se sustituyen por un Problem genérico.
    frameworkErrors: (_error, _request, reply) =>
      // El tipo de `reply` aquí es el de la instancia aún sin rutas; se estrecha al genérico.
      (reply as unknown as FastifyReply)
        .status(400)
        .type(PROBLEM)
        .send(invalidRequest('Solicitud malformada.').toProblem()),
  });

  // Los ids de ruta tienen forma fija. Se valida antes de cualquier handler y sin repetir el valor.
  app.addHook('preValidation', async (request) => {
    const id = (request.params as { id?: unknown } | undefined)?.id;
    if (id !== undefined && (typeof id !== 'string' || !OPAQUE_ID_PATTERN.test(id))) {
      throw invalidRequest('Identificador de recurso inválido.');
    }
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).type(PROBLEM).send(notFound('Ruta no encontrada.').toProblem()),
  );

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).type(PROBLEM).send(error.toProblem());
    }
    // Errores de validación/parseo de Fastify llevan statusCode 4xx; el resto es interno.
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.status(400).type(PROBLEM).send(invalidRequest('Solicitud malformada.').toProblem());
    }
    // Persistencia no disponible (conexión, saturación, tiempo agotado): 503 transitorio con Retry-After.
    // El SQLSTATE solo va al log interno; el cliente recibe un Problem Details genérico.
    if (error instanceof PersistenceError && isUnavailableCode(error.code)) {
      request.log.error({ errorName: error.name, sqlState: error.code }, 'persistence unavailable');
      return reply
        .status(503)
        .header('retry-after', String(RETRY_AFTER_SECONDS))
        .type(PROBLEM)
        .send(serviceUnavailable().toProblem());
    }
    // Integridad (23xxx), invariantes del repositorio y todo lo demás: 500 sanitizado. Son defectos, no
    // errores del cliente. Sin mensaje ni pila: podrían contener datos del usuario.
    if (error instanceof PersistenceError) {
      request.log.error({ errorName: error.name, sqlState: error.code }, 'internal error');
    } else if (error instanceof ConsentInvariantError || error instanceof AppointmentInvariantError) {
      request.log.error({ errorName: error.name }, 'internal error');
    } else {
      request.log.error({ errorName: error instanceof Error ? error.name : 'unknown' }, 'internal error');
    }
    // No se filtran detalles internos al cliente.
    return reply
      .status(500)
      .type(PROBLEM)
      .send({ type: 'https://financore.mx/problems/internal', title: 'Error interno', status: 500 });
  });

  app.get('/health', async () => ({ status: 'ok' }));

  // Enlace de reservas del asesor: solo lo ve el propio asesor o un usuario con consentimiento vigente.
  app.get<{ Params: { id: string } }>('/v1/advisors/:id/booking', async (request) => {
    const auth = await authenticate(verifier, request);
    const advisor = await repos.advisors.get(request.params.id);
    if (!advisor) throw notFound();

    if (auth.role === 'advisor') {
      // Un asesor ajeno recibe el mismo 404 que un id inexistente: no se revela que el asesor existe.
      if (auth.advisorId !== advisor.id) throw notFound();
    } else {
      const allowed = await repos.consents.findActiveShare(auth.userId, advisor.id, clock.now());
      if (!allowed) throw notFound();
    }
    return toClientBookingView(advisor, calendar, await repos.connections.get(advisor.id), clock.now(), limits);
  });

  // Configuración de reservas: propietario o PLATFORM_ADMIN. Nunca expone datos financieros.
  app.get<{ Params: { id: string } }>('/v1/advisors/:id/booking-config', async (request) => {
    const auth = await authenticate(verifier, request);
    const advisor = await loadAdvisorForBookingConfig(repos, auth, request.params.id);
    if (!advisor.bookingConfig) throw notFound('El asesor aún no tiene configuración de reservas.');
    return toBookingConfigResponse(advisor.bookingConfig);
  });

  app.put<{ Params: { id: string } }>('/v1/advisors/:id/booking-config', async (request) => {
    const auth = await authenticate(verifier, request);
    return toBookingConfigResponse(await replaceBookingConfig(repos, clock, auth, request.params.id, request.body));
  });

  // Estado de la conexión con el calendario: propietario o PLATFORM_ADMIN. Sin credenciales.
  app.get<{ Params: { id: string } }>('/v1/advisors/:id/calendar-connection', async (request) => {
    const auth = await authenticate(verifier, request);
    await loadAdvisorForBookingConfig(repos, auth, request.params.id);
    const connection = await repos.connections.get(request.params.id);
    if (!connection) throw notFound('El asesor aún no tiene una conexión con su calendario.');
    return toConnectionResponse(connection);
  });

  // Citas del propio asesor, con paginación por cursor opaco.
  app.get('/v1/advisor/appointments', async (request) => {
    const auth = await authenticate(verifier, request);
    return listAdvisorAppointments(repos, auth, request.query as { cursor?: unknown; limit?: unknown });
  });

  // Código de reserva para una solicitud propia. Se muestra una sola vez; nunca se guarda en claro.
  app.post<{ Params: { id: string } }>('/v1/consultation-requests/:id/booking-token', async (request, reply) => {
    const auth = await authenticate(verifier, request);
    const issued = await issueBookingToken(repos, clock, deps.bookingTokens ?? { keyring: null, ttlMs: 0 }, limits, auth, request.params.id);
    return reply.status(201).header('cache-control', 'no-store').send(issued);
  });

  // Consentimientos. El usuario sale del token, nunca del cuerpo.
  app.post('/v1/consents', async (request, reply) => {
    const auth = await authenticate(verifier, request);
    const { consent, created } = await grantConsent(repos, clock, auth, request.body);
    return reply.status(created ? 201 : 200).send(toConsentResponse(consent));
  });

  app.post<{ Params: { id: string } }>('/v1/consents/:id/revoke', async (request) => {
    const auth = await authenticate(verifier, request);
    return toConsentResponse(await revokeConsent(repos, clock, auth, request.params.id));
  });

  app.post<{ Body: { advisorId?: string; consentId?: string; source?: string } }>(
    '/v1/consultation-requests',
    async (request, reply) => {
      const auth = await authenticate(verifier, request);
      const key = request.headers['idempotency-key'];
      const { advisorId, consentId, source } = request.body ?? {};
      if (typeof key !== 'string' || !advisorId || !consentId) {
        throw invalidRequest('Se requieren Idempotency-Key, advisorId y consentId.');
      }
      const { request: created, created: isNew } = await createConsultationRequest(repos, clock, {
        userId: auth.userId,
        advisorId,
        consentId,
        source: source ?? 'public',
        idempotencyKey: key,
      });
      return reply.status(isNew ? 201 : 200).send({ id: created.id, folio: created.opaqueFolio, status: created.status });
    },
  );

  app.get('/v1/advisor/prospects', async (request) => {
    const auth = requireAdvisor(await authenticate(verifier, request));
    const now = clock.now();
    const found = await repos.requests.listByAdvisor(auth.advisorId);
    const prospects = await Promise.all(
      found.map(async (r) => ({
        id: r.id,
        folio: r.opaqueFolio,
        status: r.status,
        source: r.source,
        consentStatus: await consentStatusFor(repos, r, now),
      })),
    );
    return { prospects };
  });

  app.get<{ Params: { id: string } }>('/v1/advisor/prospects/:id', async (request) => {
    const auth = requireAdvisor(await authenticate(verifier, request));
    const found = await repos.requests.get(request.params.id);
    if (!found) throw notFound();
    assertCanReadRequest(auth, found);
    return {
      id: found.id,
      folio: found.opaqueFolio,
      status: found.status,
      source: found.source,
      consentStatus: await consentStatusFor(repos, found, clock.now()),
    };
  });

  return app;
}
