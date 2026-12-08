import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, FlatList, Image, Modal, Pressable, StyleSheet, View } from 'react-native';
import { parseStickerRef } from '../chat/stickerRules';
import type { LocalDatabase, SavedStickerRow } from '../db/database';
import { pickStickerFile } from '../media/pickers';
import { BUILTIN_PACK_NAME, BUILTIN_STICKERS, findBuiltin } from '../stickers/builtin';
import {
  addSavedFromFile,
  builtinDataUri,
  builtinToSendable,
  deleteSaved,
  savedFileUri,
  savedToSendable,
  stickerErrorText,
  type SendableSticker,
} from '../stickers/stickerStore';
import { radius, spacing } from '../theme/tokens';
import { useTheme } from '../theme/useTheme';
import { AppText } from './AppText';

type Tab = 'recent' | 'pookie' | 'mine' | 'gifs';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'recent', label: 'Recent' },
  { key: 'pookie', label: 'Faces' },
  { key: 'mine', label: 'My stickers' },
  { key: 'gifs', label: 'GIFs' },
];

/** One tile of the grid. `add` is the "+" tile at the start of My stickers / GIFs. */
type Tile =
  | { kind: 'add'; key: string }
  | { kind: 'item'; key: string; uri: string; saved?: SavedStickerRow; send: () => SendableSticker };

interface Props {
  visible: boolean;
  db: LocalDatabase;
  onClose: () => void;
  /** called with the chosen sticker or GIF; the sheet closes itself first */
  onSend: (item: SendableSticker) => void;
}

