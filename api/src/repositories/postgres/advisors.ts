import type { Advisor, BookingConfig } from '../../domain/types.js';
import { BOOKING_PROVIDERS } from '../../domain/types.js';
import type { AdvisorRepository } from '../../repositories.js';
import { PersistenceError, type PgExecutor } from './executor.js';

/** `XX001` = «datos corruptos» en SQLSTATE: una fila que no cumple lo que el dominio espera. */
const CORRUPT = 'XX001';

interface AdvisorRow {
  id: string;
  tenant_id: string;
  status: string;
  booking_config: unknown;
  contact_channels: string[];
}

const COLUMNS = 'id, tenant_id, status, booking_config, contact_channels';

/** `booking_config` viaja como jsonb: `updatedAt` es texto ISO y debe volver a ser `Date`. */
function toBookingConfig(raw: unknown): BookingConfig | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') throw new PersistenceError(CORRUPT);
  const c = raw as Record<string, unknown>;
  const updatedAt = typeof c.updatedAt === 'string' ? new Date(c.updatedAt) : null;
  if (
    !(BOOKING_PROVIDERS as readonly unknown[]).includes(c.provider) ||
    typeof c.pageUrl !== 'string' ||
    typeof c.timezone !== 'string' ||
    typeof c.enabled !== 'boolean' ||
    typeof c.updatedBy !== 'string' ||
    updatedAt === null ||
    Number.isNaN(updatedAt.getTime())
  ) {
    throw new PersistenceError(CORRUPT);
  }
  return {
    provider: c.provider as BookingConfig['provider'],
    pageUrl: c.pageUrl,
    timezone: c.timezone,
    enabled: c.enabled,
    updatedAt,
    updatedBy: c.updatedBy,
  };
}

function toAdvisor(row: AdvisorRow): Advisor {
  if (row.status !== 'ACTIVE' && row.status !== 'INACTIVE') throw new PersistenceError(CORRUPT);
  const channels = row.contact_channels;
  if (!Array.isArray(channels) || channels.some((ch) => ch !== 'WHATSAPP' && ch !== 'EMAIL')) throw new PersistenceError(CORRUPT);
  return {
    id: row.id,
    tenantId: row.tenant_id,
    status: row.status,
    bookingConfig: toBookingConfig(row.booking_config),
    contactChannels: channels as Advisor['contactChannels'],
  };
}

export class PgAdvisorRepository implements AdvisorRepository {
  constructor(private readonly db: PgExecutor) {}

  async get(id: string): Promise<Advisor | undefined> {
    const r = await this.db.query<AdvisorRow>(`SELECT ${COLUMNS} FROM advisors WHERE id = $1`, [id]);
    const row = r.rows[0];
    return row && toAdvisor(row);
  }

  /** Un solo UPDATE: atómico. Solo toca `booking_config`. */
  async updateBookingConfig(id: string, config: BookingConfig): Promise<Advisor | undefined> {
    const r = await this.db.query<AdvisorRow>(
      `UPDATE advisors SET booking_config = $2::jsonb WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, JSON.stringify({ ...config, updatedAt: config.updatedAt.toISOString() })],
    );
    const row = r.rows[0];
    return row && toAdvisor(row);
  }
}
