// Detached Ed25519 signatures for the plugin registry.
//
// The registry document is signed as served: `<registry URL>.sig` holds one or
// more signatures over the exact response bytes, so a tampered, truncated or
// swapped document fails whatever its JSON means. Individual entries can also
// carry a publisher signature over `id`, `version` and `bundleSha256`, verified
// against keys the deployment trusts. Verification runs on the Web Crypto API
// (`Ed25519`), which Node and current webviews provide; where it is missing the
// result says so and callers fail closed.

import type { SigningKeyPolicy } from "./deployment-policy";

/** A signature as the detached file or a registry entry carries it. */
export interface DetachedSignature {
  alg: "ed25519";
  keyId: string;
  /** 64-byte Ed25519 signature, base64 (standard or URL-safe). */
  sig: string;
}

/** Outcome of checking bytes against a set of signatures and trusted keys. */
export type SignatureVerification =
  | { status: "verified"; keyId: string }
  | { status: "invalid"; reason: string }
  | { status: "unsupported"; reason: string };

/** Domain separator for publisher signatures, so a bundle signature never doubles as anything else. */
export const PUBLISHER_SIGNATURE_PREFIX = "geolibre-plugin-bundle\n";

/**
 * Where a registry's detached signature lives: the registry path with `.sig`
 * appended, query and fragment dropped.
 *
 * @param registryUrl - Absolute registry URL.
 * @returns The signature URL, or null when the registry URL cannot be parsed.
 */
export function registrySignatureUrl(registryUrl: string): string | null {
  try {
    const url = new URL(registryUrl);
    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname}.sig`;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Normalize an untrusted signature document: a single signature object or
 * `{ "signatures": [...] }`. Malformed items are dropped; a document with no
 * usable signature yields an empty list.
 *
 * @param value - Parsed JSON of the `.sig` file or of an entry's `signature`.
 * @returns The well-formed signatures, at most 16.
 */
export function parseDetachedSignatures(value: unknown): DetachedSignature[] {
  const items: unknown[] = Array.isArray(value)
    ? value
    : value &&
        typeof value === "object" &&
        Array.isArray((value as { signatures?: unknown }).signatures)
      ? ((value as { signatures: unknown[] }).signatures ?? [])
      : [value];
  const out: DetachedSignature[] = [];
  for (const item of items) {
    if (out.length >= 16) break;
    const parsed = parseOne(item);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseOne(item: unknown): DetachedSignature | null {
  if (!item || typeof item !== "object") return null;
  const record = item as Record<string, unknown>;
  const alg = record.alg === undefined ? "ed25519" : record.alg;
  if (alg !== "ed25519") return null;
  const keyId = typeof record.keyId === "string" ? record.keyId.trim() : "";
  const sig = typeof record.sig === "string" ? record.sig.trim() : "";
  if (!keyId || keyId.length > 64 || !/^[A-Za-z0-9+/_-]{86}={0,2}$/.test(sig)) return null;
  return { alg: "ed25519", keyId, sig };
}

/**
 * Verify `bytes` against the signatures, using the trusted keys whose `keyId`
 * a signature names. One valid signature from a trusted key is enough; a
 * signature for an unknown key is ignored, so keys can be rotated by signing
 * with both for a while.
 *
 * @param bytes - The signed bytes, exactly as served.
 * @param signatures - Signatures from the detached file or the entry.
 * @param keys - Keys the deployment trusts.
 * @returns verified with the key that matched, invalid with the reason, or
 *   unsupported when the runtime cannot verify Ed25519.
 */
export async function verifyDetachedSignature(
  bytes: Uint8Array,
  signatures: readonly DetachedSignature[],
  keys: readonly SigningKeyPolicy[],
): Promise<SignatureVerification> {
  if (signatures.length === 0) return { status: "invalid", reason: "no signature" };
  const trusted = new Map(keys.map((key) => [key.keyId, key]));
  const candidates = signatures.filter((signature) => trusted.has(signature.keyId));
  if (candidates.length === 0) {
    return {
      status: "invalid",
      reason: `signed by unknown key(s) ${signatures.map((s) => s.keyId).join(", ")}`,
    };
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return { status: "unsupported", reason: "Web Crypto is unavailable" };
  let lastReason = "signature does not match";
  for (const signature of candidates) {
    const key = trusted.get(signature.keyId)!;
    let cryptoKey: CryptoKey;
    try {
      cryptoKey = await subtle.importKey(
        "raw",
        toArrayBuffer(fromBase64(key.publicKey)),
        { name: "Ed25519" },
        false,
        ["verify"],
      );
    } catch (error) {
      if (isNotSupported(error)) {
        return { status: "unsupported", reason: "this runtime cannot verify Ed25519 signatures" };
      }
      lastReason = `public key ${key.keyId} is malformed`;
      continue;
    }
    let ok = false;
    try {
      ok = await subtle.verify(
        { name: "Ed25519" },
        cryptoKey,
        toArrayBuffer(fromBase64(signature.sig)),
        toArrayBuffer(bytes),
      );
    } catch (error) {
      if (isNotSupported(error)) {
        return { status: "unsupported", reason: "this runtime cannot verify Ed25519 signatures" };
      }
      ok = false;
    }
    if (ok) return { status: "verified", keyId: key.keyId };
  }
  return { status: "invalid", reason: lastReason };
}

/**
 * The bytes a publisher signs for one registry entry: a fixed prefix, then
 * id, version and bundle hash on their own lines. Every field is pinned, so a
 * signature cannot be moved to another plugin, version or bundle.
 */
export function publisherSignedMessage(
  id: string,
  version: string,
  bundleSha256: string,
): Uint8Array {
  return new TextEncoder().encode(
    `${PUBLISHER_SIGNATURE_PREFIX}${id}\n${version}\n${bundleSha256}\n`,
  );
}

function isNotSupported(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "NotSupportedError" || /not supported|unrecognized/i.test(error.message))
  );
}

function fromBase64(text: string): Uint8Array {
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
