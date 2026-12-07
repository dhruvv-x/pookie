import { parseGoogleSignInResponse } from './googleResponse';

const loadGoogleModule = () => import('@react-native-google-signin/google-signin');

export type GoogleResult =
  | { status: 'ok'; idToken: string }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

/**
 * Native Google Sign-In (Android). Works ONLY in a development build, never in Expo Go.
 * The native module is imported lazily so the rest of the app still opens if it is missing.
 */
export async function requestGoogleIdToken(webClientId: string): Promise<GoogleResult> {
  if (!webClientId) {
    return { status: 'error', message: 'Google login is not configured in the app (EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID is empty).' };
  }
  let mod: Awaited<ReturnType<typeof loadGoogleModule>>;
  try {
    mod = await loadGoogleModule();
  } catch {
    return { status: 'error', message: 'Google login needs the development build of the app (it does not work in Expo Go).' };
  }
  const { GoogleSignin, isErrorWithCode, statusCodes } = mod;
  try {
    GoogleSignin.configure({ webClientId });
    await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    const parsed = parseGoogleSignInResponse(await GoogleSignin.signIn());
    if (parsed.status === 'ok') return parsed;
    if (parsed.status === 'cancelled') return { status: 'cancelled' };
    return { status: 'error', message: 'Google did not return an ID token. Check that the Web client ID is correct.' };
  } catch (err) {
    if (isErrorWithCode(err)) {
      if (err.code === statusCodes.SIGN_IN_CANCELLED) return { status: 'cancelled' };
      if (err.code === statusCodes.IN_PROGRESS) return { status: 'error', message: 'Google sign-in is already in progress.' };
      if (err.code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) {
        return { status: 'error', message: 'Google Play Services is missing or outdated on this phone.' };
      }
    }
    return { status: 'error', message: 'Google sign-in failed. Please try again.' };
  }
}

/** Forget the chosen Google account so the next person on this phone sees the account picker. Best effort. */
export async function googleSignOut(): Promise<void> {
  try {
    const { GoogleSignin } = await loadGoogleModule();
    await GoogleSignin.signOut();
  } catch {
    // module missing or nothing to sign out of
  }
}
