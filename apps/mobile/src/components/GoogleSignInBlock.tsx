import { useState } from 'react';
import { Alert } from 'react-native';
import { describeError } from '../lib/errorMessages';
import { failure, success } from '../lib/haptics';
import { config } from '../lib/config';
import { requestGoogleIdToken } from '../auth/google';
import { useAuthStore } from '../store/authStore';
import { AppText } from './AppText';
import { Button } from './Button';

interface Props {
  onError: (message: string | null) => void;
  disabled?: boolean;
}

/** "Continue with Google" button + the honest note about what Google login does to a password account. */
export function GoogleSignInBlock({ onError, disabled }: Props) {
  const loginWithGoogle = useAuthStore((s) => s.loginWithGoogle);
  const [busy, setBusy] = useState(false);

  async function run() {
    onError(null);
    setBusy(true);
    try {
      const result = await requestGoogleIdToken(config.googleWebClientId);
      if (result.status === 'cancelled') return;
      if (result.status === 'error') {
        failure();
        onError(result.message);
        return;
      }
      const merged = await loginWithGoogle(result.idToken);
      success();
      if (merged) {
        Alert.alert(
          'Password removed',
          'This email already had a password account. Google is now the only way to sign in to it, the password was deleted, and every other device was signed out.',
        );
      }
    } catch (err) {
      failure();
      onError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button title="Continue with Google" variant="secondary" onPress={() => void run()} loading={busy} disabled={disabled} />
      <AppText variant="caption" muted>
        If this email already has a password account, Google takes it over: the password is removed and all other devices are signed out.
      </AppText>
    </>
  );
}
