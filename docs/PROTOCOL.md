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

Plaintext `P` is a versioned, typed payload (text / image / voice / poll /
location / reaction / edit / delete / receipts ...). The real type exists only
inside `P`.

## 4. Message classes (what the server may know)

The server stores only a coarse class: `text`, `media`, `control`. Everything
else (image vs voice vs poll vs location, reactions, edits, deletes) is inside
the ciphertext. `control` is used for edits, deletes, reactions and key
messages so that they are indistinguishable from each other.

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

## 9. Scheduled messages

Encrypted on the device at schedule time and stored as ciphertext
(`ScheduledMessage`); BullMQ releases it at `scheduledFor`.
Edit = client uploads a new ciphertext (old job removed). Cancel = status
`cancelled`.

Edge cases:
- **Direct:** if the recipient added/removed a device since scheduling, the
  envelope set is stale. At release time the server checks the device set; on
  mismatch it marks the job `failed` (reason `device_set_changed`) and the
  client is notified to re-encrypt and reschedule (v1: user-visible failure).
- **Group:** if `senderKeyEpoch` changed since scheduling (a member was
  removed) the ciphertext is under a rotated key and MUST NOT be sent. Same
  handling: `failed` with `epoch_changed`.

## 10. Push notifications

Data-only FCM, high priority. Payload contains no plaintext, no sender name,
no conversation id: only `{ type: "sync" }`. The app wakes, runs
`sync:request`, decrypts locally and shows a generic local notification (`expo-notifications`).
iOS limitation: background wake for data-only pushes is best-effort and can be
throttled. v1 accepts this; a Notification Service Extension that decrypts
in-extension is a later hardening step.

## 11. Key verification

Safety number = SHA-512 over both users' sorted `(userId, identityKey)` lists
(iterated), rendered as 60 digits and a QR code. The app shows a warning when
a contact's device list or keys change.

## 12. What the server can see (metadata)

| Visible to server | Notes |
|---|---|
| Who talks to whom, and when | sender/recipient ids, timestamps |
| Message size, class (`text`/`media`/`control`) | padding is NOT implemented |
| Group membership and roles | needed for fan-out |
| Device list, platform, FCM token, last seen | |
| Email address, display name, about | email is the account identifier and the contact-discovery key (exact match only) |
| Whether the account has a password and/or a linked Google account | password is stored only as a bcrypt hash |
| Media blob size and access times | |
| Presence/typing (ephemeral, to shared-chat users only) | |
| Block list | |
| Reports: only what the reporter chose to attach | |

NOT visible: message text, media content, voice, polls, locations, reactions,
edits, deletes, file names, mime types, captions.

## 13. Known limitations (honest list)

1. **No full forward secrecy.** A fresh sender ephemeral key protects against
   compromise of the SENDER'S key only. Because the recipient's identity key is
   long-term, anyone who later steals a recipient device's private key can
   decrypt stored past ciphertext addressed to it. Upgrade path: signed
   prekeys that rotate plus one-time prekeys (X3DH-like), then Double Ratchet.
2. **No post-compromise security** (no ratchet).
3. **Key transparency is absent:** a malicious server could serve a wrong
   public key. Mitigation: safety numbers / QR verification and key-change warnings.
4. **No history transfer** to a new device.
5. **Metadata is visible** (section 12). Sealed sender and padding are out of scope.
6. Local DB is encrypted at rest (SQLCipher) but unlocked while the app runs.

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
