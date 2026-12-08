# POOKIE Protocol v1

Status: design for Phases 3-10. Implementations MUST follow this document;
change the doc first, then the code. Bump `PROTOCOL_VERSION` on breaking changes.

## 1. Goals and non-goals

**Goals:** the server never sees plaintext of messages, media, voice notes,
polls, locations, reactions or edits. Multi-device. Groups. Offline-first.

**Non-goals (v1):** full Double Ratchet / post-compromise security, sealed
sender, metadata hiding, deniability. See "Known limitations".

## 2. Keys (per DEVICE, not per user)

| Key | Type | Purpose | Where |
|---|---|---|---|
| Identity key | X25519 | key agreement | private: SecureStore, public: server |
| Signing key | Ed25519 | signatures, group sender-key auth | private: SecureStore, public: server |
| identityKeySignature | Ed25519 sig over identity public key | binds the two keys | uploaded with device |
| Local DB key | 32 random bytes | SQLCipher key | SecureStore only |

Private keys never leave the device and are never backed up to the server.
A new login creates a new device with new keys (history is NOT transferable
in v1; the new device only sees messages sent after it was registered).

## 3. 1:1 messages

Sender has plaintext `P` and the list of target devices
`D = all active devices of recipient + all OTHER active devices of sender`
(fetched from the server; the sender verifies `identityKeySignature`).

For each device `d` in `D`:

1. `(eph_sk, eph_pk) = X25519 keypair` (fresh per message per device)
2. `shared = X25519(eph_sk, d.identityKey)`
3. `key = HKDF-SHA256(ikm = shared, salt = eph_pk || d.identityKey, info = "pookie-v1-msg", len = 32)`
4. `nonce = random(24)`
5. `ciphertext = XChaCha20-Poly1305(key, nonce, P, ad = senderDeviceId || recipientDeviceId || clientId)`
6. Envelope = `{ deviceId, ephemeralPublicKey, nonce, ciphertext }`

Wire: `sendDirectMessageSchema` in `packages/shared`. The server validates that
the envelope set is EXACTLY `D` (no duplicate, unknown/revoked or missing device;
otherwise `409 device_set_changed` and the client refetches the device list,
re-encrypts and retries with the same `clientId`), and splits envelopes into two
inbox entries (see 6). The sending device never gets an envelope for itself.

**Phase 13:** an envelope may carry a `prekeyId`; then step 2 uses the device's rotating signed prekey instead of its
identity key (section 26). Without `prekeyId` the steps above apply unchanged.

Plaintext `P` is a versioned, typed payload (text / image / voice / poll /
location / reaction / edit / delete / receipts ...). The real type exists only
inside `P`.

## 4. Message classes (what the server may know)

The server stores only a coarse class: `text`, `media`, `control`. Everything
else (image vs voice vs poll vs location, reactions, edits, deletes) is inside
the ciphertext. `control` is used for edits, deletes, reactions, disappearing-timer changes and
key messages so that they are indistinguishable from each other. Section 18 defines the Phase 7 payloads and section 19 the group key messages (`skd`, `groupinfo`), which are also `control`. Section 23 adds `poll` (class `text`) and `poll_vote` (class `control`).

## 5. Groups (sender keys)

Each member device owns, per group and per `senderKeyEpoch`:

- a random 32-byte **chain key** `CK_0`
- an Ed25519 **signing key** (the device signing key is reused; signature covers payload + epoch + index)

Message `i`: `MK_i = HMAC(CK_i, 0x01)`, `CK_{i+1} = HMAC(CK_i, 0x02)`;
`ciphertext = XChaCha20-Poly1305(MK_i, nonce, P)`; sender signs
`(groupId, epoch, i, nonce, ciphertext)`. One ciphertext for the whole group
(`groupPayloadSchema`).

Distribution: the chain key is sent to every member device through the 1:1
channel (section 3) as a `control` message. A new member receives the
current chain keys from existing members. Receivers keep a bounded window of
skipped message keys for out-of-order delivery.

Rotation: when a member is removed (or leaves), the server increments
`Group.senderKeyEpoch`. Every remaining member generates a new chain key and
redistributes. Messages under an old epoch are not accepted after a grace period.

## 6. Server inbox and sync

One logical message becomes one `Message` document per receiving user's inbox
(including the sender's own inbox, so the sender's other devices receive it).
Each inbox has a monotonic `seq` (`Counter`, atomic `$inc`).

- Live: `message:new` push.
- Reconnect/new session: `sync:request { afterSeq }` returns up to 200 entries
  with `seq > afterSeq` plus `hasMore`. The client persists the highest `seq`
  it stored.
- Idempotency: unique `(owner, sender, clientId)`. A retry with the same
  `clientId` returns the existing message (never a duplicate).
- Retention: undelivered ciphertext expires after `MESSAGE_RETENTION_DAYS`
  (Mongo TTL on `expiresAt`). Disappearing timers use the same field.

## 7. Receipts

- `sent`: server stored the message.
- `delivered`: a recipient DEVICE sent `message:delivered { seqs }` after
  durably writing the message locally (not merely "user is online").
- `read`: recipient sent `message:read` and has read receipts enabled.

## 8. Media

1. Client compresses, picks random `fileKey` (32 bytes).
2. Encrypts with libsodium `crypto_secretstream_xchacha20poly1305` in 64 KiB
   chunks; thumbnail encrypted separately with its own key.
3. Uploads ciphertext via S3/R2 multipart (5 MiB parts, resumable).
4. Sends `{ mediaId, fileKey, thumbKey, sha256, size, mime, name }` inside the
   E2EE message payload.
5. Download: server returns a short-lived presigned URL only to users in
   `Media.allowedUsers`. Client verifies sha256, then decrypts.

The server sees blob size and upload/download timing, never the content or key.

Media endpoints (v1 implementation): `POST /api/media/upload?peerId=` takes the raw ciphertext
(`application/octet-stream`) and returns `{ mediaId, sizeBytes }`; `GET /api/media/:id` returns the
ciphertext only to users in `Media.allowedUsers` (uploader + peer). Blobs sit behind a `BlobStore`
interface (local disk now, S3/R2 later). The v1 client encrypts the whole file with one
XChaCha20-Poly1305 call (key + nonce inside the E2EE payload); chunked secretstream, thumbnails and
resumable multipart upload from the list above are a later upgrade.

**Group media.** In a group chat the blob is uploaded with `POST /api/media/upload?groupId=<id>` instead of
`?peerId=<id>`. Exactly one of `peerId` and `groupId` must be given (otherwise `400`).
- The uploader must be an ACTIVE member of the group, otherwise `404 Group not found` (so non-members cannot probe
  group ids). The server stores `Media.group = <id>` and `allowedUsers = [uploader]`.
- `GET /api/media/:id` is allowed for users in `allowedUsers` and, when `Media.group` is set, for every CURRENT
  active member of that group. Membership is checked at download time, so a member who was removed or left loses
  access to the blob immediately. A member added later may fetch the ciphertext but cannot decrypt it: `fileKey` and
  `nonce` exist only inside group messages of epochs they hold no key for (section 19).
- `fileKey` and `nonce` travel inside the group-encrypted `media` payload (section 19), never to the server.
- The server learns nothing new: it already knows the group id and member list (section 19) and sees blob size and
  upload/download timing (above).

**Blob lifetime and cleanup (Phase 11c).**
- `POST /api/media/upload` takes an optional `expiresInSeconds` (positive integer). The device sends the chat's
  disappearing timer (section 18.4) when one is set. `Media.expiresAt = upload time + min(MESSAGE_RETENTION_DAYS,
  expiresInSeconds)`; without it, `MESSAGE_RETENTION_DAYS`. A bad value is `400`. The server already learns this
  lifetime from `expiresInSeconds` on the message itself (section 18.5), so nothing new leaks.
- The Mongo TTL index removes the `Media` row at `expiresAt`. From then on `GET /api/media/:id` answers `404`, so the
  blob is unreachable at once. The ciphertext FILE is removed by a background sweep, because a TTL index cannot
  touch the blob store.
- **Orphan sweep.** Every 5 minutes each server instance lists the blob store and deletes every blob that has no
  `Media` row and is older than 30 minutes (the grace covers an upload that is still being registered, and a crash
  between storing the bytes and writing the row). At most 500 blobs are deleted per run. If the database cannot be
  read, nothing is deleted. Deleting is idempotent, so several instances running the sweep at the same time is safe.
- A blob whose message was never sent (upload, then cancel) stays until `expiresAt`: the server is blind and cannot
  tell which blob belongs to which message.

## 9. Scheduled messages

Encrypted on the device at schedule time and stored as ciphertext (`ScheduledMessage`); the server releases it at
`scheduledFor` through the normal send path. Details, endpoints and failure handling: section 24.

