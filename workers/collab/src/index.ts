// collab.geolibre.app
//
// Relay for GeoLibre live-collaboration sessions. A thin router in front of the
// CollabSession Durable Object:
//
//   POST /sessions              -> create a session, return its code + host token
//   GET  /sessions/:id/ws       -> WebSocket upgrade into that session's actor
//   GET  /sessions/:id/log      -> host-only session log (Authorization: Bearer)
//   DELETE /sessions/:id/log    -> host-only: clear the session log
//   GET  /sessions/:id/snapshot -> host-only compact snapshot (JSON or binary)
//   GET  /sessions/:id/stats    -> host-only lightweight session telemetry
//
// The session code namespaces the Durable Object (idFromName), so every
// participant of a session lands on the same actor and gets fanned out to.

import { routeCollabRequest } from "./router";
import { CollabSession, type Env } from "./session";

export { CollabSession };

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return routeCollabRequest(request, {
      getSessionStub: (sessionId) =>
        env.COLLAB_SESSION.get(env.COLLAB_SESSION.idFromName(sessionId)),
      rateLimiter: env.COLLAB_RATE_LIMITER,
      allowedOrigins: env.ALLOWED_ORIGINS,
      identitySecret: env.COLLAB_IDENTITY_SECRET,
    });
  },
};
