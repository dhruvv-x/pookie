import { OAuth2Client } from 'google-auth-library';
import type { UserRecord, UserStore } from '../stores/types';
import { AppError, unauthorized } from '../utils/errors';

export interface GoogleIdentity {
  /** stable Google account id */
  sub: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

export interface GoogleVerifier {
  /** Throws AppError 401 when the token is invalid, expired, or for another app. */
  verify(idToken: string): Promise<GoogleIdentity>;
}

/** Real verifier: checks signature, expiry, issuer and that the token was minted for OUR client ids. */
export function createGoogleVerifier(audiences: string[]): GoogleVerifier {
  const client = new OAuth2Client();
  return {
    async verify(idToken) {
      let payload;
      try {
        const ticket = await client.verifyIdToken({ idToken, audience: audiences });
        payload = ticket.getPayload();
      } catch {
        throw unauthorized('Invalid Google token');
      }
      if (!payload || !payload.sub || !payload.email) throw unauthorized('Invalid Google token');
      const identity: GoogleIdentity = {
        sub: payload.sub,
        email: payload.email.trim().toLowerCase(),
        emailVerified: payload.email_verified === true,
      };
      if (payload.name) identity.name = payload.name;
      if (payload.picture) identity.picture = payload.picture;
      return identity;
    },
  };
}

export interface GoogleResolution {
  user: UserRecord;
  created: boolean;
  /**
   * true when an existing PASSWORD account was taken over: its password was removed. The caller MUST
   * then end every existing session of that user (they may belong to whoever registered the email).
   */
  passwordRemoved: boolean;
}

function defaultDisplayName(identity: GoogleIdentity): string {
  const fromName = identity.name?.trim();
  if (fromName) return fromName.slice(0, 40);
  return identity.email.split('@')[0]?.slice(0, 40) || 'Pookie user';
}

/**
 * Account resolution for a verified Google identity.
 *  1. known Google sub -> that user;
 *  2. verified email matches an existing account -> GOOGLE WINS: the Google sub is linked and any
 *     password is removed (stops someone who pre-registered a victim's email with a password);
 *  3. otherwise create a Google-only account.
 */
export async function resolveGoogleUser(users: UserStore, identity: GoogleIdentity): Promise<GoogleResolution> {
  if (!identity.emailVerified) throw unauthorized('Google email is not verified');

  const bySub = await users.findByGoogleSub(identity.sub);
  if (bySub) return { user: bySub, created: false, passwordRemoved: false };

  const byEmail = await users.findByEmail(identity.email);
  if (byEmail) {
    if (byEmail.googleSub && byEmail.googleSub !== identity.sub) {
      throw new AppError(409, 'This email is linked to a different Google account', 'google_conflict');
    }
    const hadPassword = Boolean(byEmail.passwordHash);
    const linked = await users.linkGoogleAndRemovePassword(byEmail.id, identity.sub);
    return { user: linked, created: false, passwordRemoved: hadPassword };
  }

  const user = await users.create({
    email: identity.email,
    googleSub: identity.sub,
    displayName: defaultDisplayName(identity),
  });
  return { user, created: true, passwordRemoved: false };
}
