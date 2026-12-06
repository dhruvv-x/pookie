export class AppError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code = 'error',
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (msg = 'Invalid input') => new AppError(400, msg, 'bad_request');
export const unauthorized = (msg = 'Unauthorized') => new AppError(401, msg, 'unauthorized');
export const forbidden = (msg = 'Forbidden') => new AppError(403, msg, 'forbidden');
export const notFound = (msg = 'Not found') => new AppError(404, msg, 'not_found');
