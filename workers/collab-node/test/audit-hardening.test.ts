import assert from "node:assert/strict";
import { connect as connectTcp } from "node:net";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { createRelay } from "../src/server.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

async function start(options: Parameters<typeof createRelay>[0] = {}) {
  const relay = createRelay({ dbPath: ":memory:", ...options });
  await new Promise<void>((resolve) => relay.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(relay.close);
  const address = relay.server.address();
  assert(address && typeof address === "object");
  return { relay, port: address.port, http: `http://127.0.0.1:${address.port}` };
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp(port, "127.0.0.1", () => {
      socket.write(rawRequest);
    });
    socket.setTimeout(2000, () => {
      socket.destroy(new Error("raw HTTP request timed out"));
    });
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("end", () => resolve(data));
    socket.on("close", () => resolve(data));
    socket.on("error", reject);
  });
}

describe("collab-node relay hardening", () => {
  it("does not broadcast live session messages to unjoined WebSocket clients", async () => {
    const { http } = await start();
    const res = await fetch(`${http}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "co-edit" }),
    });
    assert.equal(res.status, 200);
    const { sessionId, hostToken } = (await res.json()) as {
      sessionId: string;
      hostToken: string;
    };

    const wsUrl = `${http.replace("http://", "ws://")}/sessions/${sessionId}/ws`;
    const eavesdropper = new WebSocket(wsUrl);
    const eavesdropperMessages: string[] = [];
    eavesdropper.on("message", (d) => eavesdropperMessages.push(d.toString()));
    await new Promise<void>((resolve, reject) => {
      eavesdropper.once("open", resolve);
      eavesdropper.once("error", reject);
    });

    const host = new WebSocket(wsUrl);
    const hostMessages: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      host.on("message", (d) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        hostMessages.push(msg);
        if (msg.type === "welcome") resolve();
      });
      host.once("open", () => {
        host.send(JSON.stringify({ type: "join", name: "Host", hostToken }));
      });
      host.once("error", reject);
    });

    host.send(JSON.stringify({ type: "chat", text: "private team note" }));
    await new Promise((r) => setTimeout(r, 100));

    assert.ok(
      hostMessages.some((m) => m.type === "chat"),
      "control: joined peers still receive chat broadcasts",
    );
    assert.deepEqual(
      eavesdropperMessages,
      [],
      "unjoined WebSocket must not receive participants or chat broadcasts",
    );

    host.close();
    eavesdropper.close();
  });

  it("returns 400 on malformed HTTP and upgrade request URLs without crashing", async () => {
    const { port, http } = await start();

    const httpResp = await sendRawHttp(
      port,
      "GET //[::1 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert.match(httpResp, /^HTTP\/1\.1 400 Bad Request/);

    const upgradeResp = await sendRawHttp(
      port,
      "GET //[::1 HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    assert.match(upgradeResp, /^HTTP\/1\.1 400 Bad Request/);

    // Server must still be alive and serving health requests.
    const health = await fetch(`${http}/health`);
    assert.equal(health.status, 200);
  });

  it("closes unjoined WebSocket connections after preJoinTimeoutMs", async () => {
    const { http } = await start({ preJoinTimeoutMs: 60 });
    const res = await fetch(`${http}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "co-edit" }),
    });
    const { sessionId } = (await res.json()) as { sessionId: string };
    const ws = new WebSocket(`${http.replace("http://", "ws://")}/sessions/${sessionId}/ws`);

    const closeCode = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Expected pre-join timeout close")), 2000);
      ws.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      ws.once("error", reject);
    });
    assert.equal(closeCode, 4008);
  });

  it("rejects oversized pre-join frames and enforces peer, invite, and pending-byte caps", async () => {
    const { http, relay } = await start({
      maxPreJoinFrameBytes: 256,
      maxPeersPerSession: 2,
      maxInvitesPerSession: 2,
      maxPendingFrameBytes: 512,
    });
    const res = await fetch(`${http}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "co-edit" }),
    });
    const { sessionId, hostToken } = (await res.json()) as {
      sessionId: string;
      hostToken: string;
    };
    const wsUrl = `${http.replace("http://", "ws://")}/sessions/${sessionId}/ws`;

    const connect = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });

    const host = await connect();

    // Oversized frame prior to join gets rejected with too-large.
    const tooLargeP = new Promise<Record<string, unknown>>((resolve) => {
      host.once("message", (d) => resolve(JSON.parse(d.toString()) as Record<string, unknown>));
    });
    host.send(JSON.stringify({ type: "join", displayName: "x".repeat(400), color: "#000000" }));
    const tooLarge = await tooLargeP;
    assert.equal(tooLarge.type, "error");
    assert.equal(tooLarge.code, "too-large");

    // Valid join succeeds.
    const welcomeP = new Promise<Record<string, unknown>>((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        if (msg.type === "welcome") {
          host.off("message", onMsg);
          resolve(msg);
        }
      };
      host.on("message", onMsg);
    });
    host.send(JSON.stringify({ type: "join", displayName: "Host", color: "#000000", hostToken }));
    await welcomeP;

    // Mint up to maxInvitesPerSession (2); 3rd is rejected.
    const inviteResponses: Record<string, unknown>[] = [];
    const threeDone = new Promise<void>((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        if (msg.type === "invite-created" || msg.type === "error") {
          inviteResponses.push(msg);
          if (inviteResponses.length === 3) {
            host.off("message", onMsg);
            resolve();
          }
        }
      };
      host.on("message", onMsg);
    });
    host.send(JSON.stringify({ type: "mint-invite", role: "co-edit" }));
    host.send(JSON.stringify({ type: "mint-invite", role: "co-edit" }));
    host.send(JSON.stringify({ type: "mint-invite", role: "co-edit" }));
    await threeDone;
    assert.equal(inviteResponses[0].type, "invite-created");
    assert.equal(inviteResponses[1].type, "invite-created");
    assert.equal(inviteResponses[2].type, "error");
    assert.equal(inviteResponses[2].code, "forbidden");

    // Revoking an active invite frees capacity to mint a replacement invite.
    const firstToken = (inviteResponses[0].invite as { token: string }).token;
    const revokedAndMinted = new Promise<Record<string, unknown>>((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        if (msg.type === "invite-revoked") {
          host.send(JSON.stringify({ type: "mint-invite", role: "co-edit" }));
          return;
        }
        if (msg.type === "invite-created" || msg.type === "error") {
          host.off("message", onMsg);
          resolve(msg);
        }
      };
      host.on("message", onMsg);
    });
    host.send(JSON.stringify({ type: "revoke-invite", token: firstToken }));
    const replacement = await revokedAndMinted;
    assert.equal(replacement.type, "invite-created");
    // Revoked row was pruned when the replacement invite was minted.
    assert.equal(relay.store.getInvites(sessionId).length, 2);

    // Second peer fills maxPeersPerSession (2); third upgrade gets rejected with HTTP 503.
    const guest = await connect();
    const thirdRejected = await new Promise<number>((resolve, reject) => {
      const third = new WebSocket(wsUrl);
      third.once("unexpected-response", (_req, resp) => {
        resolve(resp.statusCode ?? 0);
      });
      third.once("open", () => {
        third.close();
        reject(new Error("Expected 3rd connection to be rejected"));
      });
      third.once("error", () => {});
    });
    assert.equal(thirdRejected, 503);

    // Overflowing maxPendingFrameBytes (512) closes the peer with code 1008.
    const overflowClosed = new Promise<number>((resolve) => {
      host.once("close", (code) => resolve(code));
    });
    for (let i = 0; i < 6; i++) {
      host.send(JSON.stringify({ type: "chat", text: "a".repeat(200) }));
    }
    assert.equal(await overflowClosed, 1008);

    guest.close();
  });

  it("enforces pre-join frame cap at receive time even when pipelined behind join", async () => {
    const { http } = await start({
      maxPreJoinFrameBytes: 256,
      maxPeersPerSession: 2,
    });
    const res = await fetch(`${http}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "co-edit" }),
    });
    const { sessionId, hostToken } = (await res.json()) as {
      sessionId: string;
      hostToken: string;
    };
    const wsUrl = `${http.replace("http://", "ws://")}/sessions/${sessionId}/ws`;

    const connect = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        ws.once("open", () => resolve(ws));
        ws.once("error", reject);
      });

    const host = await connect();
    const guest = await connect();

    // Send join immediately followed by an oversized snapshot before join resolves.
    const received: Record<string, unknown>[] = [];
    const bothArrived = new Promise<void>((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        received.push(msg);
        if (
          received.some((m) => m.type === "error" && m.code === "too-large") &&
          received.some((m) => m.type === "welcome")
        ) {
          host.off("message", onMsg);
          resolve();
        }
      };
      host.on("message", onMsg);
    });
    host.send(JSON.stringify({ type: "join", displayName: "Host", color: "#000000", hostToken }));
    host.send(
      JSON.stringify({
        type: "snapshot",
        rev: 0,
        project: { version: 1, pad: "x".repeat(400) },
      }),
    );
    await bothArrived;

    assert.ok(
      received.some((m) => m.type === "error" && m.code === "too-large"),
      "oversized frame sent before join resolves must be rejected with too-large",
    );
    assert.ok(
      received.some((m) => m.type === "welcome"),
      "valid join frame must still succeed",
    );

    // Second connected peer joining within maxPeersPerSession (2) succeeds under the unified slot cap.
    const guestWelcome = new Promise<Record<string, unknown>>((resolve) => {
      const onMsg = (d: WebSocket.RawData) => {
        const msg = JSON.parse(d.toString()) as Record<string, unknown>;
        if (msg.type === "welcome") {
          guest.off("message", onMsg);
          resolve(msg);
        }
      };
      guest.on("message", onMsg);
    });
    guest.send(JSON.stringify({ type: "join", displayName: "Guest", color: "#111111" }));
    assert.equal((await guestWelcome).type, "welcome");

    host.close();
    guest.close();
  });

  it("returns 204 with an empty body and no content-type for OPTIONS preflight requests", async () => {
    const { port } = await start();
    const rawResp = await sendRawHttp(
      port,
      "OPTIONS /sessions HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert.match(rawResp, /^HTTP\/1\.1 204 No Content\r\n/);
    const [headers = "", body = ""] = rawResp.split("\r\n\r\n");
    assert.equal(body, "", "204 No Content response must have an empty body");
    assert.doesNotMatch(
      headers,
      /^content-type:/im,
      "204 OPTIONS preflight must not emit a content-type header",
    );
    assert.match(headers, /^access-control-allow-origin:\s*\*/im);
  });

  it("prevents snapshot messages from overwriting or wiping comments except host initial seed", async () => {
    const { http } = await start();
    const res = await fetch(`${http}/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "co-edit" }),
    });
    const { sessionId, hostToken } = (await res.json()) as {
      sessionId: string;
      hostToken: string;
    };
    const wsUrl = `${http.replace("http://", "ws://")}/sessions/${sessionId}/ws`;

    const joinPeer = async (name: string, token?: string) => {
      const ws = new WebSocket(wsUrl);
      const msgs: Record<string, unknown>[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on("message", (d) => {
          const msg = JSON.parse(d.toString()) as Record<string, unknown>;
          msgs.push(msg);
          if (msg.type === "welcome") resolve();
        });
        ws.once("open", () => {
          ws.send(
            JSON.stringify({
              type: "join",
              displayName: name,
              color: "#123456",
              ...(token ? { hostToken: token } : {}),
            }),
          );
        });
        ws.once("error", reject);
      });
      return { ws, msgs };
    };

    const guest = await joinPeer("Guest");
    const host = await joinPeer("Host", hostToken);

    // Guest attempting to seed an empty session with forged comments must have comments stripped.
    guest.ws.send(
      JSON.stringify({
        type: "snapshot",
        rev: 0,
        project: { version: 1, layers: [], comments: [{ id: "forged-seed", body: "nope" }] },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    // Add a real comment via comment-mutation.
    host.ws.send(
      JSON.stringify({
        type: "comment-mutation",
        action: {
          type: "add",
          comment: {
            id: "real-1",
            body: "Verified comment",
            author: { name: "Host", color: "#123456" },
            anchor: { type: "point", lngLat: [0, 0] },
            createdAt: "2026-01-01T00:00:00.000Z",
            resolved: false,
            replies: [],
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    // Guest snapshot trying to wipe comments with [] or overwrite them must preserve stored comments.
    guest.ws.send(
      JSON.stringify({
        type: "snapshot",
        rev: 1,
        project: { version: 1, layers: [], projectName: "Edited", comments: [] },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const snapResp = await fetch(`${http}/sessions/${sessionId}/snapshot`, {
      headers: { authorization: `Bearer ${hostToken}` },
    });
    assert.equal(snapResp.status, 200);
    const snapJson = (await snapResp.json()) as {
      project: { projectName?: string; comments?: { id: string }[] };
    };
    assert.equal(snapJson.project.projectName, "Edited");
    assert.deepEqual(
      snapJson.project.comments?.map((c) => c.id),
      ["real-1"],
      "snapshot from peer must not wipe or forge relay-owned comments",
    );

    host.ws.close();
    guest.ws.close();
  });
});
