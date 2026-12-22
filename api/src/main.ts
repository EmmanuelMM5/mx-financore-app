import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { MockCalendarProvider } from './providers/mocks.js';
import { createInMemoryRepositories } from './repositories/in-memory.js';
import { DevTokenVerifier } from './shared/auth.js';
import { systemClock } from './shared/clock.js';

const config = loadConfig(process.env);

// Sin datos sembrados ni tokens fijos: el servidor local solo expone /health y rechaza toda
// operación autenticada hasta que exista un verificador real (Firebase).
// El secreto del webhook no tiene valor por omisión: sin él, los webhooks quedan desactivados.
const app = buildApp({
  repos: createInMemoryRepositories(),
  clock: systemClock,
  verifier: new DevTokenVerifier({}),
  calendar: new MockCalendarProvider(config.calendarWebhookSecret),
  logStream: process.stdout,
  bookingTokens: { hmacKey: config.bookingTokenHmacKey, ttlMs: config.bookingTokenTtlHours * 3_600_000 },
});

await app.listen({ port: config.port, host: config.host });
console.log(`API escuchando en http://${config.host}:${config.port}`);
