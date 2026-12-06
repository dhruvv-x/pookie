# POOKIE

End-to-end encrypted chat (Expo + Node/Socket.IO/MongoDB). Built phase by phase.

```
apps/server      Express 5 + Socket.IO + Mongoose + Redis + BullMQ
apps/mobile      Expo app (created in Phase 2b)
packages/shared  zod schemas, constants, socket event types (used by both)
docs/PROTOCOL.md crypto design and metadata (read this first)
```

## Status
- Phase 1 done: monorepo, env validation, shared contracts, all Mongoose schemas, protocol doc, docker compose, CI.
- Phase 2a done: email + password and Google login, rotating refresh tokens, device registry, exact-email lookup.
  (Auth is email/Google. Phone OTP and Firebase are NOT used.)

## API (Phase 2a)
```
POST   /api/auth/register    {email, password, displayName, device}
POST   /api/auth/login       {email, password, device}
POST   /api/auth/google      {idToken, device}
POST   /api/auth/refresh     {refreshToken}
POST   /api/auth/logout      (Bearer)  ends THIS device
POST   /api/auth/logout-all  (Bearer)  ends every device
GET    /api/auth/me          (Bearer)
GET    /api/devices          (Bearer)
DELETE /api/devices/:id      (Bearer)  logs out one device
GET    /api/users/lookup?email=   (Bearer)  exact email match only
```

## Run it
Requirements: Node 22+, pnpm, Docker.

```bash
pnpm install
cp .env.example apps/server/.env      # then fill JWT_ACCESS_SECRET
#   openssl rand -base64 48           # one value for JWT_ACCESS_SECRET
pnpm infra:up                         # Mongo + Redis
pnpm dev:server
curl localhost:5000/health            # {"ok":true}
curl localhost:5000/ready             # {"ok":true,"mongo":true,"redis":true}
```

## Checks
```bash
pnpm typecheck && pnpm lint && pnpm test
```

## Security defaults
- Server exits if a required env value is missing, short, or `CORS_ORIGINS` is `*`.
- Redis-backed rate limiting, helmet, strict CORS allow-list, 100 kb JSON limit.
- Passwords: bcrypt cost 12, 72-byte limit enforced, dummy-hash compare so login timing does not reveal accounts.
- Access JWT 15 min (HS256 pinned), refresh tokens random 256-bit, stored hashed, rotated on every use, reuse revokes the family.
- Every authenticated request checks the device is not revoked, so logout is immediate.
- Central error handler: no stack traces in production. Logs never include bodies.
