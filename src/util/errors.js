export class StudioError extends Error {
  constructor(message, { code = 'ERROR', status = 400, details } = {}) {
    super(message);
    this.name = 'StudioError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}
export class AbortedError extends StudioError {
  constructor(message = 'Operation cancelled') {
    super(message, { code: 'ABORTED', status: 499 });
    this.name = 'AbortError';
  }
}
export const notFound = (what) => new StudioError(`${what} not found`, { code: 'NOT_FOUND', status: 404 });
export const badRequest = (msg, details) => new StudioError(msg, { code: 'BAD_REQUEST', status: 400, details });
export const conflict = (msg) => new StudioError(msg, { code: 'CONFLICT', status: 409 });
export const isAbort = (e) => e && (e.name === 'AbortError' || e.code === 'ABORTED');
