/**
 * Errors thrown with ApiError are rendered as a clean JSON response by the
 * error handler. Anything else becomes a 500 and gets logged with a stack.
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  static badRequest(message: string, details?: unknown) {
    return new ApiError(400, message, 'bad_request', details);
  }

  static unauthorized(message = 'Authentication required') {
    return new ApiError(401, message, 'unauthorized');
  }

  static forbidden(message = 'Not allowed') {
    return new ApiError(403, message, 'forbidden');
  }

  static notFound(message = 'Not found') {
    return new ApiError(404, message, 'not_found');
  }

  static conflict(message: string) {
    return new ApiError(409, message, 'conflict');
  }
}
