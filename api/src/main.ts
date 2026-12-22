import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { MockCalendarProvider } from './providers/mocks.js';
import { DevTokenVerifier } from './shared/auth.js';
import { systemClock } from './shared/clock.js';
import { InMemoryStore } from './store.js';

const config = loadConfig(process.env);

// Sin datos sembrados ni tokens fijos: en FC-00 el servidor local solo expone /health y rechaza
// toda operación autenticada hasta que exista un verificador real (Firebase).
const app = buildApp({
  store: new InMemoryStore(),
  clock: systemClock,
  verifier: new DevTokenVerifier({}),
  calendar: new MockCalendarProvider(process.env.CALENDAR_WEBHOOK_SECRET ?? 'dev-only-secret'),
});

await app.listen({ port: config.port, host: config.host });
console.log(`API escuchando en http://${config.host}:${config.port}`);