/** Composer sheet: Recent, built-in "Faces", My stickers and Saved GIFs (PROTOCOL.md section 25.2). All of it is local. */
export function StickerSheet({ visible, db, onClose, onSend }: Props) {
  const { colors } = useTheme();
  const [tab, setTab] = useState<Tab>('recent');
  const [saved, setSaved] = useState<SavedStickerRow[]>([]);
  const [recents, setRecents] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    try {
      const [rows, refs] = await Promise.all([db.listSavedStickers(), db.getRecentStickerRefs()]);
      setSaved(rows);
      setRecents(refs);
    } catch {
      // an empty sheet is better than a crash; the next open tries again
    }
  }, [db]);

  useEffect(() => {
    if (visible) void reload();
  }, [visible, reload]);

  const choose = (make: () => SendableSticker) => {
    try {
      const item = make();
      onClose();
      onSend(item);
    } catch (err) {
      Alert.alert('Could not use this sticker', stickerErrorText(err));
    }
  };

  const savedTile = useCallback(
    (row: SavedStickerRow): Tile => ({
      kind: 'item',
      key: `s:${row.id}`,
      uri: savedFileUri(row),
      saved: row,
      send: () => savedToSendable(row),
    }),
    [],
  );

  const tiles: Tile[] = useMemo(() => {
    try {
      switch (tab) {
        case 'pookie':
          return BUILTIN_STICKERS.map((b) => ({ kind: 'item' as const, key: `b:${b.id}`, uri: builtinDataUri(b), send: () => builtinToSendable(b) }));
        case 'mine':
          return [{ kind: 'add' as const, key: 'add' }, ...saved.filter((r) => r.kind === 'sticker').map(savedTile)];
        case 'gifs':
          return [{ kind: 'add' as const, key: 'add' }, ...saved.filter((r) => r.kind === 'gif').map(savedTile)];
        default: {
          const out: Tile[] = [];
          for (const ref of recents) {
            const parsed = parseStickerRef(ref);
            if (!parsed) continue;
            if (parsed.source === 'builtin') {
              const b = findBuiltin(parsed.id);
              if (b) out.push({ kind: 'item', key: ref, uri: builtinDataUri(b), send: () => builtinToSendable(b) });
            } else {
              const row = saved.find((r) => r.id === parsed.id);
              if (row) out.push(savedTile(row));
            }
          }
          return out;
        }
      }
    } catch {
      return [];
    }
  }, [tab, saved, recents, savedTile]);

  const addFile = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const picked = await pickStickerFile();
      if (!picked) return;
      const row = await addSavedFromFile(db, { uri: picked.uri, mime: picked.mime });
      await reload();
      setTab(row.kind === 'gif' ? 'gifs' : 'mine');
    } catch (err) {
      Alert.alert('Could not add', stickerErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = (row: SavedStickerRow) => {
    Alert.alert(row.kind === 'gif' ? 'Delete this GIF?' : 'Delete this sticker?', 'It is removed from this phone only. Messages you already sent stay as they are.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          void deleteSaved(db, row.id)
            .then(reload)
            .catch((err) => Alert.alert('Could not delete', stickerErrorText(err)));
        },
      },
    ]);
  };

  const emptyText =
    tab === 'recent'
      ? 'Stickers you send show up here.'
      : tab === 'mine'
        ? 'Tap + to add PNG or WebP stickers (up to 1 MB each). You can also long-press a sticker or photo in a chat and save it.'
        : 'Tap + to add a GIF, or long-press a GIF in a chat and save it.';

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]} onPress={() => undefined}>
          <View style={styles.tabs}>
            {TABS.map((t) => (
              <Pressable
                key={t.key}
                onPress={() => setTab(t.key)}
                style={[styles.tab, { backgroundColor: tab === t.key ? colors.accentSoft : 'transparent', borderColor: tab === t.key ? colors.accent : colors.border }]}
              >
                <AppText variant="caption" style={{ fontWeight: '700' }}>
                  {t.label}
                </AppText>
              </Pressable>
            ))}
          </View>
          {tab === 'pookie' ? (
            <AppText variant="caption" muted style={styles.packName}>
              {BUILTIN_PACK_NAME}
            </AppText>
          ) : null}
          <FlatList
            data={tiles}
            keyExtractor={(t) => t.key}
            numColumns={4}
            style={styles.grid}
            columnWrapperStyle={styles.row}
            ListEmptyComponent={
              <AppText variant="caption" muted style={styles.empty}>
                {emptyText}
              </AppText>
            }
            renderItem={({ item }) =>
              item.kind === 'add' ? (
                <Pressable onPress={() => void addFile()} style={[styles.tile, styles.addTile, { borderColor: colors.border, backgroundColor: colors.surfaceAlt }]}>
                  <AppText variant="title" muted>
                    +
                  </AppText>
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => choose(item.send)}
                  onLongPress={item.saved ? () => confirmDelete(item.saved!) : undefined}
                  delayLongPress={350}
                  style={styles.tile}
                >
                  <Image source={{ uri: item.uri }} style={styles.image} resizeMode="contain" />
                </Pressable>
              )
            }
          />
          {tab === 'mine' || tab === 'gifs' ? (
            <AppText variant="caption" muted style={styles.hint}>
              Long-press an item to delete it from this phone.
            </AppText>
          ) : null}
          <Pressable onPress={onClose} style={[styles.close, { borderTopColor: colors.border }]}>
            <AppText variant="label" muted>
              Close
            </AppText>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg, borderWidth: 1, paddingTop: spacing.md, maxHeight: '70%' },
  tabs: { flexDirection: 'row', gap: spacing.sm, paddingHorizontal: spacing.md, paddingBottom: spacing.sm, flexWrap: 'wrap' },
  tab: { borderWidth: 1, borderRadius: radius.pill, paddingHorizontal: spacing.md, paddingVertical: 6 },
  packName: { paddingHorizontal: spacing.md, paddingBottom: spacing.xs },
  grid: { paddingHorizontal: spacing.md, minHeight: 120 },
  row: { gap: spacing.sm, marginBottom: spacing.sm },
  tile: { flex: 1, aspectRatio: 1, maxWidth: '24%', alignItems: 'center', justifyContent: 'center' },
  addTile: { borderWidth: 1, borderRadius: radius.md, borderStyle: 'dashed' },
  image: { width: '100%', height: '100%' },
  empty: { textAlign: 'center', paddingVertical: spacing.xl, paddingHorizontal: spacing.lg },
  hint: { textAlign: 'center', paddingVertical: spacing.xs },
  close: { alignItems: 'center', paddingVertical: spacing.md, borderTopWidth: StyleSheet.hairlineWidth },
});
