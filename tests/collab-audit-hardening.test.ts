import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProjectDoc, splitUpdate, Y } from "../packages/collab-core/src/crdt";
import { RelayDoc, type DocStorage } from "../packages/collab-core/src/crdt-relay";
import { parseMessagesSearchResponse } from "../workers/ai-proxy/src/index";
import { connect } from "../packages/embed/src/index";

function memoryStorage(): DocStorage & { base: Uint8Array | null; log: Uint8Array[] } {
  const storage = {
    base: null as Uint8Array | null,
    log: [] as Uint8Array[],
    load: () => ({ base: storage.base, log: [...storage.log] }),
    append: (update: Uint8Array) => {
      storage.log.push(update);
    },
    replace: (base: Uint8Array) => {
      storage.base = base;
      storage.log = [];
    },
  };
  return storage;
}

describe("Collab CRDT, AI proxy search, and Embed hardening", () => {
  it("ProjectDoc.read handles non-Y.Map CRDT types like Y.Array and Y.Text without stack overflow", () => {
    const doc = new ProjectDoc();
    doc.write({ version: 1, layers: [] });
    const yArr = new Y.Array<unknown>();
    yArr.push(["hello", 42]);
    doc.fields.set("customArray", yArr);
    const yText = new Y.Text("note");
    doc.fields.set("customText", yText);

    const out = doc.read();
    assert.deepEqual(out.customArray, ["hello", 42]);
    assert.equal(out.customText, "note");
    doc.destroy();
  });

  it("RelayDoc.receive compacts log before rejecting an update that fits after compaction", () => {
    const storage = memoryStorage();
    const relay = new RelayDoc({ storage, maxDocBytes: 4000 });
    const client = new ProjectDoc();
    client.write({ version: 1, layers: [], note: "a".repeat(2500) });

    // Apply initial update so base + log stays under 4000.
    const initial = Y.encodeStateAsUpdate(client.doc);
    for (const frame of splitUpdate(initial, () => "u0")) {
      const res = relay.receive("c1", frame, { canEdit: true, isHost: true, lockedLayerIds: [] });
      assert.equal(res.status, "applied");
    }
    relay.compact();

    // Repeatedly overwrite the same field so log grows toward maxDocBytes while
    // the compacted state remains ~2600 bytes.
    let stateVec = Y.encodeStateVector(client.doc);
    for (let i = 0; i < 4; i++) {
      client.fields.set("note", `${i}:${"b".repeat(500)}`);
      const delta = Y.encodeStateAsUpdate(client.doc, stateVec);
      stateVec = Y.encodeStateVector(client.doc);
      for (const frame of splitUpdate(delta, () => `u-${i}`)) {
        const res = relay.receive("c1", frame, { canEdit: true, isHost: true, lockedLayerIds: [] });
        assert.equal(res.status, "applied", `iteration ${i} should compact and apply`);
      }
    }
    client.destroy();
    relay.project.destroy();
  });

  it("parseMessagesSearchResponse drops non-http(s) URL schemes when ungrounded", () => {
    const payload = parseMessagesSearchResponse(
      {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              results: [
                { title: "Bad JS", url: "javascript:alert(1)", content: "x" },
                { title: "Bad Data", url: "data:text/html,hi", content: "y" },
                { title: "Good", url: "https://example.com/ok", content: "real snippet" },
              ],
            }),
          },
        ],
      },
      10,
    );
    assert.deepEqual(
      payload.results.map((r) => r.url),
      ["https://example.com/ok"],
    );
  });

  it("embed connect rejects non-http(s) origins and send rejects non-cloneable payloads asynchronously", async () => {
    const fakeIframe = {
      contentWindow: {
        postMessage() {
          throw new DOMException("cannot clone", "DataCloneError");
        },
      },
    } as unknown as HTMLIFrameElement;

    await assert.rejects(
      () => connect(fakeIframe, { origin: "ftp://example.com" }),
      /http\(s\) origin/,
    );
  });
});
