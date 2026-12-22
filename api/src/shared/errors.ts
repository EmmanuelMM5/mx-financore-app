/** Error de aplicación que se serializa como Problem Details (RFC 9457). */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly title: string,
    detail?: string,
  ) {
    super(detail ?? title);
  }

  toProblem() {
    return {
      type: `https://financore.mx/problems/${this.code}`,
      title: this.title,
      status: this.status,
      detail: this.message,
    };
  }
}

export const unauthorized = (detail = 'Credenciales ausentes o inválidas.') =>
  new AppError(401, 'unauthorized', 'No autenticado', detail);

export const forbidden = (detail = 'No tienes permiso para esta operación.') =>
  new AppError(403, 'forbidden', 'Sin permiso', detail);

export const notFound = (detail = 'Recurso no encontrado.') =>
  new AppError(404, 'not-found', 'No encontrado', detail);

export const invalidRequest = (detail: string) =>
  new AppError(400, 'invalid-request', 'Solicitud inválida', detail);

export const conflict = (detail: string) => new AppError(409, 'conflict', 'Conflicto', detail);

export const outdatedConsentVersion = (current: string) =>
  new AppError(
    409,
    'consent-version-outdated',
    'Versión de consentimiento obsoleta',
    `La versión vigente es ${current}. Muestra el texto actual al usuario antes de reintentar.`,
  );

export const bookingUnavailable = () =>
  new AppError(409, 'booking-unavailable', 'Reserva no disponible', 'No es posible iniciar una reserva ahora.');

/** La persistencia no está disponible (conexión, saturación, tiempo agotado). Transitorio: el cliente puede reintentar. */
export const serviceUnavailable = () =>
  new AppError(503, 'service-unavailable', 'Servicio no disponible', 'El servicio no está disponible temporalmente. Reintenta más tarde.');

/** Segundos que se sugieren en `Retry-After` ante un 503 por indisponibilidad de la persistencia. */
export const RETRY_AFTER_SECONDS = 5;

export const featureDisabled = () =>
  new AppError(503, 'feature-disabled', 'Función no disponible', 'Esta función no está habilitada.');