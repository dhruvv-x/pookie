import * as Contacts from 'expo-contacts';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';

export async function pickImageOrVideo(): Promise<{
  uri: string;
  mediaKind: 'image' | 'video';
  mime: string;
  name: string;
} | null> {
  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) throw new Error('Media library permission denied');

  const res = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images', 'videos'],
    quality: 0.75,
  });
  if (res.canceled || !res.assets[0]) return null;
  const asset = res.assets[0];
  const isVideo = asset.type === 'video';
  return {
    uri: asset.uri,
    mediaKind: isVideo ? 'video' : 'image',
    mime: asset.mimeType ?? (isVideo ? 'video/mp4' : 'image/jpeg'),
    name: asset.fileName ?? (isVideo ? 'video.mp4' : 'photo.jpg'),
  };
}

export async function pickDocumentFile(): Promise<{
  uri: string;
  mime: string;
  name: string;
} | null> {
  const res = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
  if (res.canceled || !res.assets[0]) return null;
  const asset = res.assets[0];
  return {
    uri: asset.uri,
    mime: asset.mimeType ?? 'application/octet-stream',
    name: asset.name,
  };
}

export async function pickFirstContact(): Promise<{ name: string; phone?: string; email?: string } | null> {
  const perm = await Contacts.requestPermissionsAsync();
  if (!perm.granted) throw new Error('Contacts permission denied');

  const contact = await Contacts.presentContactPickerAsync();
  if (!contact) return null;
  return {
    name: contact.name || 'Shared Contact',
    phone: contact.phoneNumbers?.[0]?.number,
    email: contact.emails?.[0]?.email,
  };
}

export async function getCurrentCoords(): Promise<{ latitude: number; longitude: number }> {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (!perm.granted) throw new Error('Location permission denied');

  const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
  return {
    latitude: pos.coords.latitude,
    longitude: pos.coords.longitude,
  };
}

/** Picks one PNG, WebP or GIF file for the sticker library. The file is copied as is (no re-encoding, so a GIF keeps its frames). */
export async function pickStickerFile(): Promise<{ uri: string; mime: string; name: string } | null> {
  const res = await DocumentPicker.getDocumentAsync({
    type: ['image/png', 'image/webp', 'image/gif'],
    copyToCacheDirectory: true,
  });
  if (res.canceled || !res.assets[0]) return null;
  const asset = res.assets[0];
  const ext = asset.name.split('.').pop()?.toLowerCase();
  const guessed = ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : ext === 'png' ? 'image/png' : 'application/octet-stream';
  return { uri: asset.uri, mime: asset.mimeType && asset.mimeType !== 'application/octet-stream' ? asset.mimeType : guessed, name: asset.name };
}
