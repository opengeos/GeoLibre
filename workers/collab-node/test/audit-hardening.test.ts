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
});
