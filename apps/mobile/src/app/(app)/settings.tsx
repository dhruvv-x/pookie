import { Switch } from 'react-native';
import { LOCK_TIMEOUTS, type LockTimeout } from '../../lock/appLock';
import { useAppLock } from '../../lock/useAppLock';
import { appLock } from '../../services';
import { chatService, type PrivacySettings } from '../../services';
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { Alert, StyleSheet, View } from 'react-native';
import type { DeviceInfo } from '@pookie/shared';
import { SessionEndedError } from '../../api/errors';
import { AppText } from '../../components/AppText';
import { Button } from '../../components/Button';
import { Screen } from '../../components/Screen';
import { Skeleton } from '../../components/Skeleton';
import { describeError } from '../../lib/errorMessages';
import { failure, success } from '../../lib/haptics';
import { formatLastSeen } from '../../lib/time';
import { authService } from '../../services';
import { useAuthStore } from '../../store/authStore';
import { radius, spacing } from '../../theme/tokens';
import { useTheme } from '../../theme/useTheme';

export default function SettingsScreen() {
  const { colors } = useTheme();
  const user = useAuthStore((s) => s.user);
  const router = useRouter();
  const logout = useAuthStore((s) => s.logout);
  const logoutAll = useAuthStore((s) => s.logoutAll);

  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [privacy, setPrivacy] = useState<PrivacySettings | null>(null);
  const lock = useAppLock(appLock);
  const [lockBusy, setLockBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<'logout' | 'logoutAll' | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [devs, priv] = await Promise.all([authService.listDevices(), chatService.getPrivacy().catch(() => null)]);
      setDevices(devs);
      if (priv) setPrivacy(priv);
    } catch (err) {
      if (err instanceof SessionEndedError) return; // the app switches to the login screen by itself
      setError(describeError(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onRefresh() {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }

  async function toggleLock(next: boolean) {
    if (lockBusy) return;
    setLockBusy(true);
    try {
      if (next) {
        const res = await appLock.enable();
        if (res.ok) success();
        else if (res.reason === 'no_hardware') Alert.alert('App lock unavailable', 'This phone has no fingerprint, face or screen-lock hardware.');
        else if (res.reason === 'not_enrolled') Alert.alert('Set up a screen lock first', 'Add a fingerprint, face or PIN in your phone settings, then turn app lock on.');
        else failure();
      } else if (!(await appLock.disable())) {
        failure();
      }
    } finally {
      setLockBusy(false);
    }
  }

  function cycleLockTimeout() {
    const next = LOCK_TIMEOUTS[(LOCK_TIMEOUTS.indexOf(lock.timeoutSec) + 1) % LOCK_TIMEOUTS.length] as LockTimeout;
    void appLock.setTimeout(next);
  }

  function timeoutLabel(sec: LockTimeout) {
    return sec === 0 ? 'Immediately' : sec === 60 ? 'After 1 minute' : 'After 5 minutes';
  }

  function confirmRevoke(device: DeviceInfo) {
    Alert.alert('Log out this device?', `${device.name} will be signed out immediately.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Log out',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusyId(device.id);
            try {
              await authService.revokeDevice(device.id);
              success();
              setDevices((list) => (list ? list.filter((d) => d.id !== device.id) : list));
            } catch (err) {
              if (err instanceof SessionEndedError) return;
              failure();
              Alert.alert('Could not log out the device', describeError(err));
            } finally {
              setBusyId(null);
            }
          })();
        },
      },
    ]);
  }

  function warnIfUnconfirmed(serverConfirmed: boolean) {
    if (serverConfirmed) return;
    Alert.alert(
      'Logged out on this phone only',
      'The server could not be reached. This phone is logged out, but the session may stay active on the server. After you log in again, open Settings and log out the old device from the list.',
    );
  }

  function confirmLogout() {
    Alert.alert('Log out of this device?', 'Your encryption keys on this phone will be deleted.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Log out',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusyAction('logout');
            const result = await logout();
            warnIfUnconfirmed(result.serverConfirmed);
          })();
        },
      },
    ]);
  }

  function confirmLogoutAll() {
    Alert.alert('Log out of ALL devices?', 'Every phone signed in to this account, including this one, will be signed out.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Log out all',
        style: 'destructive',
        onPress: () => {
          void (async () => {
            setBusyAction('logoutAll');
            const result = await logoutAll();
            warnIfUnconfirmed(result.serverConfirmed);
          })();
        },
      },
    ]);
  }

  return (
    <Screen edges={['bottom', 'left', 'right']} refreshing={refreshing} onRefresh={() => void onRefresh()}>
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <AppText variant="label" muted>
          Account
        </AppText>
        <AppText variant="title">{user?.displayName ?? '...'}</AppText>
        <AppText muted>{user?.email ?? ''}</AppText>
      </View>

      
      {privacy ? (
        <View style={{ backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: radius.md, padding: spacing.md, gap: spacing.sm, marginBottom: spacing.md }}>
          <AppText variant="title">Privacy</AppText>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <AppText>Read Receipts</AppText>
            <Switch
              value={privacy.readReceipts}
              onValueChange={(v) => void chatService.updatePrivacy({ readReceipts: v }).then(setPrivacy)}
            />
          </View>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <AppText>Last Seen ({privacy.lastSeen})</AppText>
            <Button
              title="Cycle"
              variant="secondary"
              onPress={() => {
                const order = ['everyone', 'contacts', 'nobody'] as const;
                const next = order[(order.indexOf(privacy.lastSeen) + 1) % order.length]!;
                void chatService.updatePrivacy({ lastSeen: next }).then(setPrivacy);
              }}
            />
          </View>
        </View>
      ) : null}

      <View style={{ backgroundColor: colors.surface, borderColor: colors.border, borderWidth: 1, borderRadius: radius.md, padding: spacing.md, gap: spacing.sm, marginBottom: spacing.md }}>
        <AppText variant="title">Security</AppText>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
          <AppText>App lock (biometrics)</AppText>
          <Switch value={lock.enabled} disabled={!lock.loaded || lockBusy} onValueChange={(v) => void toggleLock(v)} />
        </View>
        {lock.enabled ? (
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <AppText>Lock: {timeoutLabel(lock.timeoutSec)}</AppText>
            <Button title="Change" variant="secondary" onPress={cycleLockTimeout} />
          </View>
        ) : null}
      </View>

      <AppText variant="title">Scheduled messages</AppText>
      <Button title="View scheduled messages" variant="secondary" onPress={() => router.push('/scheduled')} />

      <AppText variant="title">Blocked contacts</AppText>
      <Button title="Manage blocked contacts" variant="secondary" onPress={() => router.push('/blocked')} />

      <AppText variant="title">Devices</AppText>

      {devices === null && error === null ? (
        <View style={styles.list}>
          {[0, 1].map((i) => (
            <View key={i} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Skeleton width="55%" height={18} />
              <Skeleton width="35%" height={14} />
            </View>
          ))}
        </View>
      ) : null}

      {error ? (
        <View style={styles.list}>
          <AppText danger>{error}</AppText>
          <Button title="Try again" variant="secondary" onPress={() => void load()} />
        </View>
      ) : null}

      {devices ? (
        <View style={styles.list}>
          {devices.map((d) => (
            <View key={d.id} style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <View style={styles.row}>
                <View style={styles.flex}>
                  <AppText variant="label">{d.name}</AppText>
                  <AppText variant="caption" muted>
                    {d.platform === 'ios' ? 'iPhone' : 'Android'} · {d.current ? 'active now' : `last active ${formatLastSeen(d.lastSeenAt)}`}
                  </AppText>
                </View>
                {d.current ? (
                  <View style={[styles.badge, { backgroundColor: colors.accentSoft }]}>
                    <AppText variant="caption" style={{ color: colors.accent }}>
                      This device
                    </AppText>
                  </View>
                ) : (
                  <Button title="Log out" variant="danger" onPress={() => confirmRevoke(d)} loading={busyId === d.id} />
                )}
              </View>
            </View>
          ))}
        </View>
      ) : null}

      <View style={styles.actions}>
        <Button title="Log out this device" variant="secondary" onPress={confirmLogout} loading={busyAction === 'logout'} />
        <Button title="Log out all devices" variant="danger" onPress={confirmLogoutAll} loading={busyAction === 'logoutAll'} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: radius.lg, padding: spacing.lg, gap: spacing.sm },
  list: { gap: spacing.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  flex: { flex: 1, gap: 2 },
  badge: { borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: spacing.xs },
  actions: { gap: spacing.md, marginTop: spacing.lg },
});
