// Detached registry signatures, mandatory
// bundle hashes and publisher signatures, over an in-memory Ed25519 key pair.
import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";

import { setDeploymentPolicy } from "../apps/geolibre-desktop/src/lib/deployment-env";
import type { DeploymentPolicy } from "../apps/geolibre-desktop/src/lib/deployment-policy";
import {
  fetchPluginRegistry,
  pinRegistryEntryBundle,
  registryEntryBlocker,
  registryEntryBlockerMessageKey,
  type PluginRegistryEntry,
} from "../apps/geolibre-desktop/src/lib/plugin-registry";
import {
  parseDetachedSignatures,
  publisherSignedMessage,
  registrySignatureUrl,
  verifyDetachedSignature,
} from "../apps/geolibre-desktop/src/lib/plugin-registry-signature";

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const HASH = `v2:${"cd".repeat(32)}`;

interface KeyPair {
  keyId: string;
  publicKey: string;
  privateKey: CryptoKey;
}

function toBase64(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("base64");
}

async function makeKey(keyId: string): Promise<KeyPair> {
  const pair = (await subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const raw = await subtle.exportKey("raw", pair.publicKey);
  return { keyId, publicKey: toBase64(raw), privateKey: pair.privateKey };
}

async function signWith(key: KeyPair, bytes: Uint8Array) {
  const sig = await subtle.sign({ name: "Ed25519" }, key.privateKey, bytes as BufferSource);
  return { alg: "ed25519" as const, keyId: key.keyId, sig: toBase64(sig) };
}

function policyWith(plugins: NonNullable<DeploymentPolicy["plugins"]>): DeploymentPolicy {
  return { version: 1, plugins } as DeploymentPolicy;
}

const REGISTRY_URL = "https://registry.example.com/plugins/plugin-registry.json?v=3";
const SIG_URL = "https://registry.example.com/plugins/plugin-registry.json.sig";

/** Serve the registry bytes and an optional signature document, recording requests. */
function serve(registryBytes: Uint8Array, signature: unknown | null, status = 200) {
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url === SIG_URL) {
      if (signature === null) return new Response("missing", { status: 404 });
      return new Response(JSON.stringify(signature), { status });
    }
    return new Response(registryBytes as BodyInit, {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return requests;
}

const originalFetch = globalThis.fetch;
let registryKey: KeyPair;
let otherKey: KeyPair;
let publisherKey: KeyPair;

before(async () => {
  [registryKey, otherKey, publisherKey] = await Promise.all([
    makeKey("registry-2026"),
    makeKey("rotated-2027"),
    makeKey("acme"),
  ]);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setDeploymentPolicy(null);
});

describe("registry signature helpers", () => {
  it("derives the detached signature URL and parses signature documents", () => {
    assert.equal(registrySignatureUrl(REGISTRY_URL), SIG_URL);
    assert.equal(registrySignatureUrl("not a url"), null);
    const sig = "A".repeat(86) + "==";
    assert.deepEqual(parseDetachedSignatures({ keyId: "k", sig }), [
      { alg: "ed25519", keyId: "k", sig },
    ]);
    assert.deepEqual(
      parseDetachedSignatures({
        signatures: [
          { alg: "ed25519", keyId: "k", sig },
          { alg: "rsa", keyId: "k2", sig },
          { keyId: "", sig },
          { keyId: "short", sig: "abc" },
          "junk",
        ],
      }).map((s) => s.keyId),
      ["k"],
    );
    assert.deepEqual(parseDetachedSignatures(undefined), []);
  });

  it("verifies Ed25519 signatures against trusted keys and reports why not", async () => {
    const bytes = encoder.encode('{"plugins":[]}');
    const good = await signWith(registryKey, bytes);
    const keys = [
      { keyId: registryKey.keyId, alg: "ed25519" as const, publicKey: registryKey.publicKey },
    ];
    assert.deepEqual(await verifyDetachedSignature(bytes, [good], keys), {
      status: "verified",
      keyId: "registry-2026",
    });
    const tampered = encoder.encode('{"plugins":[] }');
    assert.equal((await verifyDetachedSignature(tampered, [good], keys)).status, "invalid");
    const foreign = await signWith(otherKey, bytes);
    const unknown = await verifyDetachedSignature(bytes, [foreign], keys);
    assert.equal(unknown.status, "invalid");
    assert.match((unknown as { reason: string }).reason, /unknown key/);
    // Rotation: one unknown and one trusted signature still verify.
    assert.equal((await verifyDetachedSignature(bytes, [foreign, good], keys)).status, "verified");
    assert.equal((await verifyDetachedSignature(bytes, [], keys)).status, "invalid");
    // A signature by the right key id but the wrong private key fails.
    const forged = { ...foreign, keyId: registryKey.keyId };
    assert.equal((await verifyDetachedSignature(bytes, [forged], keys)).status, "invalid");
  });
});

describe("fetchPluginRegistry under a signing policy", () => {
  const entries = [
    {
      id: "pinned",
      name: "Pinned",
      version: "1.0.0",
      manifestUrl: "https://registry.example.com/plugins/pinned/plugin.json",
      bundleSha256: HASH,
    },
    {
      id: "unpinned",
      name: "Unpinned",
      version: "1.0.0",
      manifestUrl: "https://registry.example.com/plugins/unpinned/plugin.json",
    },
  ];
  const registryBytes = encoder.encode(JSON.stringify({ plugins: entries }));

  it("does not fetch or require a signature when no signing key is configured", async () => {
    const requests = serve(registryBytes, null);
    const registry = await fetchPluginRegistry(REGISTRY_URL);
    assert.deepEqual(registry.signature, { status: "not-required" });
    assert.deepEqual(requests, [REGISTRY_URL]);
    assert.equal(registry.entries.length, 2);
    // The hash requirement is opt-in and independent of signatures: without a
    // policy an unpinned entry installs trust-on-first-use, as before.
    assert.equal(registryEntryBlocker(registry.entries[0]), null);
    assert.equal(registryEntryBlocker(registry.entries[1]), null);
    assert.equal(registryEntryBlocker(registry.entries[1], policyWith({})), null);
    const pinned = policyWith({ requireBundleHash: true });
    assert.equal(registryEntryBlocker(registry.entries[0], pinned), null);
    assert.equal(registryEntryBlocker(registry.entries[1], pinned), "unpinned");
    assert.throws(
      () => pinRegistryEntryBundle(registry.entries[1], pinned),
      /no reviewed bundle hash/,
    );
    assert.equal(
      registryEntryBlocker(registry.entries[1], policyWith({ requireBundleHash: false })),
      null,
    );
  });

  it("accepts a registry whose detached signature verifies and records the key", async () => {
    setDeploymentPolicy(
      policyWith({
        registrySigningKeys: [
          { keyId: otherKey.keyId, alg: "ed25519", publicKey: otherKey.publicKey },
          { keyId: registryKey.keyId, alg: "ed25519", publicKey: registryKey.publicKey },
        ],
      }),
    );
    const requests = serve(registryBytes, {
      signatures: [await signWith(registryKey, registryBytes)],
    });
    const registry = await fetchPluginRegistry(REGISTRY_URL);
    assert.deepEqual(registry.signature, { status: "verified", keyId: "registry-2026" });
    assert.deepEqual(requests, [REGISTRY_URL, SIG_URL]);
    assert.equal(registry.entries.length, 2);
  });

  it("rejects a registry whose signature is missing, malformed, foreign or stale", async () => {
    setDeploymentPolicy(
      policyWith({
        registrySigningKeys: [
          { keyId: registryKey.keyId, alg: "ed25519", publicKey: registryKey.publicKey },
        ],
      }),
    );
    serve(registryBytes, null);
    await assert.rejects(fetchPluginRegistry(REGISTRY_URL), /requires a signed registry.*HTTP 404/);

    serve(registryBytes, "not json");
    globalThis.fetch = ((input: RequestInfo | URL) =>
      String(input) === SIG_URL
        ? Promise.resolve(new Response("{broken", { status: 200 }))
        : Promise.resolve(new Response(registryBytes as BodyInit))) as typeof fetch;
    await assert.rejects(fetchPluginRegistry(REGISTRY_URL), /not valid JSON/);

    serve(registryBytes, await signWith(otherKey, registryBytes));
    await assert.rejects(fetchPluginRegistry(REGISTRY_URL), /did not verify.*unknown key/);

    // Signed yesterday's document, served today's: the bytes differ.
    const stale = await signWith(registryKey, encoder.encode(JSON.stringify({ plugins: [] })));
    serve(registryBytes, stale);
    await assert.rejects(fetchPluginRegistry(REGISTRY_URL), /did not verify/);
  });

  it("verifies publisher signatures per entry and enforces them only when policy asks", async () => {
    const signed = await signWith(publisherKey, publisherSignedMessage("pinned", "1.0.0", HASH));
    const cosigned = await signWith(
      publisherKey,
      publisherSignedMessage("cosigned", "1.0.0", HASH),
    );
    const movedToOtherVersion = { ...signed };
    const doc = {
      plugins: [
        { ...entries[0], signature: signed },
        {
          ...entries[0],
          id: "moved",
          manifestUrl: "https://registry.example.com/plugins/moved/plugin.json",
          signature: movedToOtherVersion,
        },
        {
          ...entries[0],
          id: "stranger",
          manifestUrl: "https://registry.example.com/plugins/stranger/plugin.json",
          signature: { ...signed, keyId: "nobody" },
        },
        {
          // Co-signed: a key the deployment does not know first, then a trusted one.
          ...entries[0],
          id: "cosigned",
          manifestUrl: "https://registry.example.com/plugins/cosigned/plugin.json",
          signature: [{ ...cosigned, keyId: "nobody" }, cosigned],
        },
        entries[1],
      ],
    };
    const bytes = encoder.encode(JSON.stringify(doc));
    const publisherKeys = [
      { keyId: publisherKey.keyId, alg: "ed25519" as const, publicKey: publisherKey.publicKey },
    ];
    setDeploymentPolicy(policyWith({ publisherKeys }));
    serve(bytes, null);
    const registry = await fetchPluginRegistry(REGISTRY_URL);
    const byId = new Map(registry.entries.map((entry) => [entry.id, entry]));
    assert.equal(byId.get("pinned")?.publisherSignature, "verified");
    assert.equal(byId.get("moved")?.publisherSignature, "invalid");
    assert.equal(byId.get("stranger")?.publisherSignature, "unknown-key");
    assert.equal(byId.get("cosigned")?.publisherSignature, "verified");
    assert.equal(byId.get("unpinned")?.publisherSignature, "none");
    // Not required: nothing blocks an entry the hash gate is not asked about.
    assert.equal(registryEntryBlocker(byId.get("moved")!), null);
    // Required: everything but a verified entry is blocked.
    const strict = policyWith({
      publisherKeys,
      requireBundleHash: true,
      requirePublisherSignature: true,
    });
    assert.equal(registryEntryBlocker(byId.get("pinned")!, strict), null);
    assert.equal(registryEntryBlocker(byId.get("moved")!, strict), "unsigned");
    assert.equal(registryEntryBlocker(byId.get("stranger")!, strict), "unsigned");
    assert.equal(registryEntryBlocker(byId.get("unpinned")!, strict), "unpinned");
    assert.equal(registryEntryBlocker(byId.get("cosigned")!, strict), null);
    // The dialog and the ?plugin= link explain a blocker with the same strings.
    assert.equal(registryEntryBlockerMessageKey("unpinned"), "managePlugins.unpinnedEntry");
    assert.equal(registryEntryBlockerMessageKey("unsigned"), "managePlugins.unsignedEntry");
    const entry: PluginRegistryEntry = byId.get("pinned")!;
    assert.deepEqual(
      entry.signatures?.map((signature) => signature.keyId),
      ["acme"],
    );
    assert.deepEqual(
      byId.get("cosigned")?.signatures?.map((signature) => signature.keyId),
      ["nobody", "acme"],
    );
  });
});
