import type pg from 'pg';
import type { Repositories } from '../../repositories.js';
import { PgAdvisorRepository } from './advisors.js';
import { PgConsentRepository } from './consents.js';
import { PgExecutor } from './executor.js';
import { PgConsultationRequestRepository } from './requests.js';

export { PersistenceError } from './executor.js';

/**
 * Repositorios sobre PostgreSQL (FA-03 B1.2): asesores, consentimientos y solicitudes.
 * Conexiones, tokens y citas llegan en B1.3: hasta entonces fallan de forma EXPLÍCITA, para que
 * nadie los use creyendo que persisten. `main.ts` sigue usando memoria hasta B1.4.
 */
function notImplemented(name: string): never {
  return new Proxy(
    {},
    {
      get() {
        throw new Error(`El repositorio de ${name} se implementa en B1.3.`);
      },
    },
  ) as never;
}

export function createPostgresRepositories(pool: pg.Pool): Repositories {
  const db = new PgExecutor(pool);
  return {
    advisors: new PgAdvisorRepository(db),
    consents: new PgConsentRepository(db),
    requests: new PgConsultationRequestRepository(db),
    connections: notImplemented('conexiones'),
    bookingTokens: notImplemented('tokens de reserva'),
    appointments: notImplemented('citas'),
  };
}
