import { afterAll, describe, expect, it } from 'vitest';
import {
  InMemoryAdvisorRepository,
  InMemoryConsentRepository,
  InMemoryConsultationRequestRepository,
} from '../src/repositories/in-memory.js';
import {
  InMemoryAppointmentRepository,
  InMemoryBookingTokenRepository,
  InMemoryCalendarConnectionRepository,
} from '../src/repositories/in-memory-sync.js';
import { createInMemoryFixture } from './contract/in-memory.fixture.js';
import { createPostgresFixture } from './contract/postgres.fixture.js';
import { DB_TESTS_CONFIGURED, dropOwnSchemas } from './db/harness.js';
import { CONTRACT_METHODS, repositoryContract } from './contract/repositories.contract.js';

// B1.0: el contrato se ejecuta contra la implementación en memoria; más abajo, también contra
// PostgreSQL 18 (financore_test) cuando se define PGPORT.
repositoryContract('en memoria', createInMemoryFixture);

// B1.2: el MISMO contrato contra PostgreSQL 18 real, solo en financore_test y con esquemas
// temporales. Únicamente los grupos de B1.2; conexiones, tokens y citas llegan en B1.3.
// Sin PGPORT se omite con aviso (npm test sigue pasando en cualquier máquina).
if (DB_TESTS_CONFIGURED) {
  repositoryContract('PostgreSQL 18 (financore_test)', createPostgresFixture, {
    // Los seis grupos: el contrato completo corre también contra PostgreSQL.
    groups: ['asesores', 'consentimientos', 'solicitudes', 'conexiones', 'bookingTokens', 'appointments'],
  });
  afterAll(dropOwnSchemas);
}

/** Métodos que solo existen para sembrar o inspeccionar en pruebas; no forman parte del contrato. */
const TEST_ONLY = new Set(['seed', 'snapshot', 'remove', 'all', 'seedLegacy', 'activeShare' /* auxiliar privado */, 'peek' /* lectura síncrona interna */, 'assertReferences' /* auxiliar privado */]);

describe('el contrato no queda desactualizado', () => {
  it('todo método público de las implementaciones está en CONTRACT_METHODS', () => {
    const repos = {
      advisors: InMemoryAdvisorRepository,
      consents: InMemoryConsentRepository,
      requests: InMemoryConsultationRequestRepository,
      connections: InMemoryCalendarConnectionRepository,
      bookingTokens: InMemoryBookingTokenRepository,
      appointments: InMemoryAppointmentRepository,
    };
    const actual: string[] = [];
    for (const [name, cls] of Object.entries(repos)) {
      for (const method of Object.getOwnPropertyNames(cls.prototype)) {
        if (method === 'constructor' || TEST_ONLY.has(method)) continue;
        if (typeof (cls.prototype as unknown as Record<string, unknown>)[method] !== 'function') continue;
        actual.push(`${name}.${method}`);
      }
    }
    expect(actual.sort()).toEqual([...CONTRACT_METHODS].sort());
  });
});
