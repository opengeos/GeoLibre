# GeoLibre Node collaboration relay

This is the Docker-friendly, single-process host for GeoLibre's collaboration
protocol. It uses the same `@geolibre/collab-core` policy as the hosted
Cloudflare Worker and persists session state in SQLite.

```bash
npm run build -w geolibre-collab-node
PORT=8787 COLLAB_DB_PATH=./data/collab.sqlite npm start -w geolibre-collab-node
```

Configuration:

- `PORT` — HTTP/WebSocket port (default `8787`)
- `HOST` — listen address (default `0.0.0.0`)
- `COLLAB_DB_PATH` — SQLite file (default `./data/collab.sqlite`)
- `COLLAB_MAX_SNAPSHOT_BYTES` — maximum UTF-8 snapshot frame size (default
  `10000000`, `MAX_SNAPSHOT_BYTES` from `@geolibre/collab-core`, matching the
  hosted Worker and the root `docker-compose.yml`)
- `COLLAB_MAX_DOC_BYTES` — maximum persisted size of a session's op-level
  document (default `33554432`, 32 MiB, `MAX_DOC_BYTES` from
  `@geolibre/collab-core/crdt-relay`). Op-level clients send it in chunks of
  at most 512 KiB, so this bound is independent of the frame size; raise it on
  a host with memory to spare. A session migrated from a stored snapshot keeps
  that project even if it is larger; later growth is then refused
- `COLLAB_IDLE_TTL_MS` — time after the last participant disconnects before the
  session and its persisted data are deleted (default two hours)
- `ALLOWED_ORIGINS`: comma-separated list of allowed `Origin`/`Referer` values
  for `POST /sessions` (or `*` for any origin). When unset, defaults to
  GeoLibre's hosted origins (`geolibre.app`, `web.geolibre.app`,
  `viewer.geolibre.app`, `studio.geolibre.app`, `collab.geolibre.app`),
  `https://<subdomain>.geolibre-preview.pages.dev`, `localhost` / `127.0.0.1` /
  `*.localhost`, and `tauri://localhost` (requests with no `Origin`/`Referer`
  header are also allowed). Set this to your self-hosted app origin(s) so
  browser session creation does not return `403`.
- `TRUST_PROXY`: set to `true` or `1` when the relay runs behind a reverse
  proxy that overwrites or appends `X-Forwarded-For`, so `POST /sessions` rate
  limiting extracts the client IP from that header instead of the socket address
  (default `false`). Enable it only when clients cannot reach the relay
  directly; otherwise a direct client can supply arbitrary `X-Forwarded-For`
  values and bypass the per-IP rate limit.
- `TRUST_PROXY_HOPS`: number of trusted reverse-proxy hops in front of the
  relay when `TRUST_PROXY` is enabled (default `1`, minimum `1`). The client IP
  is read that many entries from the right of `X-Forwarded-For`, falling back
  to the socket address if fewer entries are present.
- `COLLAB_IDENTITY_SECRET`: HMAC-SHA256 secret shared with your deployment's
  identity issuer to verify `identityToken` on WebSocket join (default unset).
  When unset, `identityToken` is ignored, every joiner is anonymous, `GET /health`
  reports `identitySupported: false`, and `requireIdentity: true` is rejected.

Endpoints (the same set the hosted Worker serves):

- `GET /health` (also `GET /`): liveness check returning `{ ok: true, service: "geolibre-collab", identitySupported }`.
- `POST /sessions`: create a session (subject to `ALLOWED_ORIGINS` and per-IP rate limiting).
- `GET /sessions/:id/ws`: WebSocket upgrade endpoint for joining a session.
- `GET /sessions/:id/log` and `DELETE /sessions/:id/log`: host-only; download
  or clear the bounded session log (`Authorization: Bearer <hostToken>`).
- `GET /sessions/:id/snapshot`: host-only (`Authorization: Bearer <hostToken>`,
  returning `401` if no bearer token is supplied and `403` on an invalid token
  or unknown session); returns the current CRDT document snapshot as JSON by
  default, or `application/octet-stream` (with `X-Collab-Rev`,
  `X-Collab-State-Vector`, and `X-Collab-Y-Snapshot` headers) when
  `?format=binary` or `Accept: application/octet-stream` is sent. Pass
  `?checkpoint=1` or `?compact=1` to compact the stored CRDT log first.
- `GET /sessions/:id/stats`: host-only (`Authorization: Bearer <hostToken>`,
  returning `401` if missing and `403` on an invalid token or unknown session);
  returns secret-free session telemetry JSON (mode, revision, active peer
  counts, document storage and checkpoint stats, locked layer count, chat
  count, timestamps, and idle expiry).

Persist the directory containing `COLLAB_DB_PATH`, and terminate TLS at the
ingress so browsers can connect with `wss://`.

## Checking a deployment

`scripts/smoke.mjs` exercises the three endpoints against a running relay —
health, session creation, and a WebSocket join round-trip — and needs nothing
beyond Node:

```bash
node workers/collab-node/scripts/smoke.mjs http://127.0.0.1:8787
```

CI runs it against the freshly built image. The Dockerfile already imports the
staged bundle during `docker build`, so a missing `ws` or a broken
`@geolibre/collab-core` target fails there; this script covers the rest, which
only a running container shows: that the process starts and stays up, and that
it actually serves HTTP and completes a WebSocket upgrade.

## Volume ownership

The container runs as the unprivileged `node` user, and the image creates
`/data` so a fresh named volume inherits that ownership. Docker only does this
for a volume it creates: a volume that already has content from an image that
ran as root keeps its root ownership, and the relay then exits at boot with
`SQLITE_READONLY: attempt to write a readonly database`. Repair it once with

```bash
docker run --rm -v geolibre_geolibre-collab:/data busybox chown -R 1000:1000 /data
```

The same applies to the projects server's volume, using its `geolibre` user.
