import { describe, expect, it } from 'vitest';
import { parseGoogleSignInResponse } from './googleResponse';

describe('parseGoogleSignInResponse', () => {
  it('reads the new success shape', () => {
    expect(parseGoogleSignInResponse({ type: 'success', data: { idToken: 'tok', user: {} } })).toEqual({ status: 'ok', idToken: 'tok' });
  });
  it('reads the old shape', () => {
    expect(parseGoogleSignInResponse({ idToken: 'tok2', user: {} })).toEqual({ status: 'ok', idToken: 'tok2' });
  });
  it('detects cancel', () => {
    expect(parseGoogleSignInResponse({ type: 'cancelled', data: null })).toEqual({ status: 'cancelled' });
  });
  it('reports a missing token', () => {
    expect(parseGoogleSignInResponse({ type: 'success', data: { idToken: null } })).toEqual({ status: 'no_token' });
    expect(parseGoogleSignInResponse(null)).toEqual({ status: 'no_token' });
    expect(parseGoogleSignInResponse('x')).toEqual({ status: 'no_token' });
  });
});
