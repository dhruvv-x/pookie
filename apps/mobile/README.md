# @pookie/mobile

Expo (SDK 54 line) **development build** + Expo Router + Zustand. It does NOT run in Expo Go
(react-native-libsodium and Google Sign-In are native modules).

```
src/app          screens (Expo Router): (auth)/login, (auth)/signup, (app)/index, (app)/settings
src/auth         session manager (single-flight refresh), device keys, auth service, Google
src/api          fetch wrapper + authenticated client
src/store        Zustand auth store
src/theme        tokens (one accent colour, light + dark)
src/components   Button, TextField, Skeleton, EmptyState, ...
src/testing      test helpers
```

Public config only (`apps/mobile/.env`, copy from `.env.example`):
`EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID`. Never put server secrets here.

Scripts (run from the repo root): `pnpm dev:mobile`, `pnpm mobile:align`, `pnpm typecheck`, `pnpm test`.
Full setup: `docs/MOBILE_SETUP.md`.
