import type pg from 'pg';
import type { Repositories } from '../../repositories.js';
import { PgAdvisorRepository } from './advisors.js';
import { PgAppointmentRepository } from './appointments.js';
import { PgCalendarConnectionRepository } from './connections.js';
import { PgConsentRepository } from './consents.js';
import { PgExecutor } from './executor.js';
import { PgConsultationRequestRepository } from './requests.js';
import { PgBookingTokenRepository } from './tokens.js';

export { PersistenceError } from './executor.js';

/**
 * Repositorios sobre PostgreSQL (FA-03 B1.2 y B1.3): las seis interfaces. `main.ts` sigue usando
 * memoria hasta B1.4. Todos comparten el mismo ejecutor transaccional (`PgExecutor`).
 */
export function createPostgresRepositories(pool: pg.Pool): Repositories {
  const db = new PgExecutor(pool);
  return {
    advisors: new PgAdvisorRepository(db),
    consents: new PgConsentRepository(db),
    requests: new PgConsultationRequestRepository(db),
    connections: new PgCalendarConnectionRepository(db),
    bookingTokens: new PgBookingTokenRepository(db),
    appointments: new PgAppointmentRepository(db),
  };
}
