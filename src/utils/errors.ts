export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;

  constructor(code: string, status: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const toAppError = (err: unknown): AppError =>
  err instanceof AppError
    ? err
    : new AppError('INTERNAL_ERROR', 500, 'An internal error occurred.');
