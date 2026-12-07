import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { AppText } from '../../components/AppText';
import { Button } from '../../components/Button';
import { Screen } from '../../components/Screen';
import { TextField } from '../../components/TextField';
import { describeError } from '../../lib/errorMessages';
import { chatService } from '../../services';

export default function NewGroupScreen() {
  const router = useRouter();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [emailsInput, setEmailsInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async () => {
    setError(null);
    const cleanName = name.trim();
    if (!cleanName) {
      setError('Enter a group name (stored end-to-end encrypted only).');
      return;
    }
    const memberEmails = emailsInput
      .split(/[,\s]+/)
      .map((e) => e.trim())
      .filter((e) => e.length > 0);
    if (memberEmails.length === 0) {
      setError('Enter at least one member email address.');
      return;
    }
    setBusy(true);
    try {
      const convId = await chatService.createGroup({
        name: cleanName,
        description: description.trim(),
        memberEmails,
      });
      router.replace('/chat/' + encodeURIComponent(convId));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: 'New Encrypted Group' }} />
      <View style={styles.form}>
        <AppText variant="caption" muted>
          Group name and description travel only inside end-to-end encrypted control messages. The server never sees them.
        </AppText>
        <TextField label="Group name" value={name} onChangeText={setName} placeholder="Weekend Crew" />
        <TextField label="Description (optional)" value={description} onChangeText={setDescription} placeholder="Plans & photos" />
        <TextField
          label="Member emails (comma separated)"
          value={emailsInput}
          onChangeText={setEmailsInput}
          placeholder="alice@example.com, bob@example.com"
          autoCapitalize="none"
          keyboardType="email-address"
        />
        {error ? <AppText variant="caption" danger>{error}</AppText> : null}
        <Button title={busy ? 'Creating...' : 'Create Group'} onPress={() => void handleCreate()} disabled={busy} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  form: { gap: 12, paddingTop: 8 },
});
