// Only PUBLIC values live here (they end up inside the app bundle). Never put server secrets in the mobile app.
// Metro inlines process.env.EXPO_PUBLIC_* at bundle time, so each name must be written out literally.
const rawApiUrl = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:5001';

export const config = {
  apiUrl: rawApiUrl.trim().replace(/\/+$/, ''),
  googleWebClientId: (process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ?? '').trim(),
} as const;
