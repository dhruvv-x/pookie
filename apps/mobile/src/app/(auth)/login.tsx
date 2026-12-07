import { useRouter } from 'expo-router';
import { emailSchema } from '@pookie/shared';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { AppText } from '../../components/AppText';
import { Button } from '../../components/Button';
import { GoogleSignInBlock } from '../../components/GoogleSignInBlock';
import { Screen } from '../../components/Screen';
import { TextField } from '../../components/TextField';
import { describeError } from '../../lib/errorMessages';
import { failure, success } from '../../lib/haptics';
import { useAuthStore } from '../../store/authStore';
import { spacing } from '../../theme/tokens';

export default function LoginScreen() {
  const router = useRouter();
  const login = useAuthStore((s) => s.login);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setFormError(null);
    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) {
      setEmailError('Enter a valid email address.');
      return;
    }
    setEmailError(null);
    if (password.length === 0) {
      setFormError('Enter your password.');
      return;
    }
    setBusy(true);
    try {
      await login(parsed.data, password);
      success();
    } catch (err) {
      failure();
      setFormError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <View style={styles.header}>
        <AppText variant="headline">Welcome back</AppText>
        <AppText muted>Log in to Pookie.</AppText>
      </View>

      <TextField
        label="Email"
        value={email}
        onChangeText={setEmail}
        error={emailError}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        autoComplete="email"
        textContentType="emailAddress"
        returnKeyType="next"
      />
      <TextField
        label="Password"
        value={password}
        onChangeText={setPassword}
        secureTextEntry
        autoCapitalize="none"
        autoComplete="current-password"
        textContentType="password"
        returnKeyType="done"
        onSubmitEditing={() => void submit()}
      />

      {formError ? (
        <AppText variant="caption" danger>
          {formError}
        </AppText>
      ) : null}

      <Button title="Log in" onPress={() => void submit()} loading={busy} />
      <AppText variant="caption" muted style={styles.center}>
        or
      </AppText>
      <GoogleSignInBlock onError={setFormError} disabled={busy} />

      <View style={styles.footer}>
        <AppText muted>New here?</AppText>
        <Button title="Create an account" variant="ghost" onPress={() => router.push('/signup')} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { gap: spacing.xs, marginTop: spacing.xl, marginBottom: spacing.md },
  center: { textAlign: 'center' },
  footer: { marginTop: spacing.lg, alignItems: 'center' },
});
