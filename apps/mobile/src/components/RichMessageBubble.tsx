import { useEffect, useState } from 'react';
import { ActivityIndicator, Image, Linking, Modal, Platform, Pressable, Share, StyleSheet, View } from 'react-native';
import { useAudioPlayer } from 'expo-audio';
import { useVideoPlayer, VideoView } from 'expo-video';
import { effectiveDisplay, payloadSchema, type PlaintextPayload } from '@pookie/shared';
import { fitBox } from '../chat/stickerRules';
import { AppText } from './AppText';
import { PollBubble } from './PollBubble';
import type { PollVoteRow } from '../db/database';
import { chatService } from '../services';
import { useTheme } from '../theme/useTheme';

interface Props {
  payloadJson?: string | null;
  fallbackText: string;
  isMine: boolean;
  /** polls only */
  myId?: string;
  pollVotes?: PollVoteRow[];
  onPollVote?: (choices: number[]) => void;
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
        {playing ? '\u23F8 Pause voice note' : '\u25B6 Play voice note'}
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

export function RichMessageBubble({ payloadJson, fallbackText, isMine, myId = '', pollVotes, onPollVote }: Props) {
  const { colors } = useTheme();
  const [localUri, setLocalUri] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  let payload: PlaintextPayload | null = null;
  if (payloadJson) {
    try {
      const parsed = payloadSchema.safeParse(JSON.parse(payloadJson));
      payload = parsed.success ? parsed.data : null;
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

  if (payload.type === 'poll') {
    return <PollBubble poll={payload} votes={pollVotes ?? []} myId={myId} isMine={isMine} onVote={onPollVote} />;
  }

  if (payload.type === 'contact') {
    return (
      <View style={styles.card}>
        <AppText style={{ color: fg, fontWeight: '700' }}>{'\u{1F464}'} {payload.name}</AppText>
        {payload.phone ? <AppText variant="caption" style={{ color: fg }}>{payload.phone}</AppText> : null}
        {payload.email ? <AppText variant="caption" style={{ color: fg }}>{payload.email}</AppText> : null}
      </View>
    );
  }

  if (payload.type === 'location') {
    const openMaps = () => {
      const q = `${payload.latitude},${payload.longitude}`;
      const url =
        Platform.OS === 'ios'
          ? `https://maps.apple.com/?ll=${q}&q=${encodeURIComponent(payload.label || 'Location')}`
          : `https://www.google.com/maps/search/?api=1&query=${q}`;
      void Linking.openURL(url);
    };
    return (
      <Pressable onPress={openMaps} style={styles.card}>
        <AppText style={{ color: fg, fontWeight: '700' }}>
          {payload.liveUntil ? '\u{1F4CD} Live location' : `\u{1F4CD} ${payload.label || 'Shared location'}`}
        </AppText>
        <AppText variant="caption" style={{ color: fg }}>
          {payload.latitude.toFixed(5)}, {payload.longitude.toFixed(5)} {'\u00b7'} Tap to open map
        </AppText>
      </Pressable>
    );
  }

  // Control payloads are never stored as bubbles; be defensive anyway.
  if (payload.type !== 'media') return <AppText style={{ color: fg }}>{fallbackText}</AppText>;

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
        <AppText style={{ color: fg }}>{loadErr ?? `\u{1F4C4} ${payload.name}`}</AppText>
      </Pressable>
    );
  }

  if (payload.mediaKind === 'image') {
    // Sticker / GIF (PROTOCOL.md section 25): sized by the sender's width/height; a payload that breaks the rules falls through to a plain photo.
    const display = effectiveDisplay(payload);
    if (display) {
      const box = fitBox(payload.width ?? 1, payload.height ?? 1, display === 'sticker' ? STICKER_MAX : GIF_MAX);
      return (
        <View style={styles.card}>
          <Pressable onPress={display === 'gif' ? () => setFullscreen(true) : undefined}>
            <Image source={{ uri: localUri }} style={{ width: box.width, height: box.height, borderRadius: display === 'gif' ? 10 : 0 }} resizeMode="contain" />
          </Pressable>
          {display === 'gif' ? (
            <Modal visible={fullscreen} transparent animationType="fade" onRequestClose={() => setFullscreen(false)}>
              <Pressable style={styles.modalBackdrop} onPress={() => setFullscreen(false)}>
                <Image source={{ uri: localUri }} style={styles.fullImage} resizeMode="contain" />
              </Pressable>
            </Modal>
          ) : null}
        </View>
      );
    }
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
      <AppText style={{ color: fg, fontWeight: '600' }}>{'\u{1F4C4}'} {payload.name} (tap to open)</AppText>
    </Pressable>
  );
}

/** longest side of a sticker / GIF in the chat, in dp */
const STICKER_MAX = 150;
const GIF_MAX = 220;

const styles = StyleSheet.create({
  card: { gap: 4 },
  mediaRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 2 },
  imageThumb: { width: 210, height: 210, borderRadius: 10 },
  videoBox: { width: 220, height: 160, borderRadius: 10 },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.92)', justifyContent: 'center', alignItems: 'center' },
  fullImage: { width: '95%', height: '85%' },
});
