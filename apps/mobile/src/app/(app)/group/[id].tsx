import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, View } from 'react-native';
import { canAddMembers, canRemoveMember, canSetGroupInfo } from '@pookie/shared';
import { AppText } from '../../../components/AppText';
import { Button } from '../../../components/Button';
import { Screen } from '../../../components/Screen';
import { TextField } from '../../../components/TextField';
import type { GroupMemberRow, GroupRow } from '../../../db/database';
import { describeError } from '../../../lib/errorMessages';
import { chatService, localDb } from '../../../services';
import { useAuthStore } from '../../../store/authStore';
import { useTheme } from '../../../theme/useTheme';
export default function GroupInfoScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const groupId = decodeURIComponent(id ?? '');
  const router = useRouter();
  const { colors } = useTheme();
  const me = useAuthStore((s) => s.user);
  const [group, setGroup] = useState<GroupRow | null>(null);
  const [members, setMembers] = useState<GroupMemberRow[]>([]);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [addEmails, setAddEmails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    if (!groupId) return;
    await chatService.syncGroup(groupId);
    const [g, mems] = await Promise.all([localDb.getGroup(groupId), localDb.listGroupMembers(groupId)]);
    setGroup(g);
    setMembers(mems);
    if (g) {
      setEditName(g.name);
      setEditDesc(g.description);
    }
  }, [groupId]);
  useEffect(() => {
    void reload();
    return chatService.subscribe(() => {
      void reload();
    });
  }, [reload]);
  const myRole = group?.role ?? 'member';
  const handleSaveInfo = async () => {
    if (!group || !editName.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await chatService.updateGroupInfo(group.id, editName.trim(), editDesc.trim());
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const handleAddMembers = async () => {
    if (!group || !addEmails.trim()) return;
    const list = addEmails.split(/[,\s]+/).map((e) => e.trim()).filter((e) => e.length > 0);
    if (list.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await chatService.addGroupMembersByEmail(group.id, list);
      setAddEmails('');
      await reload();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };
  const handleRemove = (target: GroupMemberRow) => {
    if (!group) return;
    Alert.alert('Remove member', 'Remove this member and rotate group sender keys?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => void chatService.removeOrLeaveGroup(group.id, target.userId).then(() => reload()).catch((err) => setError(describeError(err))) },
    ]);
  };
  const handleLeave = () => {
    if (!group || !me) return;
    Alert.alert('Leave group', 'Leave this group? Remaining members will rotate their sender keys.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: () => void chatService.removeOrLeaveGroup(group.id, me.id).then(() => router.replace('/')).catch((err) => setError(describeError(err))) },
    ]);
  };
  return (
    <Screen>
      <Stack.Screen options={{ title: group?.name ?? 'Group Info' }} />
      <FlatList
        data={members}
        keyExtractor={(item) => item.userId}
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.section}>
            <AppText variant='caption' muted>Your role: {myRole.toUpperCase()} � Key epoch: {group?.senderKeyEpoch ?? 0} � {members.length} members</AppText>
            {canSetGroupInfo(myRole) ? (
              <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
                <AppText variant='title'>Encrypted Group Info</AppText>
                <TextField label='Name' value={editName} onChangeText={setEditName} />
                <TextField label='Description' value={editDesc} onChangeText={setEditDesc} />
                <Button title='Save & Broadcast Info' onPress={() => void handleSaveInfo()} disabled={busy} />
              </View>
            ) : (
              <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
                <AppText variant='title'>{group?.name ?? 'Encrypted Group'}</AppText>
                {group?.description ? <AppText muted>{group.description}</AppText> : null}
              </View>
            )}
            {canAddMembers(myRole) ? (
              <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
                <AppText variant='title'>Add Members</AppText>
                <TextField label='Emails (comma separated)' value={addEmails} onChangeText={setAddEmails} placeholder='friend@example.com' autoCapitalize='none' />
                <Button title='Add & Share Sender Key' onPress={() => void handleAddMembers()} disabled={busy} />
              </View>
            ) : null}
            {error ? <AppText variant='caption' danger>{error}</AppText> : null}
            <AppText variant='title' style={{ marginTop: 8 }}>Members</AppText>
          </View>
        }
        renderItem={({ item }) => {
          const isMe = item.userId === me?.id;
          const removable = !isMe && canRemoveMember(myRole, item.role);
          return (
            <View style={[styles.memberRow, { borderColor: colors.border, backgroundColor: colors.surface }]}>
              <View style={{ flex: 1 }}>
                <AppText style={{ fontWeight: '600' }}>{isMe ? 'You' : item.userId}</AppText>
                <AppText variant='caption' muted>{item.role}</AppText>
              </View>
              {removable ? (<Pressable onPress={() => handleRemove(item)} style={{ paddingHorizontal: 8, paddingVertical: 4 }}><AppText variant='caption' danger style={{ fontWeight: '700' }}>Remove</AppText></Pressable>) : null}
            </View>
          );
        }}
        ListFooterComponent={<View style={{ marginTop: 16 }}><Button title='Leave Group' variant='secondary' onPress={handleLeave} /></View>}
      />
    </Screen>
  );
}
const styles = StyleSheet.create({ list: { gap: 10, paddingBottom: 32 }, section: { gap: 12 }, card: { gap: 10, padding: 12, borderRadius: 12, borderWidth: 1 }, memberRow: { flexDirection: 'row', alignItems: 'center', padding: 12, borderRadius: 12, borderWidth: 1 } });
