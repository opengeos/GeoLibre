# Real-time collaboration (live-synced sessions)

> Status: **experimental MVP** (issue [#307](https://github.com/opengeos/GeoLibre/issues/307)).
> Disabled unless `VITE_GEOLIBRE_COLLAB_URL` is configured.

GeoLibre's project sharing is otherwise snapshot-based (upload to
share.geolibre.app). This feature adds a **live** mode: several people open the
same session and see each other's layer/style/view edits in real time, with
presence cursors and viewport indicators. It targets classrooms, workshops, and
small teams.

## What syncs

- **Project state** — layers, layer groups, styles, basemap, and the rest of
  the project. Synced op by op over a shared Yjs document (#3530), so
  simultaneous edits merge; each participant keeps their own camera, plugin
  activation and selection. Clients and relays without op-level support fall
  back to whole-project snapshots.
- **Presence** — each participant's live cursor position and viewport rectangle,
  plus a name + color. Presence is ephemeral and never persisted.
- **Chat** — short text messages with an optional attached map coordinate (#754).
  Bounded recent history is relayed to late joiners; never written to a project.
- **Permissions** — the host's per-participant view-only / can-edit overrides
  (#754), broadcast on the participant list as `editOverride`.
- **Comments** — map comment add / reply / resolve / delete actions, relayed as
  `comment-mutation` frames and applied to each peer's store.

## Architecture

```
 Desktop/Web app A                Cloudflare Worker                Desktop/Web app B
 ┌────────────────┐   wss     ┌──────────────────────────┐  wss   ┌────────────────┐
 │ useCollaboration│ ───────► │  CollabSession (Durable   │ ◄───── │ useCollaboration│
 │  (Zustand store)│ ◄─────── │  Object): holds latest    │ ─────► │  (Zustand store)│
 └────────────────┘  snapshot │  snapshot + presence map, │ snapshot└────────────────┘
                     /presence │  fans out to all peers    │ /presence
                               └──────────────────────────┘
```

There is **one centralized relay** (a Cloudflare Durable Object, or the
self-hosted Node relay), not a P2P mesh. The relay holds the session's
authoritative document so a late joiner is bootstrapped immediately, and fans
every message out to the other connected sockets.

### Why a central relay with a CRDT document

The first version broadcast whole-project snapshots and kept whichever arrived
last, the simplest thing that works: the store is the single source of truth,
and `serializeProject`/`parseProject` already produce a validated wire format.
Its costs were that two people editing at once overwrote each other, that a
collaborator's edit cleared your undo history, and that every edit re-sent the
whole project under a 10 MB cap. Op-level sync over a Yjs document (#3530)
removes all three while keeping the relay: it enforces permissions and layer
locks, persists the session, and bootstraps late joiners, which a P2P mesh
could not. The store stays the source of truth for the UI; the document is the
merge layer between participants. Yjs loads lazily with the collaboration code,
so it costs nothing when collaboration is off.

## Op-level document model (#3530)

Project state is synced op by op over a [Yjs](https://docs.yjs.dev/)
document, so simultaneous edits merge instead of overwriting each other. The
shared model is `ProjectDoc` in `packages/collab-core/src/crdt.ts`
(`@geolibre/collab-core/crdt`), used by the relays and the app alike:

| Root | Type | Holds |
| --- | --- | --- |
| `fields` | `Y.Map` | every top-level project key except `layers` |
| `layers` | `Y.Map` | layer id to a `Y.Map` of that layer's properties |
| `layerOrder` | `Y.Array` | layer ids, bottom to top as in `project.layers` |

Plain objects are nested `Y.Map`s at any depth, so two people changing
different properties of one layer (its fill colour and its line width, say)
both keep their change. Arrays and scalars are single values, where the last
writer wins on that one value. A layer's `geojson` FeatureCollection is stored
feature by feature (`meta`, `features` keyed by a generated key, and an `order`
array), so concurrent edits to different features of one layer merge too, and
editing one feature of a large layer sends a few hundred bytes rather than the
layer. Each feature is one value, though, so two people editing the same
feature at once (even different attributes of it) is a conflict. The document
records each feature's revisions, so a concurrent edit to the same feature, or
an edit racing a delete of that feature, is flagged as a conflict: both
versions are preserved (with their authors, except that a version written by a
snapshot-fallback peer shows an unknown participant), the live feature is
provisional until resolved (edits made while partitioned may already show one
of the versions, or the delete), and a participant chooses which version wins.

`ProjectDoc.write(project, origin)` diffs a whole project against the document
and records only the differences in one transaction tagged with `origin`;
`read()` rebuilds the project and reuses the previous object for every layer no
update touched. `createLocalUndoManager` gives each participant a
`Y.UndoManager` that records only that participant's own transactions, so
undoing never reverts a collaborator's edit.

Updates travel either as base64 in JSON frames (`crdt-v1`) or as raw binary
WebSocket frames (`crdt-bin-v1`, defined in `packages/collab-core/src/crdt-binary.ts`),
saving ~25% wire bandwidth by avoiding base64 expansion. `splitUpdate` /
`splitUpdateBytes` cut an update larger than `MAX_UPDATE_CHUNK_BYTES` (512 KiB)
into numbered chunks and `UpdateAssembler` rebuilds it on the far side, so a
project well beyond the snapshot cap syncs without any single WebSocket message
nearing a platform limit.

### Op-level sync over the relays

Both relays share one runtime-agnostic `CollabSessionController`
(`packages/collab-core/src/session-controller.ts`) and keep each session's
authoritative document in a `RelayDoc` (`packages/collab-core/src/crdt-relay.ts`,
`@geolibre/collab-core/crdt-relay`):

1. A client that speaks op-level sync joins with `features: ["crdt-v1"]`, or
   `features: ["crdt-v1", "crdt-bin-v1"]` to opt into binary Yjs framing. The
   relay answers with `features: ["crdt-v1"]` (or `["crdt-v1", "crdt-bin-v1"]`
   when binary framing was negotiated) in `welcome`, and leaves `welcome.snapshot`
   null.
2. The client sends `doc-sync` (as a JSON `{ type: "doc-sync", stateVector }`
   frame or a `crdt-bin-v1` binary type `3` frame carrying the raw state vector).
   The relay replies with the updates the client lacks followed by `doc-synced`
   (matching the request's framing), from which the client computes and sends
   whatever the relay lacks. A reconnecting client keeps its document, so edits
   made while offline reach the session on the next sync.
3. Each local change is one `doc-update` (JSON `{ update, chunk? }` or binary
   `crdt-bin-v1` type `1`). The relay applies it to its document, stores it, and
   fans it out to each peer in that peer's negotiated format: binary `crdt-bin-v1`
   type `2` frames to binary peers, JSON `doc-update` frames to JSON CRDT peers,
   and whole `snapshot` frames to legacy snapshot peers.

**Binary frame layout (`crdt-bin-v1`).** Every binary WebSocket frame starts
with an 8-byte header: 4-byte ASCII magic `"GLCB"` (`0x47 0x4c 0x43 0x42`),
version `0x01`, frame type (`1` = client `doc-update`, `2` = server
`doc-update`, `3` = client `doc-sync`, `4` = server `doc-synced`), flags bitmask
(`0x01` = chunk header present), and a reserved zero byte. Multi-byte integers
are big-endian; server frames carry `rev` (`u32`) and (for `doc-update`) a
length-prefixed UTF-8 `origin` before the optional chunk header and raw Yjs
payload bytes. All binary frames pass through the same `SessionEngine` size
caps, join/negotiation checks, permissions, locked-layer reverts, and protected
field guards as JSON frames.

The relay enforces the same rules as for snapshots. An update from a
participant who cannot edit is refused with `error: forbidden`. An update from
a guest that touches a layer the host locked is applied and immediately undone
on the relay; both the update and its inverse are fanned out (the sender gets
the inverse plus `error: layer-locked`), so every client converges on the
unchanged layer. As with a refused snapshot, the whole update is undone, so
an edit to an unlocked layer made in the same update is undone with it. A
chunk out of order or an unreadable update answers `error: resync`, after
which the client runs `doc-sync` again.

**Persistence.** Every accepted update is appended to a log; once the log
passes 4 MiB or 256 entries it is folded into a fresh base state
(`Y.encodeStateAsUpdate`). Both are split into 1 MiB rows, under the Durable
Object's 2 MB SQLite value cap: `collab_doc_base` / `collab_doc_log` in the
Durable Object, `collab_doc_chunks` in the Node relay's database. The Durable
Object reloads the document from these rows after a hibernation wake.

**Size.** The document is bounded by `COLLAB_MAX_DOC_BYTES` (default 32 MiB,
`MAX_DOC_BYTES`), not by the 10 MB frame cap, because no frame carries more
than one 512 KiB chunk. An update that would grow the document past it is
refused with `error: too-large`. A Durable Object has 128 MB of memory and a
live document takes a few times its encoded size, which is why the shared
default stays there; a self-hosted Node relay can raise it.

**Migration and older clients.** A session that has only a stored
whole-project snapshot (created before op-level sync) is migrated into a
document the first time the relay opens it, and the snapshot copy is then
deleted. Clients that join without `crdt-v1` keep working: their `snapshot`
frames pass the same checks as before and are written into the document as the
differences from it, and every document change reaches them as a whole
`snapshot`. The comment list the relay maintains from `comment-mutation`
frames lives in the document's `comments` field.

## Sync protocol

All frames are JSON, and each direction is a discriminated union on `type`
(`ClientMessage` and `ServerMessage`). The relays' types live in
`packages/collab-core/src/protocol.ts` (`@geolibre/collab-core/protocol`, with
`project` typed as `unknown`); the frontend keeps a parallel copy in
`apps/geolibre-desktop/src/lib/collab-protocol.ts` with `project` typed as
`GeoLibreProject`. Keep the `type` discriminants and field names in sync.

Client → server:

| type | payload | notes |
| --- | --- | --- |
| `join` | `displayName, color, hostToken?, inviteToken?, identityToken?, features?` | first frame after connect; the relay assigns the `clientId` (returned in `welcome`); `features: ["crdt-v1", "crdt-bin-v1"]` opts into op-level sync and binary Yjs framing |
| `doc-sync` | `stateVector` | op-level clients: ask for the document updates this client lacks |
| `doc-update` | `update, chunk?` | op-level clients: one Yjs update (or one chunk of it); co-editors only |
| `snapshot` | `project, rev` | a debounced project push; co-editors only |
| `presence` | `cursor?, view?` | throttled cursor / viewport |
| `set-mode` | `mode` | host only |
| `set-participant-mode` | `clientId, canEdit` | host only; pin one guest to can-edit / view-only (#754; persisted per participant key, so it survives a reconnect only for identity/invite joins — see *Moderation*) |
| `mint-invite` | `role, maxUses?` | host only; mint a co-edit or view-only invite link |
| `revoke-invite` | `token` | host only; invalidate an active invite link |
| `set-session-config` | `requireIdentity` | host only; mandate signed-in identity to join |
| `set-layer-locks` | `lockedLayerIds` | host only; mark specific layer IDs read-only |
| `kick-participant` | `clientId, reason?` | host only; disconnect a participant |
| `block-participant` | `clientId, reason?` | host only; disconnect and bar that participant key from rejoining (see the caveat under *Moderation*) |
| `chat` | `text, coordinate?` | a chat message, with an optional attached map coordinate (#754) |
| `comment-mutation` | `action` | add / reply / toggle-resolve / delete a map comment; validated and rate-limited by the relay |

Server → client:

| type | payload | notes |
| --- | --- | --- |
| `welcome` | `clientId, role, mode, participants[], snapshot \| null, presence, chat[], rev, requireIdentity, identitySupported, lockedLayerIds, invites[], features` | sent once on join; the late-joiner bootstrap; `snapshot` is null for an op-level client |
| `doc-update` | `update, chunk?, origin, rev` | a document update the client lacks, or a peer's change |
| `doc-synced` | `stateVector, rev` | ends the reply to `doc-sync` |
| `snapshot` | `project, origin, rev` | fan-out of a peer's snapshot; also sent back to a sender whose snapshot was refused as `layer-locked`, with `origin: "relay"` and the stored project, so the sender drops the refused change and its next edit can sync |
| `presence` | `clientId, cursor?, view?` | fan-out of a peer's presence |
| `participants` | `participants[]` | on join / leave / role / permission change; each carries `editOverride` and `identity` |
| `mode` | `mode` | host changed the session mode |
| `invite-created` | `invite` | fan-out of a new invite link created by host |
| `invite-revoked` | `token` | fan-out when host revokes an invite link |
| `session-config` | `requireIdentity` | broadcast when session identity policy changes |
| `layer-locks` | `lockedLayerIds` | broadcast when host locks/unlocks layer IDs |
| `kicked` | `reason` | sent to a participant who was kicked or blocked by the host |
| `chat` | `message` | fan-out of a chat message (echoed to the sender, so order is server-authoritative) (#754) |
| `comment-mutation` | `action` | fan-out of a peer's comment change |
| `error` | `code, message` | `forbidden`, `too-large`, `bad-message`, `not-found`, `identity-required`, `identity-unavailable`, `layer-locked`, or `resync` |

### Client side of op-level sync

`lib/collab-doc-sync.ts` (`CollabDocSync`) holds this participant's copy of
the document. `useCollaboration` joins with `features: ["crdt-v1"]` once the
model has loaded (it is fetched when the hook mounts); when the relay's
`welcome` lists the feature too, the session runs op by op, otherwise it uses
snapshots as before.

- **Local edits.** The debounced store subscription builds the same egress
  snapshot as before and calls `pushLocal(project, base)`, which runs
  `ProjectDoc.writeChanges`: only what changed between `base` (the project as
  the store last took it from the session) and the new snapshot is written.
  A peer's edit that arrived after `base` is therefore never reverted, a layer
  a peer deleted is not brought back by an edit to it, and a peer's new layer
  is kept. Camera, plugin activation and selection are never written, and
  comments are left to the relay's `comment-mutation` handling.
- **Remote edits.** Inbound updates are applied to the document and, after a
  short coalescing delay, the document's project is applied to the store
  through the same path a peer's snapshot used to take. If a local edit is
  still waiting behind the debounce, the apply waits for it, so replacing the
  store cannot drop an edit before it reached the document.
- **Joining.** Nothing is written before the first `doc-synced`. A host whose
  session document is empty seeds it with their project (comments included);
  everyone else takes the session's project.
- **Errors.** `resync` (and an unreadable frame) reruns `doc-sync`;
  `forbidden` discards the local document and syncs a fresh one, since an
  update the relay refused would block every later one; `too-large` pauses
  outbound sync as before.

### Echo / feedback-loop prevention

The adapter caches `lastAppliedContent` (the serialized project string). Before
applying an inbound snapshot it sets `lastAppliedContent` to the
post-normalization string, then applies via `loadProject`. The store
subscription that `loadProject` triggers re-serializes to an identical string and
is suppressed, so a remote apply is never re-broadcast — the exact trick
`useEmbedBridge` uses with `lastPostedContent`. Frames whose `origin` is our own
`clientId` are also ignored defensively (the relay already excludes the sender).

### Undo interaction

In an op-level session each participant has their own undo history: a
`Y.UndoManager` (`createLocalUndoManager`) that records only that
participant's transactions. `useCollaboration` installs it as the store's
`HistoryDelegate` (`setHistoryDelegate` in `@geolibre/core`), so Ctrl/Cmd+Z,
the Edit menu, and their enabled states all go to it, and the store records no
snapshot history of its own while the session lasts. Undo reverts your last
edit for everyone and leaves collaborators' edits, and their histories, alone;
a collaborator's edit no longer clears yours. Leaving the session removes the
delegate.

On the snapshot fallback, remote snapshots are still applied through
`loadProject`, which ends with `clearHistory()`, so there a collaborator's edit
clears your undo history.

## Durable Object (`workers/collab`)

- `POST /sessions` — host creates a session: generates a short base32 code, mints
  a host token, stores `{ mode, hostToken, requireIdentity }`, returns
  `{ sessionId, hostToken, mode, requireIdentity }` to the host only. A
  disallowed origin gets `403` and a rate-limited caller `429` (see the operator
  note under *Chat*).
- `GET /sessions/:id/ws` — WebSocket upgrade, routed to
  `env.COLLAB_SESSION.get(idFromName(id))`.
- `GET /sessions/:id/log` / `DELETE /sessions/:id/log` — host-only download or
  clear of the session log (`Authorization: Bearer <hostToken>`).
- `GET /health` (also `/`) — `{ ok, service, identitySupported }`.

`CollabSession` uses the **WebSocket Hibernation API** so idle sessions evict
from memory while keeping sockets open. Per-socket participant metadata is kept
via `ws.serializeAttachment()` (survives hibernation). Durable storage holds the
session document (see *Op-level sync over the relays*), a monotonic `rev`, the
`mode`, the `hostToken`, and a bounded `chat` log; presence and per-participant permission overrides are kept on the
in-memory / per-socket attachment. Server-side enforcement: a `snapshot` from a
guest who cannot edit (session `view-only`, or a host-set per-participant
view-only override) is dropped with an `error: forbidden`; `set-mode` and
`set-participant-mode` require the host token. Oversized snapshots (> 10 MB by
default) are rejected with `error: too-large`; the cap sits under Cloudflare's
32 MiB ceiling on a received WebSocket message. The document is stored in
chunks across rows of SQLite tables, because a Durable Object caps both a
key/value entry and a single SQLite value at 2 MB — well under what portable
GeoJSON from local files and external plugins needs. An empty session is
reclaimed after a TTL via a storage alarm, which drops the chunks with the rest
of the database.

## Frontend

- `lib/collab-protocol.ts` — the frontend copy of the message types.
- `lib/collab-doc-sync.ts` — op-level sync: the participant's document,
  three-way local pushes, remote applies and per-user undo (see *Client side of
  op-level sync*).
- `lib/collab-client.ts` — WebSocket transport, `resolveCollabBaseUrl()` (wss/loopback
  validation, returns `null` when unset), exponential-backoff reconnect.
- `hooks/useCollaboration.ts` — orchestration: subscribes to the store
  (debounced, deduped snapshot push for co-editors), reads `map` `mousemove`
  (throttled) and `moveend` for presence, routes inbound frames, and exposes
  start/join/leave/set-mode actions. Inert no-op when `resolveCollabBaseUrl()` is
  `null`.
- `lib/build-project-snapshot.ts` — the shared `buildProjectSnapshot()` lifted
  from `useEmbedBridge` so the bridge and the adapter share one definition.
- Store: an ephemeral `collaboration` slice (`packages/core`), excluded from the
  project file (never read by `projectFromStore`) and from undo history (never
  added to `partialize`).
- `components/layout/RemoteCursorsOverlay.tsx` — renders remote cursors as
  MapLibre Markers and viewport rectangles as a dedicated GeoJSON line layer.
- `components/layout/CollaborateDialog.tsx` + a flag-gated `TopToolbar` entry.
- `components/layout/CollaborationStatusBadge.tsx` — the persistent on-canvas
  badge that hosts the participant roster (with the host's per-participant
  permission toggles) and the chat drawer (#754). `useCollaboration` is owned by
  `DesktopShell` and passed to both the dialog and this badge, so they share one
  socket. `participantCanEdit()` (in `lib/collab-protocol.ts`) is the shared
  effective-permission helper used by the relay-mirrored client UI.

## Identity & permissions (MVP)

Anonymous. The host starts a session and shares a code/link; joiners pick a
display name and a color. The host chooses the session **mode**:

- **view-only** — guests can watch and see presence, but their snapshot pushes
  are rejected server-side.
- **co-edit** — anyone with the link can edit.

**Per-participant overrides (#754).** Beyond the session-wide mode, the host can
pin an individual guest with `set-participant-mode { clientId, canEdit }`. The
relay records the override on that socket's attachment (so it survives a
hibernation wake) and re-broadcasts the participant list with an `editOverride`
field (`true` / `false`, or `null` to follow the session mode). Effective edit
permission, computed identically on the client and the relay, is: the host
always edits; otherwise the override wins; otherwise the session mode applies. A
guest pinned to view-only has their `snapshot` pushes rejected with
`error: forbidden`, exactly like the session-wide view-only path. An override is
also persisted against the guest's **participant key**, so it is reapplied when
they rejoin — but only for identity- and invite-based joins, for the same reason
a block is (see *Moderation* below): an anonymous guest arrives with a fresh
`clientId` and therefore a fresh key, so their override reverts to the session
default on reconnect. The host roster surfaces a per-guest toggle; other
participants see each guest's current permission read-only.

The host token (returned only to the creator) gates `set-mode` and
`set-participant-mode`, so a guest can't escalate the session or another guest.
Codes are unguessable and sessions auto-expire. The relay assigns each
participant's `clientId` server-side (the client-supplied value is ignored) so
one participant can't claim another's identity, and it validates the `color` to
a hex value before storing/broadcasting it.

### Signed-in identity (optional)

A joiner may present an `identityToken`. It is **not** self-reported JSON: the
relay verifies an HMAC-SHA256 signature over the token's payload segment before
it will populate `participant.identity`, so a client cannot mint an account,
impersonate another user, or wear the roster's verified badge. The format is

```
<base64url(payloadJSON)>.<base64url(hmacSha256(base64url(payloadJSON)))>
```

with payload claims `{ userId, username, provider?, exp? }`. `verifyIdentityToken`
in `@geolibre/collab-core` is the single implementation both relays call, and
`signIdentityToken` alongside it mints one.

Identity is **off unless a deployment opts in** by setting the signing secret
shared with its issuer — `COLLAB_IDENTITY_SECRET` (a Worker secret for
`workers/collab`, an environment variable for `workers/collab-node`). With no
secret configured:

- every `identityToken` verifies to null, so all joiners are anonymous;
- `requireIdentity` cannot be turned on — `POST /sessions` answers `400` and
  `set-session-config` answers `error: identity-unavailable`, rather than arming
  a gate that would reject every guest including the host's own collaborators;
- `GET /health` and every `welcome` report `identitySupported: false`, which is
  how the Collaborate dialog decides to hide the "require a signed-in account"
  option entirely.

**The GeoLibre server API as issuer (#3530).** `backend/geolibre_server_api`
mints these tokens for its accounts at `POST /api/collab/identity-token` (see
[the server API reference](server-api.md#post-apicollabidentity-token)). To
enable it, give the server `GEOLIBRE_COLLAB_IDENTITY_SECRET` and the relay the
same value as `COLLAB_IDENTITY_SECRET` (the root `docker-compose.yml` passes
one `COLLAB_IDENTITY_SECRET` to both). When the user is signed in to that server
(the share server's OAuth sign-in), `useCollaboration` presents a token on
every (re)connect's `join`, reusing one while it has more than a minute left
and otherwise requesting a new one
(`lib/collab-identity.ts`), so the roster shows the account, the session log
attributes joins to it, blocks and permission overrides key on `user:<id>`,
and the host can turn on "require a signed-in account". Only this five-minute,
single-purpose token reaches the relay, never the OAuth access token; the relay
checks it offline with the shared secret. A user who is not signed in, or a
server without the secret, joins anonymously as before.

The token carries the account's id and username, so a signed-in user's
identity goes to whichever relay the deployment configures
(`VITE_GEOLIBRE_COLLAB_URL` / `GEOLIBRE_COLLAB_URL`). The secret is symmetric:
whoever holds it can also mint tokens for any account (`signIdentityToken`),
so every holder, the server and each relay, must be trusted to issue
identities, not just to see users' names. The server only issues tokens when
an operator configures that shared secret, which makes the pairing an
explicit operator decision.
Tokens carry no audience: any relay holding the same secret accepts one until
it expires (five minutes by default), so share a secret only among relays of
one deployment.

The stock hosted relay leaves the secret unset, so the identity path stays
dormant there until a deployment pairs a relay with its server API.

### Moderation

`kick-participant` disconnects a participant. `block-participant` also records
their **participant key** so the relay refuses the next join. That key is
`user:<userId>` for a verified identity, `invite:<token>` for a single-use
invite join (`maxUses: 1`), and otherwise `anon:<clientId>` (including anonymous
guests who join via a shared multi-use invite link), where `clientId` is minted
fresh on every join.

The same key backs a persisted per-participant override, so both carry the same
caveat: a block or override is durable across reconnects only for signed-in
identities (`user:<userId>`). A `maxUses: 1` invite is exhausted on its first
join, so reconnecting with that exhausted token does not match the invite and
receives a fresh `anon:<clientId>` key. For a shared multi-use invite link,
keying on `anon:<clientId>` keeps a host's override or kick/block on one guest
from affecting every other guest sharing the link; revoking the invite with
`revoke-invite` stops the token from granting its invite role, while anonymous
joins remain open whenever `requireIdentity` is off. **An anonymous guest
(including one on an unrevoked or revoked invite link) can rejoin by
reconnecting**, since they receive a fresh `clientId`. Blocking is a moderation
convenience, not a security boundary; for an enforceable per-user ban, enable
`requireIdentity` with a configured identity provider so anonymous joins are
rejected and `user:<userId>` blocks apply to every rejoin.

## Chat (#754)

A lightweight, in-session text channel. A `chat { text, coordinate? }` frame is
validated server-side (non-empty, trimmed, capped at 2000 chars; the coordinate
runs through the same finite-number sanitizer as presence) and fanned out to
**every** participant including the sender, so the relay's ordering is the single
source of truth (clients render from the echo rather than optimistically). Each
message carries a server-assigned `id` and `ts`. The relay keeps a bounded,
persisted history (last 50 messages) so a late joiner (or a post-hibernation
welcome) sees the recent conversation via the `welcome.chat[]` bootstrap. Chat
is open to everyone in the session, including view-only guests; only project
edits are gated. A message can attach the sender's current map center as a
clickable coordinate that recenters the recipient's map. Chat lives on the
on-canvas status badge so it is reachable while working on the map; it is
ephemeral and never written to a project file.

> **Operator note:** `POST /sessions` validates the request `Origin` (or
> `Referer`) against `ALLOWED_ORIGINS` via `isAllowedOrigin` (defaults to the
> hosted origins (`geolibre.app`, `web.geolibre.app`, its legacy
> `viewer.geolibre.app` alias, `studio.geolibre.app`, and
> `collab.geolibre.app`), single-label HTTPS deployment hosts under
> `*.geolibre-preview.pages.dev`, loopback hosts (`localhost`, `*.localhost`,
> and `127.0.0.1`), and `tauri://localhost`). Nested or custom-port preview hosts
> and look-alike domains are rejected; the shared `opengeos.org` GitHub Pages
> preview origin is deliberately not trusted) as browser-origin filtering
> and defense-in-depth (not authentication or a general server-side access gate)
> and enforces a per-IP creation limit (10 requests / 60 s), using the
> required `COLLAB_RATE_LIMITER` binding on the Worker and `checkRateLimit`
> on the Node relay. `Access-Control-Allow-Origin: *` is
> still sent on responses so non-browser clients (e.g. Tauri) are not blocked by
> CORS; non-browser clients may omit these headers and remain supported, unless a
> verifiable credential requirement is added. Configure `ALLOWED_ORIGINS`
> (comma-separated list) to restrict which browser origins may create sessions in
> production.

## Feature flag

Set `VITE_GEOLIBRE_COLLAB_URL` to the relay base (e.g.
`wss://collab.geolibre.app`, or `ws://127.0.0.1:8787` for `wrangler dev`). When
unset, the hook is inert and all collaboration UI is hidden, so production builds
ship the feature dark. The Tauri CSP `connect-src` must list the wss host (the
existing `https:` directive does **not** authorize `wss:`).

In the Docker image the same setting is available at **container runtime** as
`-e GEOLIBRE_COLLAB_URL=…`: the entrypoint validates it, writes it into
`geolibre-runtime-config.js`, and `resolveCollabBaseUrl()` prefers that over the
build-time variable — so a prebuilt image can be pointed at a self-hosted relay
without a rebuild. A value that is not `wss://` (or `ws://` on loopback) fails the
container boot rather than silently leaving collaboration dark. The entrypoint also
substitutes the relay's origin into the nginx CSP's `connect-src`
(`__GEOLIBRE_COLLAB_CONNECT_SRC__` in `docker/nginx.conf`), since that directive
has no bare `wss:` — so unlike the desktop build below, the web/Docker path needs
no manual CSP edit. See
[Run with Docker](getting-started.md#self-hosted-sharing-and-collaboration-servers).

> **Self-hosting note:** the desktop CSP pins `wss://collab.geolibre.app` (plus
> `ws://localhost`/`127.0.0.1` for dev). Pointing the desktop build at a
> different relay means updating `connect-src` in
> `apps/geolibre-desktop/src-tauri/tauri.conf.json` and rebuilding — the CSP and
> the `VITE_GEOLIBRE_COLLAB_URL` flag are independent knobs. The web build
> inherits the page's CSP instead, so it only needs the env var.

## Deploying the relay (`collab.geolibre.app`)

Two hosts implement the same protocol and import the same permission/validation
core:

- `workers/collab` is the Cloudflare Durable Object used by the hosted service.
  New session creation requires the `COLLAB_RATE_LIMITER` binding configured
  in `workers/collab/wrangler.toml`. A missing or failed binding returns `503`;
  there is no isolate-local fallback that can reset the budget. A platform
  limiter outage therefore pauses new session creation until it recovers.
  Structured warnings distinguish `binding_missing` from `binding_error`;
  raw exception messages are omitted to avoid logging credentials or keys.
  Health checks
  and existing session routes remain available. The [Cloudflare Rate Limiting
  API](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
  applies approximate limits per Cloudflare location, rather than a strict
  global quota.
- `workers/collab-node` is the self-hostable Node/SQLite relay. It is included
  as `geolibre-collab` in the root `docker-compose.yml`; its persistent database
  is mounted at `/data/collab.sqlite`. It serves the same HTTP endpoints as
  the Worker, including the host-only session log, which it keeps in SQLite
  under the same entry-count and byte bounds. Configure `COLLAB_MAX_SNAPSHOT_BYTES`
  (default 10,000,000 bytes everywhere: both relays and the compose file share
  `MAX_SNAPSHOT_BYTES` from `@geolibre/collab-core`) and `COLLAB_IDLE_TTL_MS`
  (default two hours) when needed.

The Node relay currently stores the audit log as capped JSON and synchronously
rewrites it on each recorded event, including snapshots. Per-frame session
reads skip that log. This format suits smaller self-hosted deployments; measure
event throughput before using a busy shared relay. Per-entry SQLite rows and
byte counters are the next storage improvement for sustained high event rates.

Both relay implementations accept `COLLAB_MAX_SNAPSHOT_BYTES` as a positive
integer number of bytes. For the Cloudflare relay, set it as a Worker variable,
for example:

```toml
[vars]
COLLAB_MAX_SNAPSHOT_BYTES = "10000000"
```

The configured value must remain below the deployment platform's WebSocket
message-size limit.

**Upgrade note:** the Compose default increases from 1,000,000 to 10,000,000
bytes (1 MB to 10 MB, a tenfold increase) to match both relay implementations.
Set `COLLAB_MAX_SNAPSHOT_BYTES=1000000` to retain the earlier, lower limit.

The hosted relay deploys to Cloudflare Workers the same way as `workers/viewer`:

- **CI:** `.github/workflows/deploy-collab.yml` deploys on any push to `main`
  that touches `workers/collab/**` (or via manual `workflow_dispatch`). It reuses
  the existing `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` repo secrets — the
  token needs the **Workers Scripts Write** permission (Cloudflare's "Edit
  Cloudflare Workers" template includes it). Deploying the Durable Object is part
  of the same script upload, so no separate Durable Objects permission is needed.
- **Manual:** `cd workers/collab && npx wrangler deploy`.

`wrangler.toml` already declares the `collab.geolibre.app` custom-domain route and
the SQLite Durable Object migration, so the first deploy provisions DNS, TLS, and
the DO class automatically — no manual Cloudflare dashboard steps. SQLite-backed
Durable Objects are available on the free Workers plan.

Once the relay is live, point the app at it by setting
`VITE_GEOLIBRE_COLLAB_URL=wss://collab.geolibre.app` in the web/Pages build
environment. Until that env var is set, the feature stays dark.

## Limitations / v2

- **Conflict granularity**: concurrent edits merge per property and per
  feature. Two people changing the *same* property at once still resolve to
  one of the two values, and arrays other than a layer's features (layer
  groups, bookmarks, widgets) are single values. Concurrent edits to the same
  feature are flagged for a participant to resolve instead, with the live
  value provisional until then (op-level sessions only; the snapshot fallback
  keeps last-write-wins).
- **Payload size**: op-level sessions are bounded by `COLLAB_MAX_DOC_BYTES`
  (32 MiB by default) rather than the 10 MB frame cap. Clients on the
  snapshot fallback are still bound by `COLLAB_MAX_SNAPSHOT_BYTES` and stop
  receiving the project once it outgrows that.
- **Snapshot fallback**: older clients, and sessions on an older relay, keep
  last-write-wins and the undo behaviour described above.

## Testing

Automated:

- `npm run test:worker` typechecks both relays and runs the Node relay's socket
  integration suites, including `workers/collab-node/test/crdt.test.ts`
  (op-level convergence of two clients, view-only and layer-lock enforcement,
  snapshot-client bridging, migration, persistence across a restart with log
  compaction, and a project over 12 MB).
- `npm run test:frontend` runs `tests/collab-protocol.test.ts` (protocol
  round-trip including the `set-participant-mode` / `chat` frames,
  `resolveCollabBaseUrl` validation, echo-suppression logic, and the
  `participantCanEdit` effective-permission helper), the shared relay
  conformance suite, and the op-level suites: `tests/collab-crdt.test.ts`
  (document model, three-way writes, undo isolation, framing),
  `tests/collab-crdt-relay.test.ts` (`RelayDoc`) and
  `tests/collab-doc-sync.test.ts` (two clients through a relay document,
  per-user undo, offline edits, the history delegate).

### Testing the full feature locally

Collaboration is dark until `VITE_GEOLIBRE_COLLAB_URL` points at a running
relay, so local testing has two parts: run the relay, then run the app against
it.

1. **Start a relay** in one terminal. For the Cloudflare implementation:

   ```bash
   cd workers/collab && npx wrangler dev --port 8787 --local
   # → Ready on http://localhost:8787
   ```

   Or run the self-hostable Node implementation:

   ```bash
   npm run build -w geolibre-collab-node
   npm start -w geolibre-collab-node
   ```

2. **Start the app pointing at that relay** in another terminal:

   ```bash
   VITE_GEOLIBRE_COLLAB_URL=ws://127.0.0.1:8787 npm run dev
   # → http://localhost:5173
   ```

   Or put `VITE_GEOLIBRE_COLLAB_URL=ws://127.0.0.1:8787` in
   `apps/geolibre-desktop/.env.local` so you don't repeat it. With the variable
   unset the Collaborate menu item stays hidden — that is the feature flag
   working. (For the desktop shell use `npm run tauri:dev` with the same
   variable; the Tauri CSP already allows `ws://127.0.0.1:*` / `ws://localhost:*`.)

3. **Open two independent windows** at `http://localhost:5173` — a normal window
   plus an incognito window works well so they don't share state.

4. **Drive a session:**
   - Window A: **Project → Collaborate…**, enter a name, pick a color, **Start
     session** (choose *Anyone can edit*). Copy the session code or the share
     link.
   - Window B: open the share link directly (the Collaborate dialog auto-opens
     with the code prefilled — just enter a name and **Join**), or open
     **Project → Collaborate…** and paste the code.
   - Verify: B immediately sees A's existing layers; adding/removing a layer,
     changing a style, or panning in A reflects in B within ~300 ms; each window
     shows the other's live **cursor** and a dashed **viewport rectangle**;
     toggling A (the host) to *view-only* blocks B's edits.
   - Verify Parts 3 & 4 (#754) via the on-canvas status badge (bottom-left,
     click to expand): A (the host) can flip B between **Can edit** and
     **View-only** per-participant in the roster, and either window can send a
     **chat** message (optionally attaching the current map center, which the
     other side can click to recenter).

**Relay-only smoke test (no UI):** with `wrangler dev` running, `POST` to
`http://127.0.0.1:8787/sessions` to mint a code, then open a WebSocket to
`ws://127.0.0.1:8787/sessions/<code>/ws` and exchange `join` / `snapshot` /
`presence` frames — the quickest way to confirm the relay independent of the
front end.
