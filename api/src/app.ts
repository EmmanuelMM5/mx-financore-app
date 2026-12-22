import Fastify, { type FastifyInstance } from 'fastify';
import { assertCanReadRequest, assertOwnAdvisor, hasActiveConsent } from './domain/access.js';
import { createConsultationRequest } from './domain/requests.js';
import type { CalendarProvider } from './providers/calendar.js';
import { authenticate, requireAdvisor, type TokenVerifier } from './shared/auth.js';
import type { Clock } from './shared/clock.js';
import { AppError, invalidRequest, notFound } from './shared/errors.js';
import type { InMemoryStore } from './store.js';

export interface AppDeps {
  store: InMemoryStore;
  clock: Clock;
  verifier: TokenVerifier;
  calendar: CalendarProvider;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { store, clock, verifier, calendar } = deps;
  const app = Fastify({ logger: false });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).type('application/problem+json').send(error.toProblem());
    }
    // Errores de validación/parseo de Fastify llevan statusCode 4xx; el resto es interno.
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      const problem = invalidRequest('Solicitud malformada.').toProblem();
      return reply.status(400).type('application/problem+json').send(problem);
    }
    // No se filtran detalles internos al cliente.
    return reply
      .status(500)
      .type('application/problem+json')
      .send({ type: 'https://financore.mx/problems/internal', title: 'Error interno', status: 500 });
  });

  app.get('/health', async () => ({ status: 'ok' }));

  // Enlace de reservas del asesor: solo lo ve el propio asesor o un usuario con consentimiento vigente.
  app.get<{ Params: { id: string } }>('/v1/advisors/:id/booking', async (request) => {
    const auth = await authenticate(verifier, request);
    const advisor = store.advisors.get(request.params.id);
    if (!advisor) throw notFound();

    if (auth.role === 'advisor') {
      assertOwnAdvisor(auth, advisor);
    } else {
      const allowed = [...store.consents.values()].some(
        (c) => c.userId === auth.userId && hasActiveConsent(c, advisor.id, clock.now()),
      );
      if (!allowed) throw notFound();
    }
    return { advisorId: advisor.id, bookingPageUrl: calendar.getBookingPage({ advisorId: advisor.id, bookingPageUrl: advisor.bookingPageUrl }) };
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
      const { request: created, created: isNew } = createConsultationRequest(store, clock, {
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
    const prospects = [...store.requests.values()]
      .filter((r) => r.advisorId === auth.advisorId)
      .map((r) => ({ id: r.id, folio: r.opaqueFolio, status: r.status, source: r.source }));
    return { prospects };
  });

  app.get<{ Params: { id: string } }>('/v1/advisor/prospects/:id', async (request) => {
    const auth = requireAdvisor(await authenticate(verifier, request));
    const found = store.requests.get(request.params.id);
    if (!found) throw notFound();
    assertCanReadRequest(auth, found);
    return { id: found.id, folio: found.opaqueFolio, status: found.status, source: found.source };
  });

  return app;
}