## 10. Push notifications

Data-only, high priority. Payload contains no plaintext, no sender name,
no conversation id: only `{ type: "sync" }`. The app wakes, runs
`sync:request`, decrypts locally and shows a generic local notification (`expo-notifications`).
iOS limitation: background wake for data-only pushes is best-effort and can be
throttled. v1 accepts this; a Notification Service Extension that decrypts
in-extension is a later hardening step. Details of the v1 implementation are in section 17.

## 11. Key verification (Phase 10)

Safety numbers let two people check that nobody swapped the keys the server hands out. Scope: 1:1 chats.

**Key set.** `K(U)` = the identity public keys (raw 32 bytes, section 2) of all ACTIVE devices of user `U`, sorted
bytewise ascending, duplicates removed. Keys are per device (section 2), so the number covers every device of both people
and changes when either person adds or removes a device.

**Fingerprint of one user** (30 digits). `input = utf8(userId) || 0x00 || K(U)[0] || K(U)[1] || ...`.
`h = SHA-512("pookie-v1-safety" || input)`, then `h = SHA-512(h || input)` repeated until 5200 hashes were computed in
total. Take the first 30 bytes of `h` as six 5-byte groups; each group is read as a big-endian unsigned integer and
reduced modulo 100000, then written as 5 digits with leading zeros.

**Safety number** (60 digits). The two 30-digit strings, sorted ascending as strings, concatenated. Both people compute
the same value. It is shown as 12 groups of 5 digits.

**QR code.** Payload `pookie-sn1:` + the 60 digits. A scanner that reads a payload equal to its own number marks the
chat as verified. A different number is shown as a mismatch and nothing is stored.

**Verified state (local only).** The app stores the 60-digit number the user confirmed (`verifiedNumber`). A chat counts
as verified only while the CURRENT number still equals it, so any key or device change drops the verification
automatically. Nothing about verification is sent to the server or the peer.

**Key-change warning.** The app keeps the peer's last seen key set in the local database (`peer_keys`). Every time it
gets the peer's active device list (contact lookup, sending, opening the chat or the verify screen) it compares:
- first time: stored silently (trust on first use);
- same set: nothing;
- different set: the new set is stored, the change is flagged, and the chat shows a banner "Safety number changed"
  until the user opens the verify screen or dismisses it. A change is normal when the peer signs in on a new phone or
  signs out of one; it is also what a malicious server swapping keys would look like, which is why verifying matters.
A peer with no active device at all never overwrites the stored set.

**Server.** `GET /api/users/:id/devices` (authenticated, rate limited) returns the public key material of the
user's active devices, the same fields as contact lookup: `{ devices: [{ id, deviceId, platform, identityKey, signingKey,
identityKeySignature }] }`. `404` for an unknown id. It is also how a client gets its OWN device keys.

**Screens (Phase 10a2).** The chat header of a 1:1 chat has a "Verify" button that opens the verify screen for the peer.
The screen fetches `GET /api/users/:id/devices` for BOTH people (own id included), records the peer key set (see
above), computes the safety number locally (SHA-512 over the native libsodium `crypto_hash`) and shows it as 12 groups of 5
digits plus a QR code of `pookie-sn1:<60 digits>`. The QR is drawn on the device by a pure JavaScript encoder; nothing is
sent anywhere to make it.
- **Scan:** `expo-camera` reads QR codes only. A payload that is not `pookie-sn1:` + 60 digits is rejected. A payload equal
  to the own number stores `verifiedNumber` (green "Verified"); a different one shows "Does not match" and stores
  nothing. Camera frames are never saved or sent; the camera permission is asked only when the user taps Scan.
- **Manual:** "Mark as verified" (after comparing the digits in person or over another channel) stores the current
  number; "Remove verification" clears it.
- **Banner:** the chat shows "Safety number changed" while `peer_keys.acknowledged = 0`. Opening the verify screen or
  tapping Dismiss acknowledges it (a dismissed change is NOT a verification). The chat refreshes the peer key set when it
  opens, so a change is noticed even before the next message is sent.
- A chat is shown as verified only while the CURRENT number equals `verifiedNumber`; if it differs (keys changed since)
  the verify screen says so and offers to verify again.

Limits: trust on first use means a server that lies at first contact is only caught when the two people compare
numbers. Verification covers the keys at the time of the comparison.

## 12. What the server can see (metadata)

| Visible to server | Notes |
|---|---|
| Who talks to whom, and when | sender/recipient ids, timestamps |
| Message size, class (`text`/`media`/`control`) | padding is NOT implemented |
| Group membership and roles, group epoch | needed for fan-out. Group name, description and avatar are NOT visible (section 19) |
| Device list, platform, push token (`Device.fcmToken`), last seen | |
| Public signed prekey of each device, its id and the time it was rotated (Phase 13) | public keys only, section 26 |
| Which user's device list a client fetches | `GET /api/users/:id/devices` returns public keys only; same exposure as sending a message |
| When a device is woken by a push (timing only) | also visible to Expo / Google (FCM) / Apple (APNs), who see the token and the constant payload, never content |
| Email address, display name, about | email is the account identifier and the contact-discovery key (exact match only) |
| Whether the account has a password and/or a linked Google account | password is stored only as a bcrypt hash |
| Media blob size and access times | |
| Disappearing timer length of a message | `expiresAt` = now + timer (section 6). Whether a chat has a timer is therefore visible, the setting itself travels as a `control` message |
| That a `control` message was sent (and when) | not whether it is an edit, delete, reaction or timer change |
| Presence/typing (ephemeral, to shared-chat users only) | |
| Block list | |
| A scheduled message: recipient or group, class, size and the release time, until it is sent, cancelled or failed | the text and the ciphertext are deleted when it is done (section 24) |
| Reports: only what the reporter chose to attach | |

NOT visible: message text, media content, voice, polls, locations, reactions,
edits, deletes, replies/quotes, forwards, stars, file names, mime types, captions, local search queries (section 20).

## 13. Known limitations (honest list)

1. **No full forward secrecy.** A fresh sender ephemeral key protects against
   compromise of the SENDER'S key only. Because the recipient's identity key is
   long-term, anyone who later steals a recipient device's private key can
   decrypt stored past ciphertext addressed to it. Phase 13 (section 26) adds
   rotating signed prekeys, which closes most of this gap. Still open: one-time prekeys and Double Ratchet.
2. **No post-compromise security** (no ratchet).
3. **Key transparency is absent:** a malicious server could serve a wrong
   public key. Mitigation: safety numbers / QR verification and key-change warnings.
4. **No history transfer** to a new device.
5. **Metadata is visible** (section 12). Sealed sender and padding are out of scope.
6. Local DB is encrypted at rest (SQLCipher) but unlocked while the app runs. The optional app lock (section 22) only gates the screen; it does not re-encrypt the database.

- **Pure-JS primitives on the phone.** The phone's native libsodium module has no raw X25519, HMAC-SHA256 or SHA-512, so the
  app supplies exact pure-JS versions (`apps/mobile/src/auth/cryptoCompat.ts`, tested against libsodium and the RFC 7748
  vectors). The wire format does not change. The BigInt X25519 is not constant time, so a program that can time code ON the
  phone could in theory learn an ephemeral or prekey secret. The native function is used whenever it exists.

## 14. Authentication and sessions (Phase 2a)

Identity is **email + password** or **Google Sign-In**. There is no phone number and no Firebase.

- **Access token:** JWT, HS256 (algorithm pinned on verify), 15 minutes, claims `sub` = user id, `did` = server device id.
- **Refresh token:** 256 random bits, only its SHA-256 is stored. Every use rotates it (new token, same `family`).
  Presenting a token that was already used or revoked is treated as theft: the whole family and that device
  session are revoked. A client that loses the response of a refresh call will therefore have to log in again.
- **Immediate logout:** every authenticated request (and the future socket handshake) also checks that the device
  row is not revoked, so a logout does not wait for the 15 minutes.
- **Devices:** max 5 active per user. The server verifies that `identityKeySignature` is a valid Ed25519 signature,
  by `signingKey`, over `identityKey`, and rejects the device otherwise. A device uuid cannot be taken over by another user.
- **Google:** ID token verified against `GOOGLE_WEB_CLIENT_ID` (+ optional Android id), `email_verified` must be true.
  If the verified email already belongs to a **password** account, **Google wins**: the Google id is linked, the password
  is deleted and every existing session of that account is revoked. This stops someone who registered a victim's
  email with a password from keeping access once the real owner signs in with Google.
- **Login errors** are identical for unknown email, wrong password and Google-only accounts, and a bcrypt comparison
  always runs. Login and register are rate limited per IP and per email.
- **Contact lookup:** `GET /api/users/lookup?email=` is exact match only (no prefix/regex), authenticated and rate limited.
  It returns the user's id, display name and active device public keys (used for fan-out in Phase 3).

Known tradeoffs / backlog:
- Register answers `409 email_taken` for an existing email (user enumeration). A generic answer needs email verification.
- Emails are **not verified** on password sign-up (Google emails are). Until verification exists, lookup can return an
  account whose owner never proved the address; Google-wins limits the damage. Email verification and password reset are backlog.
- Rate limits are per IP/email/user and live in Redis; there is no account lockout.

## 15. Mobile session handling (Phase 2b)

Where things live on the phone (all in SecureStore: Keychain on iOS, Keystore-backed storage on Android,
`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` so nothing is copied to another device by a backup):

| Key | Content |
|---|---|
| `pookie.session` | access token, refresh token, access expiry (device clock), server device id, snapshot of the user (for offline start) |
| `pookie.device` | client device uuid, X25519 + Ed25519 **private** keys, the public keys and the identity-key signature |

Rules the app follows:

1. **First login creates the device identity.** X25519 (`crypto_box_keypair`) + Ed25519 (`crypto_sign_keypair`);
   the Ed25519 key signs the RAW 32 identity-key bytes. Only the public keys and the signature are uploaded in `device`.
   Private keys never leave SecureStore and are never logged or sent.
2. **Refresh is single-flight.** All concurrent callers share ONE `POST /api/auth/refresh`. The new refresh token is
   written to SecureStore BEFORE it is used. A caller that holds a stale access token does not rotate again.
3. **A lost refresh response is not replayed.** On network errors the session is kept and the user can retry; if the
   server had already rotated the token, the next attempt gets 401 and the session ends cleanly (login screen).
   If the new token cannot be saved to SecureStore, the session ends (the old token is useless after rotation).
4. **Error handling on authenticated calls:** `token_expired` -> one refresh + one retry. `session_revoked`,
   `invalid_token`, `unauthorized` (or a second `token_expired`) -> the session is dead: tokens AND the device uuid + keys
   are deleted and the login screen is shown. There is no refresh after `session_revoked`.
5. **Logout (this device / all devices)** calls the server, then deletes tokens AND the device uuid + keys, so another
   person logging in on the same phone starts with a fresh identity (no `device_id_conflict`). If the server cannot be
   reached the phone is still wiped, and the user is told that the session may stay active on the server until it is
   removed from another device (Settings > Devices).
6. **`device_id_conflict`** on login/register: new uuid + new keys, retried exactly once.
7. **Google Sign-In (Android)** sends the Google ID token (audience = the Web client id). If the verified email already
   belongs to a password account, Google wins (section 14): the app tells the user that the password was removed and
   other devices were signed out. On logout the Google account choice is cleared too.
8. **Immediate effect of a remote logout:** the phone learns about it on its next authenticated call (the app also
   asks `/api/auth/me` whenever it returns to the foreground). Realtime push of this event comes with sockets (Phase 3).

Known limitations: on iOS the Keychain survives an app reinstall, so a reinstall can restore a still-valid session.
The Android dev build allows plain `http://` to the dev server (`usesCleartextTraffic`); production builds must use HTTPS
and turn that flag off (Phase 11).

