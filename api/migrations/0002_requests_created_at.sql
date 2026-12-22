-- 0002_requests_created_at: instante de creacion de la solicitud (FA-03 B1.2).
--
--   * `created_at` lo fija el servidor con su reloj (nunca el cliente) y no cambia jamas.
--   * NOT NULL SIN valor por omision: si la tabla ya tuviera filas, esta migracion falla y se
--     revierte completa (SQLSTATE 23502). No se inventan fechas para filas heredadas.
--   * Sin DEFAULT now(): el reloj es el del dominio (inyectable), no el de la base.
--   * El indice anterior consultation_requests_by_advisor queda redundante; no se elimina porque
--     el lint de migraciones prohibe DROP. Se limpiara en una migracion posterior.
--   * Hacia adelante solamente.

ALTER TABLE consultation_requests ADD COLUMN created_at timestamptz NOT NULL;

-- Orden de listByAdvisor: created_at DESC, id DESC (estable aunque dos filas compartan instante).
CREATE INDEX consultation_requests_by_advisor_recent
  ON consultation_requests (advisor_id, created_at DESC, id DESC);
