# Mobile setup - Hinglish walkthrough

Folder aur terminal har step mein likha hai. Sab commands **PowerShell** mein chalao.
Repo folder = `C:\Users\dhruv\Downloads\pookie-phase1` (neeche "REPO").

## 0. Pehli baar: install + versions align + commit
```powershell
cd C:\Users\dhruv\Downloads\pookie-phase1
pnpm install
pnpm mobile:align          # Expo apne SDK ke hisaab se sahi library versions set kar deta hai
pnpm install
pnpm typecheck; pnpm lint; pnpm test
git add -A
git commit -m "setup: install and align versions"
```
`pnpm-lock.yaml` badalti hai, isliye usse bhi commit karo (CI aur EAS dono ko chahiye).

## 1. Server ko phone se reachable banao
Phone `localhost` nahi dekh sakta. PC ka **LAN IP** chahiye.
```powershell
ipconfig
```
"Wireless LAN adapter Wi-Fi" ke neeche **IPv4 Address** dekho (jaise `192.168.1.23`). Phone aur PC **same Wi-Fi** par hon.

Firewall (PowerShell **Run as administrator**):
```powershell
New-NetFirewallRule -DisplayName "Pookie server 5001" -Direction Inbound -Protocol TCP -LocalPort 5001 -Action Allow -Profile Private
New-NetFirewallRule -DisplayName "Pookie Metro 8081" -Direction Inbound -Protocol TCP -LocalPort 8081 -Action Allow -Profile Private
```
Windows mein Wi-Fi network ka type **Private** hona chahiye (Settings > Network & internet > Wi-Fi > apna network > Private).

Test: server chalao (`docker compose up -d redis`, phir `pnpm dev:server`), phir **phone ke browser** mein
`http://<tumhara-IP>:5001/health` kholo. `{"ok":true}` dikhna chahiye.

(React Native app `Origin` header nahi bhejta, isliye CORS app ke liye problem nahi hai.)

## 2. Mobile .env
```powershell
cd C:\Users\dhruv\Downloads\pookie-phase1\apps\mobile
Copy-Item .env.example .env
code .env
```
VS Code mein `EXPO_PUBLIC_API_URL=http://<tumhara-IP>:5001` set karo aur save karo.
`EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` neeche step 4 ke baad bharna hai. Is file mein sirf public values aati hain.

## 3. Expo account + EAS + pehli dev build (Android)
1. https://expo.dev par free account banao.
2. Terminal (REPO\apps\mobile):
```powershell
npm install -g eas-cli
eas login
eas init
eas build --profile development --platform android
```
3. Android keystore poochhe to **Yes (generate new)**.
4. Build cloud mein banta hai: **pehli baar ~15-30 minute** (free plan mein queue bhi lag sakti hai).
5. Khatam hone par link/QR milta hai: Android phone par kholo, APK download karo, "Install unknown apps" allow karke install karo.

Package name `com.dhruv.pookie` hai (`apps/mobile/app.json`). Pehli build se pehle badalna ho to abhi badlo; Google Cloud mein **wahi** name dena hai.

## 4. Google Cloud Console (Google login)
1. https://console.cloud.google.com par jao, project dropdown > **New project** > naam `pookie` > Create.
2. Menu > **APIs & Services > OAuth consent screen** (naye UI mein "Google Auth Platform"): Get started.
   App name `Pookie`, support email apna, Audience **External**, contact email apna. Create.
3. Audience / Test users: jab tak app "Testing" mein hai, sirf **test users** login kar sakte hain. Apna Gmail add karo.
4. **Credentials > Create credentials > OAuth client ID > Application type: Web application** > name `pookie-web` > Create.
   Jo **Client ID** milta hai (`....apps.googleusercontent.com`) use copy karo. Client secret ki zaroorat nahi.
5. Is Client ID ko **do jagah** daalo (VS Code mein file kholke naya line add karo):
   - `apps/server/.env`  ->  `GOOGLE_WEB_CLIENT_ID=<client id>`
   - `apps/mobile/.env`  ->  `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID=<client id>`
   Server ko Ctrl+C karke dobara chalao.
6. **SHA-1 nikalo** (pehli build ke baad). REPO\apps\mobile mein:
```powershell
eas credentials --platform android
```
   Build profile `development` > Keystore > "Set up / view" mein **SHA1 Fingerprint** dikhega, copy karo.
7. Console > Credentials > Create credentials > OAuth client ID > **Android**: Package name `com.dhruv.pookie`,
   SHA-1 wahi jo mila. Create. (Optional: is Android client ID ko server `.env` mein `GOOGLE_ANDROID_CLIENT_ID=` ke naam se daal sakte ho.)
   App ko dobara build karne ki zaroorat nahi; Google ko 5-10 minute lag sakte hain.

**Dhyan:** agar email pehle password se register hai aur wahi email Google se login karoge, to **Google jeet-ta hai**:
password hata diya jata hai aur us account ke saare purane sessions logout ho jaate hain (app ye bata bhi deta hai).

## 5. App chalana
```powershell
cd C:\Users\dhruv\Downloads\pookie-phase1
pnpm dev:mobile
```
Phone par installed **Pookie** app kholo > Metro ka QR scan karo / URL daalo. `.env` badli ho to Metro ko Ctrl+C karke
`pnpm --filter @pookie/mobile exec expo start --dev-client -c` se chalao.

