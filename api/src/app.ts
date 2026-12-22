import Fastify, { type FastifyInstance } from 'fastify';
import { assertCanReadRequest, assertOwnAdvisor } from './domain/access.js';
import {
  loadAdvisorForBookingConfig,
  replaceBookingConfig,
  toBookingConfigResponse,
  toClientBookingView,
} from './domain/booking-config.js';
import { consentStatusFor, grantConsent, revokeConsent, toConsentResponse } from './domain/consents.js';
import { createConsultationRequest } from './domain/requests.js';
import type { CalendarProvider } from './providers/calendar.js';
import type { Repositories } from './repositories.js';
import { authenticate, requireAdvisor, type TokenVerifier } from './shared/auth.js';
import type { Clock } from './shared/clock.js';
import { AppError, invalidRequest, notFound } from './shared/errors.js';

export interface AppDeps {
  repos: Repositories;
  clock: Clock;
  verifier: TokenVerifier;
  calendar: CalendarProvider;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { repos, clock, verifier, calendar } = deps;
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
    const advisor = await repos.advisors.get(request.params.id);
    if (!advisor) throw notFound();

    if (auth.role === 'advisor') {
      assertOwnAdvisor(auth, advisor);
    } else {
      const allowed = await repos.consents.findActiveShare(auth.userId, advisor.id, clock.now());
      if (!allowed) throw notFound();
    }
    return toClientBookingView(advisor, calendar);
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
