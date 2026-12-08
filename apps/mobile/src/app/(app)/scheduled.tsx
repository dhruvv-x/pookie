import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';
import { AppText } from '../../components/AppText';
import { ActionList } from '../../components/ActionList';
import { Button } from '../../components/Button';
import { EmptyState } from '../../components/EmptyState';
import { Screen } from '../../components/Screen';
import { schedulePresets, scheduleFailureText } from '../../chat/scheduleRules';
import type { ScheduledRow } from '../../db/database';
import { describeError } from '../../lib/errorMessages';
import { chatService } from '../../services';
import { radius, spacing } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

type Row = ScheduledRow & { chatName: string };

function previewOf(payloadJson: string): string {
  try {
    const p = JSON.parse(payloadJson) as { type?: string; text?: string };
    return p.type === 'text' && p.text ? p.text : 'Message';
  } catch {
    return 'Message';
  }
}

/** Scheduled messages of this phone (docs/PROTOCOL.md section 24.1): change the time, schedule a failed one again, cancel. */
export default function ScheduledScreen() {
  const { colors } = useTheme();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pick, setPick] = useState<Row | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setError(null);
      setRows(await chatService.listScheduledWithNames());
    } catch (err) {
      setError(describeError(err));
    }
  }, []);

  useEffect(() => {
    void load();
    return chatService.subscribe(() => void load());
  }, [load]);

  const run = async (fn: () => Promise<unknown>, failTitle: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      Alert.alert(failTitle, describeError(err));
    } finally {
      setBusy(false);
      void load();
    }
  };

  const remove = (r: Row) =>
    Alert.alert(r.status === 'pending' ? 'Cancel this message?' : 'Remove this message?', previewOf(r.payloadJson), [
      { text: 'Keep', style: 'cancel' },
      { text: r.status === 'pending' ? 'Cancel message' : 'Remove', style: 'destructive', onPress: () => void run(() => chatService.cancelScheduledMessage(r.clientId), 'Could not cancel') },
    ]);

  return (
    <Screen edges={['bottom']}>
      {error ? (
        <View style={styles.list}>
          <AppText danger>{error}</AppText>
          <Button title="Try again" variant="secondary" onPress={() => void load()} />
        </View>
      ) : rows === null ? (
        <AppText muted>Loading…</AppText>
      ) : rows.length === 0 ? (
        <EmptyState title="Nothing scheduled" body="Type a message in a chat, then long-press Send or choose Schedule send in the + menu." />
      ) : (
        <View style={styles.list}>
          {rows.map((r) => (
            <View key={r.clientId} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <AppText variant="label">{r.chatName}</AppText>
              <AppText numberOfLines={2}>{previewOf(r.payloadJson)}</AppText>
              <AppText variant="caption" muted>
                {r.status === 'pending' ? `Sends ${new Date(r.scheduledFor).toLocaleString()}` : 'Not sent'}
              </AppText>
              {r.status === 'failed' ? (
                <AppText variant="caption" danger>
                  {scheduleFailureText(r.failureReason)}
                </AppText>
              ) : null}
              <View style={styles.buttons}>
                <Button title={r.status === 'failed' ? 'Schedule again' : 'Change time'} variant="secondary" onPress={() => setPick(r)} disabled={busy} />
                <Button title={r.status === 'failed' ? 'Remove' : 'Cancel'} variant="secondary" onPress={() => remove(r)} disabled={busy} />
              </View>
            </View>
          ))}
        </View>
      )}
      <ActionList
        visible={pick !== null}
        title={pick?.status === 'failed' ? 'Send again at' : 'Send at'}
        actions={pick ? schedulePresets(new Date()).map((p) => ({ key: p.key, label: p.label, onPress: () => { const r = pick; setPick(null); void run(() => chatService.rescheduleMessage(r.clientId, { scheduledFor: p.date }), 'Could not reschedule'); } })) : []}
        onClose={() => setPick(null)}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  list: { gap: spacing.md },
  card: { borderWidth: 1, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.sm },
  buttons: { flexDirection: 'row', gap: spacing.sm, flexWrap: 'wrap' },
});
