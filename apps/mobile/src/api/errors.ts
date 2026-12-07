/** Server error body is always { error, code }. status 0 + code "network" = request never got an answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

/** The login session is over (revoked, expired beyond repair, or logged out). UI must show the login screen. */
export class SessionEndedError extends Error {
  constructor() {
    super('Session ended');
    this.name = 'SessionEndedError';
  }
}

/** True when the server definitively rejected the credentials we sent (as opposed to a network/server hiccup). */
export function isAuthRejected(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 401 || err.status === 400);
}
