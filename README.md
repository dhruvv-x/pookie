# POOKIE

End-to-end encrypted chat (Expo + Node/Socket.IO/MongoDB). Built phase by phase.

```
apps/server      Express 5 + Socket.IO + Mongoose + Redis + BullMQ
apps/mobile      Expo app (created in Phase 2)
packages/shared  zod schemas, constants, socket event types (used by both)
docs/PROTOCOL.md crypto design and metadata (read this first)
```

## Phase 1 status
Done: monorepo, env validation, shared contracts, all Mongoose schemas,
protocol doc, docker compose, CI.

## Run it
Requirements: Node 22+, pnpm, Docker.

```bash
pnpm install
cp .env.example apps/server/.env      # then fill JWT_ACCESS_SECRET and PHONE_HASH_PEPPER
#   openssl rand -base64 48           # run twice, one value for each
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
- Central error handler: no stack traces in production. Logs never include bodies.
