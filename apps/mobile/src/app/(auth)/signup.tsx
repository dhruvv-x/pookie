import { useRouter } from 'expo-router';
import { displayNameSchema, emailSchema, passwordSchema } from '@pookie/shared';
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

export default function SignupScreen() {
  const router = useRouter();
  const register = useAuthStore((s) => s.register);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ name?: string; email?: string; password?: string }>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setFormError(null);
    const name = displayNameSchema.safeParse(displayName);
    const mail = emailSchema.safeParse(email);
    const pass = passwordSchema.safeParse(password);
    const next: { name?: string; email?: string; password?: string } = {};
    if (!name.success) next.name = 'Enter your name (max 40 characters).';
    if (!mail.success) next.email = 'Enter a valid email address.';
    if (!pass.success) next.password = pass.error.issues[0]?.message ?? 'Invalid password.';
    setErrors(next);
    if (!name.success || !mail.success || !pass.success) return;

    setBusy(true);
    try {
      await register(mail.data, pass.data, name.data);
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
        <AppText variant="headline">Create account</AppText>
        <AppText muted>Your messages will be end-to-end encrypted.</AppText>
      </View>

      <TextField
        label="Name"
        value={displayName}
        onChangeText={setDisplayName}
        error={errors.name}
        autoCapitalize="words"
        autoComplete="name"
        textContentType="name"
        returnKeyType="next"
      />
      <TextField
        label="Email"
        value={email}
        onChangeText={setEmail}
        error={errors.email}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        autoComplete="email"
        textContentType="emailAddress"
        returnKeyType="next"
      />
      <TextField
        label="Password (min 8 characters)"
        value={password}
        onChangeText={setPassword}
        error={errors.password}
        secureTextEntry
        autoCapitalize="none"
        autoComplete="new-password"
        textContentType="newPassword"
        returnKeyType="done"
        onSubmitEditing={() => void submit()}
      />

      {formError ? (
        <AppText variant="caption" danger>
          {formError}
        </AppText>
      ) : null}

      <Button title="Sign up" onPress={() => void submit()} loading={busy} />
      <AppText variant="caption" muted style={styles.center}>
        or
      </AppText>
      <GoogleSignInBlock onError={setFormError} disabled={busy} />

      <View style={styles.footer}>
        <AppText muted>Already have an account?</AppText>
        <Button title="Log in" variant="ghost" onPress={() => router.back()} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { gap: spacing.xs, marginTop: spacing.lg, marginBottom: spacing.md },
  center: { textAlign: 'center' },
  footer: { marginTop: spacing.lg, alignItems: 'center' },
});