## 16. Realtime (Phase 3a)

Socket.IO on the API server (+ Redis adapter). Handshake: `io(url, { auth: { token: accessToken } })`; same checks
as HTTP (valid JWT AND device not revoked). A rejected handshake is a `connect_error` whose `message` is the code
(`token_expired` -> refresh and reconnect; `session_revoked`/`invalid_token` -> log out). Every socket joins
`user:<userId>` and `device:<deviceDbId>`.

| Client -> server | Ack / effect |
|---|---|
| `message:sendDirect` | `{ok:true,data:{messageId,seq}}` or `{ok:false,error:code}`. `seq` = seq of the copy in the SENDER'S inbox, `0` if the sender has no other device. Idempotent on `clientId` (a retry returns the same ids and pushes nothing twice). |
| `sync:request {afterSeq,limit}` | `{messages,hasMore}`. Call after every (re)connect and on push wake-up. |
| `message:delivered {seqs}` | sent -> delivered, sender gets `message:status`. |
| `message:read {conversationId,upToSeq}` | -> read, sender gets `message:status`. (Read-receipt privacy toggle: Phase 4.) |
| `typing {to,isTyping}` | forwarded, never stored; dropped silently if the recipient blocked the sender. |

Server -> client: `message:new` (to the recipient's devices and to the sender's OTHER devices), `message:status`,
`typing`, `session:revoked {reason}` (then the device's sockets are closed).

Error codes: `bad_request`, `session_revoked`, `recipient_not_found`, `recipient_no_devices`, `device_set_changed`,
`too_large`, `rate_limited`, `internal`.

Rules for clients:
- A synced entry may have no envelope for this device (it is the sender's own copy made for its OTHER devices, or the
  device registered later). Skip it, but still advance the stored cursor.
- Persist `message:new`/sync results BEFORE sending `message:delivered`.
- Blocked senders get a normal ack and nothing is delivered (they cannot tell).
- Disappearing timers and retention share `expiresAt` = now + min(retention, timer). A device that does not sync
  within `MESSAGE_RETENTION_DAYS` loses the message.

Limits per minute: sendDirect 60/user, sync 30/device, delivered 120/user, read 120/user, typing 120/user.
Counters live in Redis and fail open if Redis is down.

Known limitation: `seq` is allocated before the insert, so under heavy concurrency entry N+1 can become visible a
moment before N. Clients should sync with a small overlap (`afterSeq = lastSeq - 20`) and dedupe by `messageId`.

## 17. Push wake-ups (Phase 6)

**Registering a token.** After login (and on every app start) the app asks for notification permission, obtains its
Expo push token (`ExponentPushToken[...]`) and calls `PATCH /api/devices/push-token` with `{ "token": "<token>" }`
(`pushTokenSchema` in `packages/shared`). `{ "token": null }` unregisters (sent when the user withdraws the permission).
The server stores it in `Device.fcmToken` of the device named by the JWT (`did`), so a device can only change its own
token. A token belongs to exactly one device row: saving it clears it from every other row (a phone that switched
accounts must not keep waking the old account's device). A revoked device cannot set a token (`404`) and is never pushed.

**Sending.** When `message:sendDirect` stores a NEW inbox copy (a retry with the same `clientId` pushes nothing, a message
from a sender the recipient blocked pushes nothing), the server wakes every active device with a token of
  - the recipient, and
  - the sender's OTHER devices (they receive the own-copy).

The request to `https://exp.host/--/api/v2/push/send` (Expo relays to FCM / APNs) is ALWAYS this constant message, one per token:

```json
{ "to": "ExponentPushToken[...]", "data": { "type": "sync" }, "priority": "high", "ttl": 3600, "_contentAvailable": true }
```

No `title`, `body`, `sound`, `badge`, `channelId`, sender, `conversationId` or `messageId`. `_contentAvailable` makes it a
silent background push on iOS. Bursts are coalesced per user: one push immediately, at most one more at the end of a
3 s window (so the LAST message of a burst always gets a wake-up). Push is best effort and never fails a send; the
message is already stored and is also delivered over the socket / next `sync:request`. A ticket error
`DeviceNotRegistered` clears the stored token. Env: `EXPO_ACCESS_TOKEN` (optional, Expo "enhanced push security"),
`PUSH_ENABLED=false` switches pushes off.

**Waking the app.** The app defines a background task (`expo-task-manager` + `Notifications.registerTaskAsync`) that
runs `ChatService.wakeAndSync()`: connect the socket if needed, `sync:request` (single-flight, a sync requested while one
runs is repeated once afterwards), decrypt locally, persist, then send `message:delivered`. If the app is not in the
foreground and the task had to open the socket itself, the socket is closed again afterwards (no false "online").
A push received in the foreground triggers the same sync.

**Generic local notification.** After a sync/live batch stored at least one NEW message the app shows ONE local
notification, `POOKIE` / `New encrypted message`, with a fixed identifier (a new one replaces the old; they never stack
and never contain text, sender or conversation), unless every new message was
  - sent by me (own copy from another device), or
  - already stored (duplicate), or
  - in a muted conversation (local flag), or
  - in the conversation that is open on screen while the app is in the foreground.

Notes: mute is a local setting and is never sent to the server, so a muted chat still wakes the device (the server cannot
know); the app just stays silent. Android needs FCM credentials in the EAS project (`google-services.json` +
`eas credentials`), iOS needs an APNs key (EAS manages it). Expo/Google/Apple learn only the token and the timing of wake-ups.

## 18. Message actions (Phase 7)

The plaintext `P` inside every envelope (section 3) is validated on both ends by `payloadSchema` in
`packages/shared/src/payload.ts`. A receiver MUST `safeParse` it before acting on any field; a payload that fails
validation is shown as "Unsupported message" (content) or silently dropped (`class: "control"`). `PROTOCOL_VERSION` stays
`1`: every field below is additive, and the Phase 5 payloads (`text`, `media`, `contact`, `location`) are unchanged.

**Message reference.** A message is addressed by its `clientId` (`ref`, 8-64 chars). It is identical in every copy of the
message (recipient devices and the sender's other devices) and is already the idempotency key (section 6). The
server never sees a `ref`.

### 18.1 Content extras (inside `text`, `media`, `contact`, `location`)

| Field | Meaning |
|---|---|
| `replyTo: { ref, senderId, preview }` | Reply quote. `preview` is a one-line copy (<= 140 chars) of the original, so the quote still renders after the original is deleted or expired. `senderId` decides "You" vs the contact's name. |
| `forwarded: true` | Shown as "Forwarded". The origin chat/sender is NOT disclosed. Media is downloaded, decrypted and re-encrypted with a fresh key and uploaded for the new peer (`Media.allowedUsers` of the original does not include the new peer). `replyTo` and `ttl` of the original are dropped; the target chat's own timer applies. |
| `ttl` | The chat's disappearing timer in seconds when the message was written (0/absent = keep). |

### 18.2 Control payloads (`class: "control"` on the wire)

| `type` | Fields | Effect at the receiver |
|---|---|---|
| `edit` | `target`, `text` | Replace the text of the target. |
| `delete` | `target` | "Delete for everyone": the target becomes a visible tombstone ("This message was deleted"); content, reactions, star and cached media are removed. |
| `reaction` | `target`, `emoji \| null` | Set (or with `null` remove) the sender's single reaction on the target. |
| `timer` | `seconds` (0, 86400, 604800, 7776000) | The conversation's timer for FUTURE messages. The UI offers Off / 24 h / 7 d. |

The wire class and the payload type MUST agree: a `control` message whose payload is not a control payload, and a
non-control message whose payload is a control payload, are dropped (still acknowledged with `message:delivered`).
Control messages never create a bubble, never raise the unread counter and never produce a local notification
(they still wake the device through the data-only push, which is indistinguishable from any other wake-up).

**Authorization (enforced by the receiver, `apps/mobile/src/chat/controlRules.ts`).** The authenticated sender of the control is
the `sender` the server stamped on the inbox entry, not a payload field.
- `edit` and `delete`: only the author of the target (`target.senderId == control sender`). `edit` only applies to
  `text` messages that are not deleted. The 15-minute edit window is a UI rule; receivers do not enforce it because they
  cannot trust the sender's clock.
- `reaction`: any participant of the chat, on any non-deleted message.
- A control only affects messages of ITS OWN conversation (`target.conversationId == control conversationId`).
- Local system notices (`kind: "system"`) can never be targeted.

**Ordering and idempotency.** Every control carries the server `createdAt` of its inbox entry and is applied
last-writer-wins: an `edit` applies only if newer than the target's `editedAt`; a `reaction` only if newer than that reactor's
stored reaction (a removal is stored as a marker, so a late older reaction cannot resurrect it); a `timer` only if newer
than `timerUpdatedAt`. Re-delivery (sync overlap, retry) is therefore a no-op. A control whose target is not stored yet
(it arrived first) is parked in `pending_controls` and applied, in order, when the target message is stored. Parked
controls are dropped after 30 days.

**Sending.** The sender applies the change locally first (it never receives an envelope for itself), then queues the
control in a local `control_outbox` and sends it to the peer's devices and the sender's other devices exactly like a
message (section 3), so it works offline and survives restarts. A queued control is dropped after 8 failed attempts or 7 days.
Delete-for-everyone is offered only for own messages the server already accepted; edit only for own text messages
less than 15 minutes old.

### 18.3 Local-only actions (nothing is sent)

- **Delete for me:** the row is scrubbed (text, payload, reactions, star, cached media file) and kept as a hidden
  tombstone, so a re-synced copy cannot reappear (`INSERT OR IGNORE` on `clientId`).
- **Star:** a flag in the local database; never leaves the device. Starred messages are listed in `Starred messages`.
- **Mute / pin / archive** stay local (Phase 4).

### 18.4 Disappearing messages

- Setting: a `timer` control (18.2). Both users and the sender's other devices converge on the same value; a local
  system notice ("You set disappearing messages to 24 hours") is added to the chat on every device.
- Each new message is stamped with `ttl` (inside `P`) and sent with `expiresInSeconds = ttl`, so the server's copy
  expires at the same moment through the Mongo TTL index on `expiresAt` (section 6). The timer starts when the message is
  SENT (not when it is read) and is not paused while offline.
- The receiver stores `expiresAt = createdAt + ttl` and purges locally: on every sync, every 30 s while the app runs,
  and `listMessages` never returns an expired row even before the next purge. A purged row is scrubbed (as "Delete for
  me"), its cached decrypted media file is deleted and the chat-list preview is recomputed. A message that arrives
  already expired is not stored and not notified.
- Changing the timer does not affect messages already sent. Starring does not exempt a message from expiry.
- Limits: a screenshot, a forward made before expiry, or a peer that modifies the app can keep a copy; the timer is a
  cooperative privacy feature, not a guarantee. The encrypted media blob on the server expires with the message: the
  device sends the timer as `expiresInSeconds` with the upload and the server sweeps the blob after it expires
  (section 8, "Blob lifetime and cleanup").

### 18.5 What the server learns from Phase 7

Nothing new except what section 12 lists: that a `control` message exists and when it was sent, and the timer length
through `expiresAt` (a media blob's `expiresAt` equals its message's, section 8). It cannot tell an edit from a delete, a reaction or a timer change, and it never sees `ref`,
`replyTo`, `forwarded`, stars or text.

## 19. Groups in detail (Phase 8)

Groups use sender keys (section 5). This section is the contract; code follows it.

**What the server knows.** Group id, member user ids, roles, `senderKeyEpoch`, `memberCount`, and the
timing/size/class of every group message (section 12). The server does NOT know the group name,
description or avatar. They travel only inside end-to-end encrypted `groupinfo` messages. The
`Group.name` field of the Phase 1 schema is therefore unused (kept empty); it is dropped in Phase 8b.

**Roles.** `owner` > `admin` > `member`. Exactly one owner.
- add members: owner, admin
- remove a member: owner (anyone except self), admin (plain members only)
- leave: anyone. If the owner leaves, the server hands ownership to the longest-serving admin, otherwise
  the longest-serving member
- promote/demote admins, transfer ownership: owner only
- change name/description (`groupinfo`) and the disappearing timer: owner, admin
- edit/delete a message: its author only, as in section 18. Reactions: any member
The server enforces membership and roles for the actions it performs (add, remove, role, epoch).
Receivers re-check the sender's role for `groupinfo` and `timer`, because the server cannot read them.

**Keys.** Per group, per member DEVICE, per epoch: a random 32-byte chain key `CK_0`.
Message `i` (index starts at 0 in every epoch):
`MK_i = HMAC-SHA256(CK_i, 0x01)`, `CK_{i+1} = HMAC-SHA256(CK_i, 0x02)`, then the old `CK_i` is erased.
`MK_i` is used once and erased after decrypting (or kept in the skipped-key window).

**Group message (wire: `groupPayloadSchema`, class `text|media|control`).**
- plaintext `P` is the normal typed payload of section 18 (text, media, contact, location, edit, delete,
  reaction, timer). `skd` and `groupinfo` are NEVER valid inside a group ciphertext.
- `ciphertext = XChaCha20-Poly1305(MK_i, nonce, P, ad = AD)` with `AD = "pookie-v1-gad\n" + groupId + "\n" + epoch + "\n" + i + "\n" + senderDeviceId + "\n" + clientId`
- `signature = Ed25519(signingKey of the sender device, "pookie-v1-gmsg\n" + groupId + "\n" + epoch + "\n" + i + "\n" + senderDeviceId + "\n" + nonce + "\n" + ciphertext)`
  (strings exactly as on the wire; no field can contain a newline)
- the sender device id is `WireMessage.senderDevice`, set by the server from the authenticated socket.
- the signing key of the sender device comes from the device list (`/api/users/lookup` / group member
  devices) and is verified with its `identityKeySignature` (section 2).
- Receiver order: (1) find sender device + epoch chain, else park the message (below);
  (2) verify the signature; (3) derive `MK_i` WITHOUT committing; (4) decrypt; (5) only if decrypt succeeds,
  commit the new chain state. A bad signature or failed decrypt never advances a chain.
- Skipped keys: if `i` is ahead of the chain, the keys in between are stored (at most
  `LIMITS.maxSkippedKeys`, oldest evicted). A key is used once. `i` older than the chain without a stored
  key is a replay and is dropped. A gap larger than the limit is dropped.
- Attachments: `media`, `contact` and `location` payloads are valid in groups, as are polls. The media blob is
  uploaded with `?groupId=` (section 8) and its key travels in the group ciphertext. Forwarding a message into a
  group uses the same path (the origin is not disclosed). The chat's disappearing timer is stamped into `ttl`
  inside the payload, exactly as in 1:1 chats (section 18.4).
- A message that arrives before the sender's `skd` (or for an epoch the receiver has no key for) is
  stored encrypted in a local "parked" table and retried when the `skd` arrives.
- The sending device does not decrypt its own message (it already has the plaintext). Its other devices
  decrypt it with the chain key this device sent them.

**`skd` (sender key distribution)**, a 1:1 `control` message (section 3) sent per target device:
`{ v:1, type:"skd", groupId, epoch, chainIndex, chainKey, signature }` with
`signature = Ed25519(sender signingKey, "pookie-v1-skd\n" + groupId + "\n" + epoch + "\n" + chainIndex + "\n" + senderDeviceId + "\n" + chainKey)`.
A receiver accepts an `skd` only if the signature is valid for that sender device, the sender is a current
member of the group (per the server) and `epoch` is not older than the group's current epoch.
`chainKey` is the sender's chain key AT `chainIndex` (the current position), so a new member can read
only messages sent after they joined, never older ones.
Targets: every device of every other member, plus the sender's own other devices.

**`groupinfo`**, a 1:1 `control` message from an owner/admin to every member device:
`{ v:1, type:"groupinfo", groupId, name, description?, version }`. `version` increases on every change;
the highest `version` wins (last-writer-wins). Receivers drop it if the sender is not owner/admin.

**Create.** Client calls the server to create the group with the member ids, the server stores members and
returns the group (epoch 0). The creator then (a) sends `groupinfo` to all members, (b) creates its chain
`CK_0` and sends an `skd` to every member device and its own other devices. Every other member device does
the same when it learns about the group (server event `group:changed`, or `GET /api/groups` after a sync).

**Add member.** Admin adds via the server (epoch unchanged). Existing member devices send their current
`skd` to the new member's devices; the new member's devices send theirs to everyone; an admin sends
`groupinfo`. The new member cannot read history.

**Remove / leave.** The server removes the member and increments `senderKeyEpoch`. It immediately stops
delivering new group messages to the removed user. Every remaining member device generates a fresh `CK_0`
for the new epoch and sends an `skd` to the remaining devices. The server rejects a group message whose
epoch is not the current one with `409 epoch_changed`; the sender then rotates (if not done yet) and
retries with the same `clientId`. A removed user keeps old messages they already have; they cannot get new keys.

**Server fan-out.** `message:sendGroup` creates one inbox entry per active member user (including the
sender's own entry when the sender has other devices). Idempotent on `(owner, sender, clientId)`.
Blocked users: a member who blocked the sender simply does not receive it (the sender cannot tell).

**Known limitations (groups).** No forward secrecy inside an epoch against someone who steals a device
chain key before it is ratcheted (they can read forward messages of that epoch until the next rotation).
Only removals rotate the epoch automatically; there is no periodic rotation yet. Group membership and
roles are visible to the server.

**Group REST & Socket API (Phase 8b).**
- `POST /api/groups` `{ memberIds }` (caller becomes `owner`, active non-blocked users only, max 256 total, `senderKeyEpoch = 0`).
- `GET /api/groups` lists active groups for caller (`GroupSummary[]`); `GET /api/groups/:id` returns one `GroupSummary` (active members only).
- `POST /api/groups/:id/members` `{ userIds }` (`owner`/`admin` only; skips blocked users without leaking block status; keeps current epoch).
- `DELETE /api/groups/:id/members/:userId` (admin/owner removes target per role rules, or `userId === self` leaves; atomically increments `senderKeyEpoch` and promotes `nextOwnerOnLeave` if owner left).
- `PATCH /api/groups/:id/members/:userId` `{ role }` (`owner` only; promotes/demotes `admin` <-> `member`).
- `POST /api/groups/:id/transfer-owner` `{ userId }` (`owner` only; demotes old owner to `admin`).
- `GET /api/groups/:id/devices` returns active device public keys for all active members (used to fan out `skd` / `groupinfo` 1:1 control envelopes).
- `message:sendGroup` `{ clientId, groupId, class: "text"|"media"|"control", payload: groupPayloadSchema, expiresInSeconds? }`: verifies active membership and `payload.senderKeyEpoch === group.senderKeyEpoch` (else `409 epoch_changed`), stores one inbox copy per active member (sender own copy only if sender has other active devices; silently skips members who blocked sender), emits `message:new` + data-only push wake.
- `group:changed` `{ groupId, epoch, change }` emitted to current active members on membership/role/owner updates.

## 20. Local search (Phase 9)

Search is a local feature. No query, result or index ever leaves the device: there is no server endpoint, no
network call and nothing in a push for it.

**Index.** An FTS5 virtual table `messages_fts(text)` lives inside the same SQLCipher database file (same key, same
at-rest protection, same "unlocked while the app runs" limit as section 13.6). Its `rowid` is the `rowid` of the
`messages` row. Tokenizer: `unicode61 remove_diacritics 2` (case and accent insensitive).

**What is indexed.** Only rows with `kind = 'text'`, `hidden = 0` and `deletedAt IS NULL`. Never indexed: `system`
notices, media (including captions in this phase), contact, location, deleted tombstones, hidden rows. SQLite
triggers on `messages` keep the index in sync on insert, edit, delete for everyone, delete for me, the expiry purge and
row delete, so no app code path can forget it. A message whose timer ran out but is not purged yet is also filtered at
query time (`expiresAt`), exactly like `listMessages` (section 18.4).

**Query.** `searchMessages(query, conversationId?)` splits the input into words (letters, marks, digits; at most 8) and
sends `"word"*` terms, ANDed, to `MATCH`. The raw input never reaches `MATCH`, so operators and quotes typed by the
user are plain words. Results are newest first and carry the `clientId`, so the UI can jump to the message.

**Fallback.** If this SQLite build has no FTS5, creating the table fails and search uses `LIKE '%word%'` with the same
visibility rules (slower, same results). `LocalDatabase.searchMode` reports `fts` or `like`.

**Rebuild.** The `meta` key `fts_v1` marks a built index. When it is missing (first run after the upgrade) the index is
rebuilt from `messages`. A repair can call `rebuildSearchIndex()`.

**Screens (Phase 9b).** Home has a search box: results come from `searchMessages(query)` across all chats (archived too),
show the chat name, time and text, and open the chat on the matched message. Inside a chat the search button opens a bar
with the match counter and older/newer buttons over `searchMessages(query, conversationId)`. Jumping to a match that is
not on screen loads the rows from that message up to the newest (`listMessagesFrom`) from the local database, so the list
stays contiguous, then scrolls to it and highlights it for a moment. Nothing is sent anywhere, and the query is kept only
in screen state (never stored).

**Known limitations.**
1. `unicode61` treats combining marks of some scripts (for example Devanagari vowel signs) as separators, so prefix
   search in those scripts is approximate.
2. Scrubbed text can remain in free pages of the encrypted database file until SQLite reuses them (true for the
   `messages` table as well). It is protected by SQLCipher, not erased.
3. The index is a second plaintext copy of visible message text inside the encrypted database.

## 21. Block and report (Phase 10b)

Blocking is enforced by the server (it is the only party that can drop traffic) and mirrored on the phone for the UI.
Reporting sends the server only what the reporter chooses to attach.

**Server API** (all authenticated; the actor is the JWT user).
- `POST /api/users/:id/block` blocks user `:id`. Idempotent. `400` when `:id` is the caller, `404` for an unknown user.
  Answer: `{ blocked: true }`.
- `DELETE /api/users/:id/block` removes the block. Idempotent (also when there was none). Answer: `{ blocked: false }`.
- `GET /api/users/blocked` lists the caller's blocks: `{ users: [{ id, displayName, blockedAt }] }`, newest first.
- `POST /api/users/:id/report` body `reportUserSchema`: `{ reason, note?, evidence? }`. `reason` is one of
  `spam | abuse | harassment | illegal | other`, `note` <= 1000 chars, `evidence` <= 10 items
  `{ messageId, sentAt, plaintext <= 4000 }`. Answer `201 { id }`. `400` for yourself, `404` for an unknown user.
  Reporting does not block and blocking does not report; the app offers both on the same screen.
- Limits: block/unblock 30 per minute per user, report 10 per hour per user, list 60 per minute per user.

**What a block does (unchanged server rules, sections 16 and 19).** Messages, typing events and group fan-out copies
from the blocked user to the blocker are dropped; the sender still gets a normal ack and cannot tell. No push wake-up is
sent. The blocker's own messages to the blocked user are NOT stopped by the server, so the app refuses to send while the
block exists ("You blocked X. Unblock to send."). Groups: the server skips a blocked member in a fan-out and does not add
a blocked user to a group (either direction, section 19). Messages dropped while blocked are gone for good: unblocking does
not deliver them.

**Phone.** The server list is the source of truth. The app keeps a copy of the blocked user ids in the local database
(`meta` key `blocked_v1`) so the chat can show the state offline, and refreshes it on app start, when a chat opens
and after every block/unblock. A blocked contact stays in the chat list and the history stays on the device.

**Evidence.** A report may carry up to 10 messages the reporter picked. The app decrypts them locally and uploads the
plaintext on purpose: this is the one place where message text reaches the server, and only for messages the reporter
chose. The app shows this before sending. The v1 report screen sends reason and note only; attaching messages comes later.
The server never learns anything about messages the reporter did not attach.

**Known limitations.** Presence (`presence:update`, last seen) is not yet hidden from a blocked user. The server cannot
tell a blocked ack from a delivered one, by design, so the blocked person is never informed.

## 22. App lock (Phase 10c)

An optional lock that asks for biometrics (or the phone's screen lock) before the app shows chats. It is a LOCAL
feature: nothing about it is sent to the server, the peer or a push.

**Setting (local only).** Stored in SecureStore under `pookie.applock.v1` as JSON `{ enabled, timeoutSec }`. Default:
`enabled = false`, `timeoutSec = 60`. `timeoutSec` is one of `0` (immediately), `60`, `300`. A missing, malformed or
out-of-range value is read as the default (lock OFF is never silently turned into a crash, and an unknown timeout falls
back to 60). The flag is removed when the user signs out (a new account on the same phone starts with the lock off).

**Authentication.** `expo-local-authentication`. Face / fingerprint is tried first and the OS lets the user fall back to
the device PIN / pattern / passcode. POOKIE never sees or stores a biometric or a passcode.
- **Turn on:** only if the phone has hardware AND an enrolled biometric or screen lock, and only after one successful
  authentication (proves the user can unlock before the app starts demanding it).
- **Turn off / change the timeout:** turning off needs a successful authentication; changing the timeout does not.

**When the app locks.** (the lock is evaluated only while it is enabled)
1. Cold start of the signed-in app: locked.
2. The app goes to the background and comes back after at least `timeoutSec` seconds: locked. The clock starts at the
   first `background` event (iOS `inactive` alone, for example a permission dialog or Control Center, never starts it).
3. A system prompt that POOKIE itself caused (the unlock prompt) is ignored, so the prompt cannot lock the app again.

**What is shown.** While `inactive` or `background`, and while locked, a full-screen cover hides the chats (so the app
switcher snapshot is blank). A locked app shows "POOKIE is locked" with **Unlock** (the prompt opens by itself once per
lock) and **Log out**. Nothing from the chat list or a chat is rendered visibly until authentication succeeds.

**Lock-out escape.** If the biometric / screen lock was removed from the phone after the lock was enabled, the system
prompt can never succeed. **Log out** on the lock screen signs out and wipes this device (keys and local database, same as
Settings > Log out). History on this device is lost; the account and other devices are unaffected.

**What it does NOT do (limits).**
1. It is a screen gate, not encryption. The SQLCipher key stays in SecureStore with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`
   (section 15); someone who already has a rooted/jailbroken, unlocked phone can read it. Binding the key itself to a
   biometric (`requireAuthentication`) is a later hardening step.
2. The socket keeps running and messages keep syncing and being stored while the app is locked; generic notifications
   (section 17) are unchanged.
3. Pickers and permission dialogs that move POOKIE to the background (photo, document, contact pickers on Android) count
   as leaving the app, so with a short timeout the lock can appear when returning from them. The default of 60 seconds
   avoids this in normal use.
4. Android screenshots are not blocked in this phase.
5. Prekey hardening (section 13.1) is NOT part of Phase 10c: it changes the message protocol and is not specified yet.

**What the server learns.** Nothing.

## 23. Polls (Phase 11a)

Polls are end-to-end encrypted like every other message. The server cannot tell a poll or a vote from any other
message: a poll travels as class `text`, a vote as class `control` (section 4). No new message class, no new server
endpoint, no server field. The unused `Poll` stub model on the server (Phase 1) is NOT used and stays empty.

**Payloads** (`packages/shared/src/payload.ts`, `PROTOCOL_VERSION` stays `1`, additive).

| `type` | Wire class | Fields |
|---|---|---|
| `poll` | `text` | `question` (1-200 chars), `options` (2-12 strings, 1-100 chars each, after trimming), `multi` (boolean, "allow several answers"), plus the usual content extras (`replyTo`, `forwarded`, `ttl`) |
| `poll_vote` | `control` | `target` (the poll's `ref`, section 18), `choices` (array of option indexes, 0-11, no duplicates, 0-12 items) |

A poll is addressed by its `clientId` exactly like any message (section 18). Options are identified by their index in
`options`; a poll is immutable (it is never edited, section 18.2 `edit` only applies to `text` messages), so an index
means the same thing on every device for the life of the poll. `choices: []` withdraws the sender's vote.

**Who may vote, and what a vote must satisfy (enforced by the receiver, `apps/mobile/src/chat/controlRules.ts`).**
The voter is the `sender` the server stamped on the inbox entry, never a payload field.
- the target must be stored, belong to the control's own conversation, have `kind = 'poll'` and not be deleted;
- 1:1: both people may vote, including the creator. Group: any current member (`decideGroupControl`);
- every index must be `< options.length`, with no duplicate; a poll with `multi = false` accepts at most one index;
- a vote that breaks any rule is ignored (never partly applied).

**Ordering and idempotency.** One vote per `(poll, voter)`, last-writer-wins by the server `createdAt` of the control
(same rule as reactions, section 18.2): a vote applies only if newer than the stored vote of that voter, and a
withdrawal is stored as an empty vote (so a late older vote cannot resurrect it). Re-delivery is a no-op. A vote that
arrives before its poll is parked in `pending_controls` and applied when the poll is stored (section 18.2). A user with
several devices has one vote (the voter is the user).

**Sending.** The voter applies the vote locally first, then queues a `poll_vote` in the `control_outbox`. Direct chats
send it to the peer's devices and the sender's other devices (section 3). **Groups:** the same queue sends it as a
group `control` message with `message:sendGroup` (section 19). Phase 11a also routes the existing Phase 7 controls
(reaction, edit, delete, timer) of a group through that path; before this phase the control outbox only knew the
1:1 path. A queued vote is dropped after 8 failed attempts or 7 days (section 18.2).

**Local storage.** Table `poll_votes (target, voterId, choices, ts, PRIMARY KEY (target, voterId))` in the SQLCipher
database. Results are computed on the device from this table. A poll that is deleted for everyone, deleted for me or
expired deletes its votes (as it does reactions, section 18.3 and 18.4). Polls and their options are not indexed by
local search (section 20 only indexes `text` rows).

**Results are visible to every member.** Votes are not anonymous at the protocol level: every member's device receives
each voter's choices (a vote is a message from that user), and a modified app could show who voted for what. The
Phase 11a screen shows only the number of votes per option, the total of voters and my own choice. A vote reveals the
voter's choice to the chat, never to the server.

**Forwarding.** A forwarded poll is a new, empty poll (`forwarded: true`) in the target chat; votes are not copied.

**Authorization limits (honest).** Receivers cannot verify that a vote came from a real participant beyond what the
server and the group role check give them. A group member with a modified app can send votes for options that exist;
one vote per user still holds because the voter id is server-stamped. There is no poll closing or deadline in this phase
(the receivers cannot trust the sender's clock, section 18.2).

**What the server learns.** Nothing new: that a `text` message and later `control` messages exist (section 12). It cannot
tell a poll or a vote from any other `text` or `control` message.

## 24. Scheduled messages (Phase 11b)

A message can be written now and delivered later, also while the phone is off. The phone encrypts it exactly like a
normal message (section 3 for 1:1, section 19 for groups) and hands the ciphertext to the server, which only holds it
until the release time. Only content can be scheduled (`text`, `media`), never a `control` message.

**What the sender must know.** The ciphertext is made for the state of the world at scheduling time: the recipient's
device list (1:1) or the sender-key epoch (group). If that changes before the release time the message cannot be
delivered safely and FAILS instead of being sent in a wrong state (see Failure below). The phone keeps its own local copy
of the plaintext, because the server returns no ciphertext.

**Server API** (all authenticated; the JWT device is the sending device; responses never contain ciphertext).
- `POST /api/scheduled` body `scheduleMessageSchema`: `{ kind: "direct", clientId, to, class, envelopes, expiresInSeconds?,
  scheduledFor }` or `{ kind: "group", clientId, groupId, class, payload, expiresInSeconds?, scheduledFor }`.
  `scheduledFor` is a UTC ISO time between 30 seconds and 30 days from now (`400 schedule_too_soon` / `schedule_too_far`).
  At most 100 pending messages per user (`409 too_many_scheduled`). Idempotent on `(user, clientId)`: a retry of a pending
  item answers `200` with the same item, a new one `201 ScheduledItem`. A `clientId` that was already sent, cancelled or
  failed answers `409 already_handled`.
- `GET /api/scheduled` answers `{ items: ScheduledItem[] }`: every pending item plus those finished in the last 7 days.
  `ScheduledItem` = `{ clientId, kind, to?, groupId?, class, scheduledFor, status, failureReason?, sentAt? }`.
- `PUT /api/scheduled/:clientId` (edit) takes the same body as `POST`, with a new ciphertext and/or time. The recipient or
  group cannot change (cancel and schedule a new one). Only on the device that created it (`409 wrong_device`) and only
  while pending (`409 not_pending`).
- `DELETE /api/scheduled/:clientId` (cancel) answers the item. Idempotent for a cancelled item. `409 already_sent` for a
  sent one, `404` for an unknown one.

**Release.** A worker on the server polls MongoDB every 15 seconds for pending items with `scheduledFor <= now`. The
items live in the database, so a restart loses nothing. Redis and BullMQ are NOT used. The worker claims one item at a time
with an atomic update that sets a 2 minute lease (`lockedUntil`), so several server instances never send the same item
twice. It then calls the NORMAL `sendDirect` / `sendGroup` with the stored ciphertext, as the stored sending device. So
every rule of those paths still applies: exact device set, sender-key epoch, membership, blocks (a blocked sender sees a
normal "sent", nothing reaches the recipient), retention and the disappearing timer (counted from the release time).
The sending is idempotent on `(sender, clientId)`, so a crash between sending and marking the item sent only causes a
harmless second attempt. The message time seen by the recipient is the release time (the payload has no timestamp).

**Outcome.** After the attempt the item becomes `sent` or `failed` and the stored ciphertext is DELETED in both cases (also
on cancel). The owner's devices get `schedule:update` `{ clientId, status, failureReason? }` (the sending device gets no
`message:new` copy of its own message, so this event is how it learns that the message went out). Finished items are
deleted after 7 days.

**Failure** (`failureReason`, the user must re-encrypt and schedule again, there is no automatic retry):
`device_set_changed` (a device of the recipient, or another device of the sender, was added or removed),
`epoch_changed` (a group member was removed), `recipient_no_devices`, `recipient_not_found`, `group_not_found`,
`forbidden` (no longer a group member), `sender_device_revoked` (the sending device logged out), `invalid`.
A temporary server error (database down) is retried after 1, 2, 3 and 4 minutes, then the item fails with `internal`.

**Group limit.** The group ciphertext uses a sender-key chain position (`chainIndex`) from scheduling time. Receivers keep
skipped keys only up to a bound (section 19), so a message scheduled long ahead can be undecryptable for a receiver that
has since moved past that bound. The receiver shows the usual "cannot decrypt" placeholder.

**What the server learns.** That a user schedules messages, to whom (or which group), the class, the size and the release
time, until the item is done (section 12). Never the content.

### 24.1 Phone side (Phase 11b, part a)

The server returns no ciphertext and no plaintext, so the phone keeps its own copy of what it scheduled.

- **Local table `scheduled_messages`** (SQLCipher, never sent anywhere): `clientId`, `conversationId`, `kind` (`direct` | `group`),
  `payloadJson` (the plaintext payload), `scheduledFor`, `status` (`pending` | `failed`), `failureReason?`, `createdAt`.
  A scheduled message is NOT a row of `messages` and does not show in the chat or the chat-list preview before it is sent.
- **Scheduling.** Needs a connection. The phone checks the block list (section 21), stamps the chat's disappearing timer into
  the payload (section 18.4) and checks the time window with the same limits as the server (30 seconds to 30 days) before it
  does anything. Then it writes the local row, builds the ciphertext exactly like a normal send (1:1: one envelope per device
  of the recipient and per other device of the sender, section 3; group: the sender-key chain, section 19) and calls
  `POST /api/scheduled`. If the call fails the local row is deleted again and the error is shown.
- **Group chain position.** The chain position used for a scheduled group message is spent when it is encrypted: the advanced
  chain is saved BEFORE the request, also when the request then fails. A position is never used twice.
- **Reschedule.** Same `clientId`, new time and/or payload, new ciphertext, `PUT /api/scheduled/:clientId`. Only on the device
  that created the item (`wrong_device` otherwise).
- **Cancel.** `DELETE /api/scheduled/:clientId`, then the local row is deleted. `already_sent` is treated as sent, `404` as
  gone.
- **Outcome.** The phone learns the result from the `schedule:update` event and from `GET /api/scheduled`, which it calls
  after every (re)connect once the inbox sync is done, so an event missed while the app was closed is still applied.
  `sent`: the local row becomes an ordinary sent message of the chat with the same `clientId` (time = `sentAt` when known,
  else the time the phone found out; its disappearing timer counts from there) and the scheduled row is deleted.
  `failed`: the row stays with its `failureReason` until the user reschedules it or deletes it. `cancelled`: the row is deleted.
  An item the server lists but that has no local row is ignored: it may belong to another device of the same account.
- **Media is not scheduled yet.** The encrypted blob of a scheduled media message expires `min(retention, timer)` after the
  UPLOAD, not after the release (section 8), so it could be gone before the release. The app therefore offers scheduling for
  TEXT only until a blob-lifetime rule for scheduled media is specified here.
- **Time choices.** The app offers fixed local-time choices (in 1 hour, today 9 PM, tomorrow 9 AM / 6 PM, in 1 week, only those
  inside the allowed window), so no native date picker is needed. This is UI only; the wire format is unchanged.

## 25. Stickers and GIFs (Phase 11c, part 3a)

A sticker or a GIF is NOT a new kind of message. It is an ordinary encrypted `media` message (section 8) whose payload says
how the image should be shown. The wire class stays `media`; the server cannot tell a sticker from a photo of the same size.
This part is entirely local: no new route, no new socket event, no new server field, no contact with any GIF provider.

### 25.1 Payload

The `media` payload (section 18.1) gets three OPTIONAL fields:

| Field | Type | Meaning |
|---|---|---|
| `display` | `"sticker"` or `"gif"` | how to show this image; absent = an ordinary media message |
| `width` | integer 1..4096 | pixel width of the image (needed to lay it out before it is decrypted) |
| `height` | integer 1..4096 | pixel height of the image |

Rules (`displayProblem` / `effectiveDisplay` in `packages/shared/src/payload.ts`). `display` is only valid when ALL of these hold:

- `mediaKind` is `"image"`, and BOTH `width` and `height` are present.
- `display = "sticker"`: `mime` is `image/webp` or `image/png` and `size` is at most 1 MiB (`LIMITS.maxStickerBytes`).
- `display = "gif"`: `mime` is `image/gif` and `size` is at most `LIMITS.maxMediaBytes` (the normal media limit, 100 MiB).

`size` and `mime` are the values inside the payload (the plaintext size), not what the server stores.

- **Sender.** A phone checks the rules before the upload (when it knows the size) and again with the real size after the
  upload, and does not send a payload that breaks them. A sticker or GIF carries no `caption`.
- **Receiver.** A receiver that finds a violation does not fail: it ignores `display` and shows the message as plain media.
  A `width` / `height` outside 1..4096, or a `display` other than the two values, makes the whole payload invalid (it is then
  shown as an unsupported message, like any payload that does not parse).
- **Older apps** drop the unknown fields while parsing and show the image as an ordinary photo.
- Everything that works for `media` works unchanged: reply, reactions, star, delete for me / for everyone, the disappearing
  timer (also for the blob, section 8), forwarding to a chat or a group (the forwarded copy is re-encrypted and keeps
  `display`, `width` and `height` only if the rules still hold), and group chats (section 19).
- Scheduling is not offered for stickers or GIFs (section 24.1: scheduled media is not supported yet).

### 25.2 The local library (never leaves the phone)

- **Table `saved_stickers`** (SQLCipher): `id`, `kind` (`sticker` | `gif`), `fileName`, `mime`, `width`, `height`, `size`,
  `createdAt`. The image FILE is kept in the app's private storage, folder `stickers`, named `fileName`. Only the file name is
  stored, because the path of the app folder can change. The files are plain image files (like the decrypted media in the
  cache), not part of the encrypted database.
- **Limit:** at most 200 items in total (stickers and GIFs together). Adding a 201st item is refused.
- **What can be added.** PNG and WebP up to 1 MiB go to "My stickers" (`kind = sticker`), GIF files go to "Saved GIFs"
  (`kind = gif`, up to the media limit). Anything else is refused. `width` and `height` must be 1..4096. Two ways to add:
  pick a file (copied as is, never re-encoded, so a GIF keeps its frames), or "Save to My stickers" / "Save GIF" in the
  long-press menu of a media message that is a PNG, WebP or GIF image and passes the same checks (a sticker or GIF received
  from someone, or an ordinary PNG).
- **Delete.** Removes the row, the file and its Recents entry, on this phone only. Messages already sent are not affected.
- **Recents.** At most 30 references, newest first, no duplicates, in the local `meta` table (key `sticker_recents`). A
  reference is `b:<id>` (built-in) or `s:<id>` (saved item). A reference is added after a SUCCESSFUL send. A reference whose
  item no longer exists is not shown.
- **Sign-out** wipes the database (with the table and Recents) and deletes the `stickers` folder.

### 25.3 Built-in stickers

A small pack of 12 flat PNG stickers (256 x 256, transparent background) lives in the app code
(`apps/mobile/src/stickers/builtin.ts`) as base64, so there is no asset pipeline and no download. A built-in sticker is written
to the cache folder when it is sent for the first time, then sent like any other sticker. The server's old `StickerPack`
model stays unused and no route reads it.

### 25.4 What the user sees

- Composer: "+" menu, "Stickers & GIFs", a sheet with the tabs Recent, Faces (built-in), My stickers and GIFs. Tap sends,
  long-press on a saved item offers delete, "+" adds a file.
- Chat: a sticker has no bubble (longest side 150 dp); a GIF sits in a bubble (longest side 220 dp) and opens full screen on
  tap. The size comes from `width` and `height`. Images are drawn with the platform image view (no new native module).
- Chat list preview and local search (section 20) read "Sticker" or "GIF", because that is the one-line summary stored with the
  message.

### 25.5 What the server learns

Nothing new: a `media` message, the size of the encrypted blob and the time (section 12). It does not learn `display`,
which sticker was used, or anything about the library. Saved items, Recents and the built-in pack are never uploaded.

### 25.6 Not in this part

GIF search through a provider (part 3b, optional, off by default), sticker packs shared between users, creating animated
WebP stickers, editing a sticker. Whether the platform image view animates every GIF is not part of the protocol; it is
checked on a real device.

## 26. Rotating signed prekeys (Phase 13)

**Goal.** Section 13.1 says a stolen recipient device key can decrypt old ciphertext that someone recorded, because the
recipient identity key never changes. Phase 13 encrypts to a SHORT-LIVED key instead, and the device deletes the private
half after a while. Ciphertext recorded before that moment can no longer be opened, even with the device in hand.

**What it is NOT.** No session state, no one-time prekeys, no Double Ratchet. Each message is still encrypted on its own
(section 3), only the recipient key it targets changes. So there is no post-compromise security, and messages that are
still readable on the phone stay readable (they are stored locally, section 13.6).

### 26.1 Signed prekey (SPK)

Per device, an X25519 key pair plus a number `id` (integer, starts at 1, grows by at least 1 with each rotation).
`signature` = Ed25519, made with the device signing key (section 2), over `spkSignedBytes(id, publicKey)`:

    utf8("pookie-v1-spk") || 0x00 || uint32 big-endian(id) || publicKey (32 bytes)

The private half lives with the other device secrets (section 2). The server and every sender verify `signature` against
the device `signingKey`, so only the owner of the device can publish a prekey for it.

### 26.2 Server

`Device.signedPrekey = { id, publicKey, signature, createdAt }` (current) and `Device.retiredPrekeys = [{ id, retiredAt }]`.
- **Upload with registration:** `registerDeviceSchema` takes an optional `signedPrekey { id, publicKey, signature }`. A
  device that logs in again (same device uuid) replaces it and clears `retiredPrekeys`.
- **Rotate:** `PUT /api/devices/me/prekey` (authenticated, THIS device from the JWT) with `{ id, publicKey, signature }`.
  `400 invalid_prekey` for a bad signature, `409 prekey_id_reused` when `id` is not greater than the current id.
  The previous prekey moves to `retiredPrekeys` with `retiredAt = now`. Answer `200 { signedPrekey, retiredAt }`
  (`retiredAt` is null for the first prekey). Entries older than `retiredAt + 24 h` are dropped.
- **Public lists:** contact lookup, `GET /api/users/:id/devices` and the group device list (section 19) add
  `signedPrekey { id, publicKey, signature }` (current only) to each device that has one.

### 26.3 Envelope with a prekey ("v2")

An envelope may carry `prekeyId`. The sender checks the device signatures (identity key and prekey), then:

1. `(eph_sk, eph_pk)` fresh X25519 key pair per message per device.
2. `shared = X25519(eph_sk, spk_public)`
3. `key = HKDF-SHA256(ikm = shared, salt = eph_pk || spk_public, info = "pookie-v2-msg", len = 32)`
4. `ad = senderDeviceId || recipientDeviceId || clientId || 0x00 || "spk" || decimal(prekeyId)`
5. nonce and XChaCha20-Poly1305 as in section 3.

An envelope WITHOUT `prekeyId` is the section 3 envelope to the identity key. Servers and clients accept both.
The sender never mixes the two: an envelope is either one or the other.

### 26.4 Server check on send

`sendDirect` (section 6, also for a released scheduled message): for an envelope with `prekeyId` the server requires that
the id is the device's current prekey id, or a retired id whose `retiredAt + 24 h` has not passed. Otherwise
`409 prekey_stale`: the client fetches the device list again, re-encrypts and retries with the same `clientId`, exactly
like `device_set_changed`. The server cannot see whether the device still holds the private key; the 24 h window only
bounds how long a sender with an old device list can keep using a retired prekey.

### 26.5 Receiver

- Finds the private key by `prekeyId` among its current and retired prekeys. Unknown id: the usual "cannot decrypt"
  placeholder (a message that arrives after the key was deleted).
- **Rotation:** when the current prekey is 7 days old, checked at app start and after every connect, the device
  creates `id + 1`, uploads it (26.2) and keeps the old private key as retired.
- **Deleting a retired private key:** only when BOTH hold: (a) more than `24 h + 1 h` have passed since the retirement
  (the server accepts no new message for it after 24 h, the extra hour covers clock differences) and (b) an inbox sync
  that STARTED after (a) has finished with `hasMore = false`, so every message encrypted to it was fetched and
  decrypted. A device that stays offline keeps the key until it has synced. Deleting is final and local.
- **Crash safety.** The new key pair is saved as `pending` BEFORE the upload. A `pending` key can already decrypt, so a
  message sent to it is never lost if the app dies between the upload and the local save. After a confirmed upload (or
  `409 prekey_id_reused`, meaning the server already has that id) it becomes current and the old key is retired.
  A failed upload is tried again after the next connect, with the SAME pending key.
- Logout or "wipe" removes all prekey private keys.

### 26.6 Which messages use it

- 1:1 messages and every `control` message that travels in 1:1 envelopes (including the sender-key distribution of
  section 19): v2 whenever the target device lists a prekey.
- **Scheduled 1:1 messages stay v1** (identity key). The release can be 30 days away (section 24), much later than the
  24 h window, so a prekey could be retired and refused by then. Group messages use sender keys (section 5), unaffected.
- **Downgrade protection.** The sender remembers per device uuid that it has seen a prekey. If the server later lists that
  device WITHOUT one, the app does not send (except scheduled messages) and shows an error instead of silently using
  the identity key. A device that never had a prekey (old app) keeps getting v1.

### 26.7 Compatibility and limits

- Additive: old apps ignore `signedPrekey`, keep sending v1 (the server accepts it), and cannot read v2 envelopes (only
  a new app sends them, and only to a device that listed a prekey, which only a new app uploads). `PROTOCOL_VERSION` stays 1.
- Forward secrecy holds for a message once its prekey is deleted: about 7 days (rotation) + 1 day (window) + the time the
  device needs to sync. Until then a stolen device key opens recorded ciphertext. Scheduled 1:1 messages keep the old
  weakness (identity key).
- One-time prekeys are NOT used: every message goes to every device, so they would run out. Double Ratchet is a later step.
- The server learns the prekey id and the rotation times (public data only, section 12).
