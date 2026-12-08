import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, Switch, View } from 'react-native';
import { LIMITS } from '@pookie/shared';
import { buildPollDraft } from '../chat/poll';
import { radius, spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';
import { Button } from './Button';
import { TextField } from './TextField';

interface Props {
  visible: boolean;
  onClose: () => void;
  onSend: (poll: { question: string; options: string[]; multi: boolean }) => void;
}

const START_OPTIONS = ['', ''];

/** Bottom sheet to write a poll: a question, 2-12 options, and a "several answers" switch. */
export function PollComposer({ visible, onClose, onSend }: Props) {
  const { colors } = useTheme();
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState<string[]>(START_OPTIONS);
  const [multi, setMulti] = useState(false);

  const draft = buildPollDraft(question, options, multi);

  function reset() {
    setQuestion('');
    setOptions(START_OPTIONS);
    setMulti(false);
  }

  function close() {
    reset();
    onClose();
  }

  function send() {
    if (!draft) return;
    onSend(draft);
    close();
  }

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={close}>
      <KeyboardAvoidingView style={styles.backdrop} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={[styles.sheet, { backgroundColor: colors.background, borderColor: colors.border }]}>
          <AppText variant="title">New poll</AppText>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.form}>
            <TextField
              label="Question"
              value={question}
              onChangeText={setQuestion}
              maxLength={LIMITS.maxPollQuestionChars}
              placeholder="Ask something"
            />
            {options.map((value, i) => (
              <View key={i} style={styles.optionRow}>
                <View style={styles.flex}>
                  <TextField
                    label={`Option ${i + 1}`}
                    value={value}
                    onChangeText={(t) => setOptions((list) => list.map((o, j) => (j === i ? t : o)))}
                    maxLength={LIMITS.maxPollOptionChars}
                  />
                </View>
                {options.length > LIMITS.minPollOptions ? (
                  <Pressable
                    onPress={() => setOptions((list) => list.filter((_, j) => j !== i))}
                    hitSlop={10}
                    accessibilityLabel={`Remove option ${i + 1}`}
                    style={styles.remove}
                  >
                    <AppText danger>{'\u2715'}</AppText>
                  </Pressable>
                ) : null}
              </View>
            ))}
            {options.length < LIMITS.maxPollOptions ? (
              <Button title="Add option" variant="secondary" onPress={() => setOptions((list) => [...list, ''])} />
            ) : null}
            <View style={styles.switchRow}>
              <AppText>Allow several answers</AppText>
              <Switch value={multi} onValueChange={setMulti} />
            </View>
            <AppText variant="caption" muted>
              Everyone in this chat can see who voted for what. POOKIE&apos;s server cannot see the poll or the votes.
            </AppText>
          </ScrollView>
          <View style={styles.actions}>
            <View style={styles.flex}>
              <Button title="Cancel" variant="secondary" onPress={close} />
            </View>
            <View style={styles.flex}>
              <Button title="Send poll" onPress={send} disabled={!draft} />
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.45)', justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '90%',
    borderTopLeftRadius: radius.lg,
    borderTopRightRadius: radius.lg,
    borderWidth: 1,
    padding: spacing.lg,
    gap: spacing.md,
  },
  form: { gap: spacing.md, paddingBottom: spacing.md },
  optionRow: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  remove: { paddingBottom: spacing.md, paddingHorizontal: spacing.xs },
  switchRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  actions: { flexDirection: 'row', gap: spacing.md },
  flex: { flex: 1 },
});
