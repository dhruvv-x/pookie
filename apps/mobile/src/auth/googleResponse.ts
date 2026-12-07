export type GoogleParsed =
  | { status: 'ok'; idToken: string }
  | { status: 'cancelled' }
  | { status: 'no_token' };

/**
 * Reads the result of GoogleSignin.signIn(). The library changed its result shape between versions, so accept both:
 *   new: { type: 'success', data: { idToken } } | { type: 'cancelled', data: null }
 *   old: { idToken, user, ... }   (and { data: { idToken } })
 */
export function parseGoogleSignInResponse(response: unknown): GoogleParsed {
  if (typeof response !== 'object' || response === null) return { status: 'no_token' };
  const r = response as { type?: unknown; idToken?: unknown; data?: unknown };
  if (r.type === 'cancelled') return { status: 'cancelled' };
  const data = typeof r.data === 'object' && r.data !== null ? (r.data as { idToken?: unknown }) : null;
  const token = typeof data?.idToken === 'string' ? data.idToken : typeof r.idToken === 'string' ? r.idToken : null;
  return token ? { status: 'ok', idToken: token } : { status: 'no_token' };
}
