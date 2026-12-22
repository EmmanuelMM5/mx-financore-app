import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createPasswordProvider, DB_NAMES, loadDbConfig, type DbTarget } from './config.js';
import { MigrationError, sanitizeDbError } from './errors.js';
import { assertConnectionAllowed, assertServerIdentity, resolveSchema } from './guard.js';
import { applyMigrations, loadMigrations, planMigrations, type MigrationPlan } from './migrate.js';

/**
 * Comando de migraciones. SIMULA por omisión: solo lee. Para aplicar hacen falta `--apply` Y
 * `--confirm-database <nombre>` (el nombre exacto de la base destino). Nunca imprime credenciales,
 * cadenas de conexión, SQL ni valores.
 *
 *   npm run db:migrate:status -- --target dev
 *   npm run db:migrate -- --target dev                                  (simulación)
 *   npm run db:migrate -- --target dev --apply --confirm-database financore_dev
 */

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

interface Args {
  command: 'migrate' | 'status';
  target: DbTarget;
  apply: boolean;
  confirmDatabase: string | undefined;
}

function parseArgs(argv: string[]): Args {
  const [command, ...rest] = argv;
  if (command !== 'migrate' && command !== 'status') throw new MigrationError('USAGE', 'Uso: cli.ts <migrate|status> --target <dev|test> [--apply --confirm-database <base>]');
  let target: string | undefined;
  let apply = false;
  let confirmDatabase: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--target') target = rest[++i];
    else if (arg === '--apply') apply = true;
    else if (arg === '--confirm-database') confirmDatabase = rest[++i];
    else throw new MigrationError('USAGE', 'Argumento desconocido.');
  }
  if (target !== 'dev' && target !== 'test') throw new MigrationError('USAGE', '--target debe ser dev o test.');
  if (command === 'status' && apply) throw new MigrationError('USAGE', 'status no aplica cambios.');
  return { command, target, apply, confirmDatabase };
}

function printPlan(plan: MigrationPlan, database: string, mode: string): void {
  console.log(`Base: ${database} | esquema: ${plan.schema} | modo: ${mode}`);
  console.log(`Esquema existente: ${plan.schemaExists ? 'sí' : 'no (se creará)'} | permiso para crear: ${plan.canCreate ? 'sí' : 'NO'}`);
  console.log(`Aplicadas: ${plan.applied.length === 0 ? 'ninguna' : plan.applied.map((m) => String(m.version).padStart(4, '0')).join(', ')}`);
  if (plan.pending.length === 0) console.log('Pendientes: ninguna');
  for (const m of plan.pending) {
    console.log(`Pendiente ${String(m.version).padStart(4, '0')}_${m.name} (sha256 ${m.checksum.slice(0, 12)}...)`);
    for (const object of m.objects) console.log(`  - ${object}`);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // Variables NO secretas (host, puerto, rol) opcionalmente desde api/.env.local (ignorado por Git).
  // `loadEnvFile` no pisa variables ya definidas. La contraseña NUNCA va aquí: pgpass.conf.
  const envFile = fileURLToPath(new URL('../../.env.local', import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const config = loadDbConfig(process.env, args.target);
  assertConnectionAllowed(config);
  const schema = resolveSchema(args.target, process.env.FINANCORE_DB_SCHEMA);
  const migrations = loadMigrations(MIGRATIONS_DIR);

  if (args.apply && args.confirmDatabase !== DB_NAMES[args.target]) {
    throw new MigrationError('CONFIRMATION_REQUIRED', `Para aplicar indica --confirm-database ${DB_NAMES[args.target]}.`);
  }

  const client = new pg.Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: createPasswordProvider(config),
    ssl: false,
    connectionTimeoutMillis: 5000,
    statement_timeout: 60000,
    application_name: 'financore-migrate',
  });
  try {
    await client.connect();
    await assertServerIdentity(client, config);
    const plan = await planMigrations(client, migrations, schema);
    printPlan(plan, config.database, args.apply ? 'APLICAR' : 'SIMULACIÓN (solo lectura)');
    if (args.command === 'status' || !args.apply) {
      if (!args.apply && args.command === 'migrate') console.log('Simulación: no se modificó nada. Para aplicar usa --apply y --confirm-database.');
      return;
    }
    if (!plan.canCreate) throw new MigrationError('NO_PERMISSION', 'El rol no tiene permiso para crear objetos en el esquema destino.');
    const result = await applyMigrations(client, migrations, schema);
    console.log(`Aplicadas ahora: ${result.appliedNow.length === 0 ? 'ninguna' : result.appliedNow.join(', ')}`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  // Solo mensajes controlados o SQLSTATE; jamás el error original (podría contener datos).
  console.error(sanitizeDbError(error, 'Operación').message);
  process.exitCode = 1;
});
