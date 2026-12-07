import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Linking, Modal, Platform, Pressable, Share, StyleSheet, View } from 'react-native';
import { useAudioPlayer } from 'expo-audio';
import { useVideoPlayer, VideoView } from 'expo-video';
import type { PlaintextPayload } from '../auth/messageCrypto';
import { AppText } from './AppText';
import { chatService } from '../services';
import { useTheme } from '../theme/useTheme';

interface Props {
  payloadJson?: string | null;
  fallbackText: string;
  isMine: boolean;
}

function AudioAttachment({ uri, durationMs, isMine }: { uri: string; durationMs?: number; isMine: boolean }) {
  const { colors } = useTheme();
  const player = useAudioPlayer(uri);
  const [playing, setPlaying] = useState(false);

  const toggle = () => {
    if (playing) {
      player.pause();
      setPlaying(false);
    } else {
      player.play();
      setPlaying(true);
    }
  };

  const secs = durationMs ? Math.max(1, Math.round(durationMs / 1000)) : 0;

  return (
    <Pressable onPress={toggle} style={styles.mediaRow}>
      <AppText style={{ color: isMine ? colors.onAccent : colors.text, fontWeight: '700' }}>
        {playing ? '? Pause Voice Note' : '? Play Voice Note'}
        {secs > 0 ? ` (${secs}s)` : ''}
      </AppText>
    </Pressable>
  );
}

function VideoAttachment({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false;
  });
  return <VideoView style={styles.videoBox} player={player} nativeControls />;
}

export function RichMessageBubble({ payloadJson, fallbackText, isMine }: Props) {
  const { colors } = useTheme();
  const [localUri, setLocalUri] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  let payload: PlaintextPayload | null = null;
  if (payloadJson) {
    try {
      payload = JSON.parse(payloadJson) as PlaintextPayload;
    } catch {
      payload = null;
    }
  }

  useEffect(() => {
    if (!payload || payload.type !== 'media') return;
    let cancelled = false;
    setLoading(true);
    setLoadErr(null);
    void chatService
      .resolveMediaUri(payload)
      .then((uri) => {
        if (!cancelled) setLocalUri(uri);
      })
      .catch(() => {
        if (!cancelled) setLoadErr('Tap to retry download');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [payloadJson]);

  const fg = isMine ? colors.onAccent : colors.text;

  if (!payload || payload.type === 'text') {
    return <AppText style={{ color: fg }}>{payload?.type === 'text' ? payload.text : fallbackText}</AppText>;
  }

  if (payload.type === 'contact') {
    return (
      <View style={styles.card}>
        <AppText style={{ color: fg, fontWeight: '700' }}>?? {payload.name}</AppText>
        {payload.phone ? <AppText variant="caption" style={{ color: fg }}>{payload.phone}</AppText> : null}
        {payload.email ? <AppText variant="caption" style={{ color: fg }}>{payload.email}</AppText> : null}
      </View>
    );
  }

  if (payload.type === 'location') {
    const openMaps = () => {
      const q = `${payload.latitude},${payload.longitude}`;
      const url = Platform.OS === 'ios' ? `http://apple.com{q}` : `https://google.com{q}`;
      void Linking.openURL(url);
    };
    return (
      <Pressable onPress={openMaps} style={styles.card}>
        <AppText style={{ color: fg, fontWeight: '700' }}>
          {payload.liveUntil ? '?? Live Location' : `?? ${payload.label || 'Shared Location'}`}
        </AppText>
        <AppText variant="caption" style={{ color: fg }}>
          {payload.latitude.toFixed(5)}, {payload.longitude.toFixed(5)} · Tap to open map
        </AppText>
      </Pressable>
    );
  }

  // Media payload
  if (loading) {
    return (
      <View style={styles.mediaRow}>
        <ActivityIndicator color={fg} size="small" />
        <AppText variant="caption" style={{ color: fg }}>Decrypting {payload.mediaKind}...</AppText>
      </View>
    );
  }

  if (loadErr || !localUri) {
    return (
      <Pressable
        onPress={() => {
          setLoadErr(null);
          setLoading(true);
          void chatService
            .resolveMediaUri(payload)
            .then(setLocalUri)
            .catch(() => setLoadErr('Tap to retry download'))
            .finally(() => setLoading(false));
        }}
      >
        <AppText style={{ color: fg }}>{loadErr ?? `?? ${payload.name}`}</AppText>
      </Pressable>
    );
  }

  if (payload.mediaKind === 'image') {
    return (
      <View style={styles.card}>
        <Pressable onPress={() => setFullscreen(true)}>
          <Image source={{ uri: localUri }} style={styles.imageThumb} resizeMode="cover" />
        </Pressable>
        {payload.caption ? <AppText style={{ color: fg, marginTop: 4 }}>{payload.caption}</AppText> : null}
        <Modal visible={fullscreen} transparent animationType="fade" onRequestClose={() => setFullscreen(false)}>
          <Pressable style={styles.modalBackdrop} onPress={() => setFullscreen(false)}>
            <Image source={{ uri: localUri }} style={styles.fullImage} resizeMode="contain" />
          </Pressable>
        </Modal>
      </View>
    );
  }

  if (payload.mediaKind === 'video') {
    return (
      <View style={styles.card}>
        <VideoAttachment uri={localUri} />
        {payload.caption ? <AppText style={{ color: fg, marginTop: 4 }}>{payload.caption}</AppText> : null}
      </View>
    );
  }

  if (payload.mediaKind === 'audio') {
    return <AudioAttachment uri={localUri} durationMs={payload.durationMs} isMine={isMine} />;
  }

  return (
    <Pressable onPress={() => void Share.share({ url: localUri, title: payload.name })} style={styles.mediaRow}>
      <AppText style={{ color: fg, fontWeight: '600' }}>?? {payload.name} (Tap to open)</AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { gap: 4 },
  mediaRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2 },
  imageThumb: { width: 210, height: 210, borderRadius: 10 },
  videoBox: { width: 220, height: 160, borderRadius: 10 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', justifyContent: 'center', alignItems: 'center' },
  fullImage: { width: '95%', height: '85%' },
});
