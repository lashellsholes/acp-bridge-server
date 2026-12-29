export class DomainError extends Error {
  readonly statusCode: number;
  readonly code?: string;

  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = 'DomainError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function badRequest(message: string, code = 'BAD_REQUEST'): DomainError {
  return new DomainError(400, message, code);
}

export function forbidden(message: string, code = 'FORBIDDEN'): DomainError {
  return new DomainError(403, message, code);
}

export function notFound(message: string, code = 'NOT_FOUND'): DomainError {
  return new DomainError(404, message, code);
}

export function conflict(message: string, code = 'CONFLICT'): DomainError {
  return new DomainError(409, message, code);
}
