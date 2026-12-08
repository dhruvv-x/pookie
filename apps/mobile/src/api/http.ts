import { ApiError } from './errors';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  body?: unknown;
  /** Bearer access token, when the call is authenticated. */
  token?: string;
}

export type HttpFn = <T>(req: HttpRequest) => Promise<T>;

export interface HttpConfig {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Thin fetch wrapper. Knows nothing about sessions. Every failure becomes an ApiError:
 *  - no answer (offline, DNS, timeout)  -> status 0, code "network"
 *  - server error body { error, code }  -> that status/code
 */
export function createHttp(config: HttpConfig): HttpFn {
  const timeoutMs = config.timeoutMs ?? 15_000;
  return async <T>(req: HttpRequest): Promise<T> => {
    const doFetch = config.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (req.body !== undefined) headers['Content-Type'] = 'application/json';
      if (req.token) headers.Authorization = `Bearer ${req.token}`;
      const init: RequestInit = { method: req.method, headers, signal: controller.signal };
      if (req.body !== undefined) init.body = JSON.stringify(req.body);
      res = await doFetch(config.baseUrl + req.path, init);
    } catch {
      throw new ApiError(0, 'network', 'Cannot reach the server');
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 204) return undefined as T;

    let json: unknown;
    try {
      const text = await res.text();
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    if (!res.ok) {
      const obj = (json ?? {}) as { error?: unknown; code?: unknown };
      const code = typeof obj.code === 'string' ? obj.code : 'unknown';
      const message = typeof obj.error === 'string' ? obj.error : `Request failed (${res.status})`;
      throw new ApiError(res.status, code, message);
    }
    return json as T;
  };
}

