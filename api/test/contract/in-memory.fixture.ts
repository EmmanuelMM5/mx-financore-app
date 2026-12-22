import { createInMemoryRepositories } from '../../src/repositories/in-memory.js';
import type { ContractFixture } from './repositories.contract.js';

/** Fixture de la implementación en memoria: cada prueba recibe repositorios nuevos y vacíos. */
export async function createInMemoryFixture(): Promise<ContractFixture> {
  const repos = createInMemoryRepositories();
  return {
    repos,
    async seedAdvisor({ id, tenantId }) {
      repos.advisors.seed({ id, tenantId, status: 'ACTIVE', bookingConfig: null, contactChannels: ['EMAIL'] });
    },
    async seedConnection(connection) {
      repos.connections.seed(connection);
    },
    supportsLegacyTokens: true,
    async seedLegacyToken(token) {
      repos.bookingTokens.seedLegacy(token);
    },
    async dispose() {},
  };
}