## 6. Test checklist (Done criteria)
1. Signup (email) > Home. App poori band karke dobara kholo > abhi bhi login.
2. Settings > Devices mein "This device" dikhe.
3. `pnpm second-device` (REPO se): apna email/password daalo, phone ki list dikhegi, phone ka number daalo (logout).
   Phone par Settings mein neeche kheencho (refresh) ya app background se wapas lao > login screen aana chahiye.
4. Phir login karo > Settings > **Log out all devices** > login screen.
5. Google se login (step 4 poora hone ke baad).
6. `pnpm test` (shared + mobile + server, poori suite) pass.

## Phase 6: push notifications (wake-up pushes)
Push pe sirf ek constant "sync" signal jaata hai (koi text / sender / chat id nahi). App jaagkar khud sync + decrypt karta hai.

1. Naya native module aaya hai (`expo-task-manager`, `expo-notifications` plugin, iOS background mode), isliye **nayi dev build zaroori hai**:
```powershell
pnpm install
cd apps\mobile
eas build --profile development --platform android
```
2. **Android / FCM:** Firebase console mein project banao, Android app add karo (package `com.dhruv.pookie`), `google-services.json` download karke
   `apps/mobile/google-services.json` mein rakho aur `app.json` ke `android` mein `"googleServicesFile": "./google-services.json"` jodo.
   Phir FCM V1 service-account key Expo ko do: `eas credentials` > Android > Google Service Account > "FCM V1".
   (Ye file commit mat karo agar private rakhna ho; EAS secret file bhi use kar sakte ho.)
3. **iOS:** `eas credentials` APNs key khud bana deta hai (Apple Developer account chahiye).
4. Server `.env` mein (optional) `EXPO_ACCESS_TOKEN=` aur `PUSH_ENABLED=true`. Server ko internet se `https://exp.host` tak jaana aana chahiye.
5. Test: do phones/accounts, receiver app ko **kill** karo, dusre phone se message bhejo. "New encrypted message" aana chahiye.
   Emulator par push token nahi milta (sirf real device).

## Kab nayi dev build chahiye, kab nahi
- **Sirf `.ts` / `.tsx` badla** (screens, chat logic, crypto): nayi build NAHI chahiye. Metro reload kaafi hai.
- **`apps/mobile/package.json` mein naya native package, ya `app.json` ke `plugins` / permissions badle:** nayi dev build chahiye
  (`eas build --profile development --platform android`, folder `REPO\apps\mobile`).
- `app.json` ke abhi ke plugins: `expo-router`, `expo-build-properties`, Google Sign-In, `expo-sqlite` (SQLCipher),
  `expo-camera`, `expo-local-authentication`, `expo-notifications`.
- Stickers / GIF (PROTOCOL section 25) platform ka `Image` use karte hain, naya native module nahi.
- Phone par pure-JS crypto (`src/auth/cryptoCompat.ts`, PROTOCOL section 13) chalta hai, iske liye bhi nayi build nahi chahiye.

## Har patch ke baad check (PowerShell, REPO folder)
```powershell
$steps = @(
  @('lint','pnpm lint'),
  @('shared build','pnpm --filter @pookie/shared build'),
  @('shared test','pnpm --filter @pookie/shared test'),
  @('mobile test','pnpm --filter @pookie/mobile test'),
  @('mobile tsc','pnpm --filter @pookie/mobile exec tsc --noEmit'),
  @('server tsc','pnpm --filter @pookie/server exec tsc --noEmit'),
  @('server test','pnpm --filter @pookie/server test')
)
foreach ($s in $steps) {
  Invoke-Expression $s[1]
  if ($LASTEXITCODE -eq 0) { "PASS: $($s[0])" } else { "FAIL: $($s[0])" }
}
```
Commit se pehle `git status --short` dekho: `.env` ya `google-services.json` staged nahi hone chahiye.

## Phone test checklist (Phase 7 se 13)
Unit tests in sab ko cover karte hain, par asli phone par inhe ek baar chalao:
1. **Push:** receiver app kill karo, dusre phone se message bhejo (Phase 6 ka step 5).
2. **App lock:** Settings mein on karo, app background se wapas lao, biometric maange.
3. **QR / safety number:** chat > verify, dusre phone ka QR scan.
4. **Group:** group banao, text, photo, contact, location bhejo; ek member hatao, baaki ko message jaaye.
5. **Scheduled:** send-later preset se bhejo, time badlo, cancel karo (Settings > Scheduled).
6. **Stickers / GIF:** built-in sticker bhejo, GIF save karke bhejo (animate hota hai ya nahi dekho), long-press se delete.
7. **Prekey rotation (PROTOCOL section 26):** asli rotation 7 din mein hota hai. Test ke liye `PREKEY.rotateDays` ko
   `packages/shared/src/constants.ts` mein temporarily chhota karo (jaise `0.001`), `pnpm --filter @pookie/shared build`
   chalao, app dobara kholo, 2 messages bhejo/receive karo. Test ke baad value wapas `7` karo. Ye badlav commit mat karo.
