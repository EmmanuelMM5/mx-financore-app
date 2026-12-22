-- 0001_init: esquema inicial de FinanCore (FA-03 B1.1c).
--
-- Reglas del archivo:
--   * Sin nombres de esquema: el ejecutor fija search_path al esquema destino (p. ej. "financore")
--     y nunca depende de "public".
--   * Hacia adelante solamente. Sin CREATE INDEX CONCURRENTLY (corre dentro de una transaccion).
--   * Sin columnas para descripcion, titulo, asistentes ni datos del invitado: un volcado de la
--     base no puede contenerlos (docs/ARCHITECTURE.md 8.1).
--   * Las enumeraciones del dominio son CHECK sobre text, no tipos ENUM: anadir un valor no
--     exige migrar un tipo.

CREATE TABLE advisors (
  id               text PRIMARY KEY CONSTRAINT advisors_id_shape CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  tenant_id        text NOT NULL,
  status           text NOT NULL CONSTRAINT advisors_status_valid CHECK (status IN ('ACTIVE', 'INACTIVE')),
  -- Configuracion de reservas completa o NULL; el dominio la valida. Nunca datos personales.
  booking_config   jsonb,
  contact_channels text[] NOT NULL
);

CREATE TABLE consents (
  id                text PRIMARY KEY,
  type              text NOT NULL CONSTRAINT consents_type_valid CHECK (type = 'SHARE_WITH_ADVISOR'),
  user_id           text NOT NULL,
  advisor_id        text NOT NULL REFERENCES advisors (id),
  scope             text[] NOT NULL CONSTRAINT consents_scope_valid CHECK (
                      cardinality(scope) > 0 AND scope <@ ARRAY['assessment', 'prequalification', 'contact']::text[]
                    ),
  version           text NOT NULL,
  granted_at        timestamptz NOT NULL,
  revoked_at        timestamptz,
  revocation_reason text CONSTRAINT consents_reason_valid CHECK (revocation_reason IN ('USER_REQUEST', 'SUPERSEDED')),
  -- Diferible: al reemplazar un consentimiento se revoca el anterior ANTES de insertar el nuevo
  -- (el unico parcial lo exige) y la referencia se valida al confirmar la transaccion.
  superseded_by     text REFERENCES consents (id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT consents_revocation_coherent CHECK ((revoked_at IS NULL) = (revocation_reason IS NULL)),
  CONSTRAINT consents_superseded_coherent CHECK (superseded_by IS NULL OR revocation_reason = 'SUPERSEDED')
);
-- A lo sumo un consentimiento vigente por usuario y asesor.
CREATE UNIQUE INDEX consents_one_active_per_user_advisor ON consents (user_id, advisor_id) WHERE revoked_at IS NULL;

CREATE TABLE consultation_requests (
  id           text PRIMARY KEY CONSTRAINT consultation_requests_id_shape CHECK (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  opaque_folio text NOT NULL CONSTRAINT consultation_requests_folio_unique UNIQUE,
  user_id      text NOT NULL,
  advisor_id   text NOT NULL REFERENCES advisors (id),
  source       text NOT NULL,
  status       text NOT NULL CONSTRAINT consultation_requests_status_valid CHECK (status IN (
                 'REQUESTED', 'CONTACT_PENDING', 'CONTACT_CONFIRMED',
                 'APPOINTMENT_SCHEDULED', 'ASSESSMENT_IN_PROGRESS', 'CLOSED'
               )),
  consent_id   text NOT NULL REFERENCES consents (id)
);
-- Una solicitud no cerrada por usuario y asesor.
CREATE UNIQUE INDEX consultation_requests_one_open_per_user_advisor
  ON consultation_requests (user_id, advisor_id) WHERE status <> 'CLOSED';
CREATE INDEX consultation_requests_by_advisor ON consultation_requests (advisor_id);

-- Idempotencia de POST /v1/consultation-requests. La clave foranea obliga a insertar primero la
-- solicitud y despues esta fila (secuencia documentada en docs/ARCHITECTURE.md 8.2).
CREATE TABLE request_idempotency (
  user_id    text NOT NULL,
  idem_key   text NOT NULL,
  request_id text NOT NULL REFERENCES consultation_requests (id),
  PRIMARY KEY (user_id, idem_key)
);

CREATE TABLE calendar_connections (
  advisor_id           text PRIMARY KEY REFERENCES advisors (id),
  provider             text NOT NULL CONSTRAINT calendar_connections_provider_valid CHECK (provider = 'GOOGLE_CALENDAR'),
  -- Puede ser un correo: nunca se expone por la API ni se registra.
  calendar_id          text NOT NULL,
  status               text NOT NULL CONSTRAINT calendar_connections_status_valid CHECK (status IN ('ACTIVE', 'NEEDS_REAUTH', 'DISABLED')),
  connected_at         timestamptz NOT NULL,
  sync_token           text,
  needs_full_sync      boolean NOT NULL DEFAULT false,
  last_success_at      timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CONSTRAINT calendar_connections_failures_valid CHECK (consecutive_failures >= 0),
  lease_owner          text,
  lease_until          timestamptz,
  -- Generacion de fencing: monotona, nunca se reutiliza. B1.3 la incorpora a commit/release.
  lease_generation     bigint NOT NULL DEFAULT 0 CONSTRAINT calendar_connections_generation_valid CHECK (lease_generation >= 0),
  CONSTRAINT calendar_connections_lease_coherent CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

CREATE TABLE booking_tokens (
  id             text PRIMARY KEY,
  request_id     text NOT NULL REFERENCES consultation_requests (id),
  user_id        text NOT NULL,
  advisor_id     text NOT NULL REFERENCES advisors (id),
  -- HMAC-SHA256 en hexadecimal. Nunca el codigo en claro.
  hash           text NOT NULL,
  -- Version de la clave HMAC. Obligatoria desde el primer dia: no existen datos heredados.
  key_id         text NOT NULL CONSTRAINT booking_tokens_key_id_shape CHECK (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
  status         text NOT NULL CONSTRAINT booking_tokens_status_valid CHECK (status IN ('ACTIVE', 'LINKED', 'REVOKED')),
  revoked_reason text CONSTRAINT booking_tokens_reason_valid CHECK (revoked_reason IN ('REISSUED', 'CONSENT_REVOKED')),
  issued_at      timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,
  linked_at      timestamptz,
  CONSTRAINT booking_tokens_revocation_coherent CHECK ((status = 'REVOKED') = (revoked_reason IS NOT NULL)),
  CONSTRAINT booking_tokens_linked_coherent CHECK (status <> 'LINKED' OR linked_at IS NOT NULL),
  CONSTRAINT booking_tokens_expiry_valid CHECK (expires_at > issued_at)
);
-- Busqueda acotada al asesor: el codigo de un asesor no se resuelve con el id de otro.
CREATE UNIQUE INDEX booking_tokens_hash_per_advisor ON booking_tokens (advisor_id, hash);
-- Un codigo vigente por solicitud.
CREATE UNIQUE INDEX booking_tokens_one_live_per_request ON booking_tokens (request_id) WHERE status IN ('ACTIVE', 'LINKED');
-- Comprobacion de claves utilizables al arrancar (countUsableByKeyId).
CREATE INDEX booking_tokens_usable_by_key ON booking_tokens (key_id, expires_at) WHERE status = 'ACTIVE';

CREATE TABLE appointments (
  id                  text PRIMARY KEY,
  advisor_id          text NOT NULL REFERENCES advisors (id),
  provider            text NOT NULL CONSTRAINT appointments_provider_valid CHECK (provider = 'GOOGLE_CALENDAR'),
  provider_booking_id text NOT NULL,
  provider_updated    timestamptz,
  provider_etag       text,
  start_at            timestamptz NOT NULL,
  end_at              timestamptz NOT NULL,
  timezone            text NOT NULL,
  version             integer NOT NULL CONSTRAINT appointments_version_valid CHECK (version >= 1),
  link                text NOT NULL CONSTRAINT appointments_link_valid CHECK (link IN ('LINKED', 'UNMATCHED', 'PENDING_VALIDATION')),
  -- Solo LINKED:
  request_id          text REFERENCES consultation_requests (id),
  token_id            text REFERENCES booking_tokens (id),
  booking_status      text CONSTRAINT appointments_booking_status_valid CHECK (booking_status IN ('BOOKED', 'CANCELLED')),
  confirmation_status text CONSTRAINT appointments_confirmation_valid CHECK (confirmation_status IN ('PENDING', 'CONFIRMED')),
  welcome_status      text CONSTRAINT appointments_welcome_valid CHECK (welcome_status IN ('PENDING', 'SENT', 'FAILED')),
  -- Solo UNMATCHED y PENDING_VALIDATION:
  reason              text,
  provider_status     text CONSTRAINT appointments_provider_status_valid CHECK (provider_status IN ('ACTIVE', 'CANCELLED')),
  CONSTRAINT appointments_provider_booking_unique UNIQUE (advisor_id, provider, provider_booking_id),
  CONSTRAINT appointments_time_valid CHECK (end_at >= start_at),
  -- La base impide guardar un UNMATCHED o PENDING_VALIDATION con requestId o BOOKED.
  CONSTRAINT appointments_link_shape CHECK (
    (link = 'LINKED'
      AND request_id IS NOT NULL AND token_id IS NOT NULL
      AND booking_status IS NOT NULL AND confirmation_status IS NOT NULL AND welcome_status IS NOT NULL
      AND provider_status IS NULL AND reason IS NULL)
    OR
    (link = 'UNMATCHED'
      AND request_id IS NULL AND token_id IS NULL
      AND booking_status IS NULL AND confirmation_status IS NULL AND welcome_status IS NULL
      AND provider_status IS NOT NULL
      AND reason IN ('NO_CODE', 'CODE_NOT_RECOGNIZED', 'AMBIGUOUS', 'DUPLICATE_ACTIVE'))
    OR
    (link = 'PENDING_VALIDATION'
      AND request_id IS NULL AND token_id IS NULL
      AND booking_status IS NULL AND confirmation_status IS NULL AND welcome_status IS NULL
      AND provider_status IS NOT NULL
      AND reason = 'CREATED_MISSING')
  )
);
-- Una cita activa vinculada por solicitud.
CREATE UNIQUE INDEX appointments_one_active_per_request ON appointments (request_id)
  WHERE link = 'LINKED' AND booking_status = 'BOOKED';
-- Paginacion estable: inicio descendente y, a igual inicio, id descendente.
CREATE INDEX appointments_page ON appointments (advisor_id, start_at DESC, id DESC);
