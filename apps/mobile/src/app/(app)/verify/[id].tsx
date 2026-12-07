import { Stack, useLocalSearchParams } from 'expo-router';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { AppText } from '../../../components/AppText';
import { Button } from '../../../components/Button';
import { QrCode } from '../../../components/QrCode';
import { evaluateScan, type SafetyView } from '../../../chat/peerSafety';
import { formatSafetyNumber, safetyQrPayload } from '../../../crypto/safetyNumber';
import type { ConversationRow } from '../../../db/database';
import { describeError } from '../../../lib/errorMessages';
import { chatService, localDb } from '../../../services';
import { useTheme } from '../../../theme/useTheme';

export default function VerifyScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const peerUserId = decodeURIComponent(id ?? '');
  const { colors } = useTheme();
  const [view, setView] = useState<SafetyView | null>(null);
  const [peerName, setPeerName] = useState('this contact');
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const handledRef = useRef(false);

  const load = useCallback(async () => {
    try {
      setError(null);
      setView(await chatService.loadSafetyView(peerUserId));
    } catch (err) {
      setError(describeError(err));
    }
  }, [peerUserId]);

  useEffect(() => {
    void load();
    void localDb.listConversations(true).then((all: ConversationRow[]) => {
      const c = all.find((x) => x.peerUserId === peerUserId);
      if (c) setPeerName(c.peerName);
    });
  }, [load, peerUserId]);

  const startScan = async () => {
    const granted = permission?.granted ? true : (await requestPermission()).granted;
    if (!granted) {
      Alert.alert('Camera permission needed', 'Allow the camera to scan the QR code on your contact\u2019s phone.');
      return;
    }
    handledRef.current = false;
    setScanning(true);
  };

  const onScanned = async (raw: string) => {
    if (handledRef.current || !view) return;
    handledRef.current = true;
    setScanning(false);
    const result = evaluateScan(raw, view.number);
    if (result === 'match') {
      await chatService.setPeerVerified(peerUserId, view.number);
      await load();
      Alert.alert('Verified', `The safety number with ${peerName} matches.`);
    } else if (result === 'mismatch') {
      Alert.alert(
        'Does not match',
        'The code does not match your safety number. Do not trust this chat until you have checked with your contact in person.',
      );
    } else {
      Alert.alert('Not a POOKIE code', 'This QR code is not a POOKIE safety number.');
    }
  };

  const groups = view ? formatSafetyNumber(view.number) : [];

  return (
    <ScrollView style={{ backgroundColor: colors.background }} contentContainerStyle={styles.content}>
      <Stack.Screen options={{ title: 'Verify safety number' }} />
      {error ? (
        <>
          <AppText danger>{error}</AppText>
          <Button title="Try again" variant="secondary" onPress={() => void load()} />
        </>
      ) : !view ? (
        <ActivityIndicator color={colors.accent} />
      ) : (
        <>
          <View style={[styles.status, { backgroundColor: view.verified ? colors.accentSoft : colors.surface, borderColor: colors.border }]}>
            <AppText style={{ fontWeight: '700' }}>
              {view.verified ? '\u2705 Verified' : view.verificationOutdated ? '\u26A0\uFE0F Safety number changed since you verified' : 'Not verified'}
            </AppText>
            {view.changedAt && !view.verified ? (
              <AppText variant="caption" muted>
                {peerName}&apos;s keys changed. This is normal after a new phone or sign-in, but compare again to be sure.
              </AppText>
            ) : null}
          </View>

          <View style={styles.qr}>
            <QrCode value={safetyQrPayload(view.number)} />
          </View>

          <View style={styles.grid}>
            {groups.map((g, i) => (
              <AppText key={i} style={styles.digits}>
                {g}
              </AppText>
            ))}
          </View>

          <AppText variant="caption" muted style={{ textAlign: 'center' }}>
            Compare these numbers with {peerName} in person or over a call, or scan each other&apos;s code. If they
            match, your chat is end-to-end encrypted with the right keys. Nothing about verification is sent to the server.
          </AppText>

          <Button title="Scan their code" onPress={() => void startScan()} />
          {view.verified ? (
            <Button title="Remove verification" variant="secondary" onPress={() => void chatService.setPeerVerified(peerUserId, null).then(load)} />
          ) : (
            <Button
              title="Mark as verified"
              variant="secondary"
              onPress={() =>
                Alert.alert('Mark as verified?', `Only do this after you compared the numbers with ${peerName}.`, [
                  { text: 'Cancel', style: 'cancel' },
                  { text: 'Mark verified', onPress: () => void chatService.setPeerVerified(peerUserId, view.number).then(load) },
                ])
              }
            />
          )}
        </>
      )}

      <Modal visible={scanning} animationType="slide" onRequestClose={() => setScanning(false)}>
        <View style={styles.camera}>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => void onScanned(data)}
          />
          <Pressable style={styles.close} onPress={() => setScanning(false)} accessibilityLabel="Close scanner">
            <AppText style={{ color: '#fff', fontWeight: '700' }}>Close</AppText>
          </Pressable>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, gap: 16 },
  status: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 12, gap: 4 },
  qr: { alignItems: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 },
  digits: { width: '28%', textAlign: 'center', fontSize: 18, letterSpacing: 1, fontVariant: ['tabular-nums'] },
  camera: { flex: 1, backgroundColor: '#000' },
  close: { position: 'absolute', top: 56, right: 20, padding: 10, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 10 },
});
