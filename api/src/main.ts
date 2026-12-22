import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { assertKeyringRetainsUsableTokens } from './domain/booking-token.js';
import { MockCalendarProvider } from './providers/mocks.js';
import { createInMemoryRepositories } from './repositories/in-memory.js';
import { DevTokenVerifier } from './shared/auth.js';
import { systemClock } from './shared/clock.js';

const config = loadConfig(process.env);

// Sin datos sembrados ni tokens fijos: el servidor local solo expone /health y rechaza toda
// operación autenticada hasta que exista un verificador real (Firebase).
// El secreto del webhook no tiene valor por omisión: sin él, los webhooks quedan desactivados.
const repos = createInMemoryRepositories();
// Con persistencia real, un llavero que retire una clave con códigos vigentes impide arrancar.
if (config.bookingTokenKeyring) await assertKeyringRetainsUsableTokens(repos, config.bookingTokenKeyring, systemClock.now());

const app = buildApp({
  repos,
  clock: systemClock,
  verifier: new DevTokenVerifier({}),
  calendar: new MockCalendarProvider(config.calendarWebhookSecret),
  logStream: process.stdout,
  bookingTokens: { keyring: config.bookingTokenKeyring, ttlMs: config.bookingTokenTtlHours * 3_600_000 },
  connectionLimits: config.connectionLimits,
});

await app.listen({ port: config.port, host: config.host });
console.log(`API escuchando en http://${config.host}:${config.port}`);
