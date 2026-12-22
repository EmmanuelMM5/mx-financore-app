import { loadConfig } from './config.js';
import { startupMessage } from './runtime.js';
import { startServer } from './server.js';

// PERSISTENCE=memory (por omisión) o postgres (explícito, solo financore_dev). Ver `startServer`.
startServer(loadConfig(process.env)).catch((error: unknown) => {
  console.error(startupMessage(error));
  process.exit(1);
});
