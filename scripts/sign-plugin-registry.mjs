#!/usr/bin/env node
// Sign and verify the plugin registry (detached Ed25519).
//
// Offline, dependency-free (node:crypto). The private key never leaves the
// machine that runs `keygen`; commit only the public key into deployment.json
// `plugins.registrySigningKeys` (or `plugins.publisherKeys`).
//
//   node scripts/sign-plugin-registry.mjs keygen --out keys/registry-2026
//       writes keys/registry-2026.key (PKCS#8 PEM, mode 0600) and
//       keys/registry-2026.pub (raw public key, base64) and prints the policy snippet
//   node scripts/sign-plugin-registry.mjs sign --key keys/registry-2026.key \
//        --key-id registry-2026 plugin-registry.json
//       writes plugin-registry.json.sig (add --append to keep earlier signatures, for key rotation)
//   node scripts/sign-plugin-registry.mjs verify --pub keys/registry-2026.pub \
//        --key-id registry-2026 plugin-registry.json
//   node scripts/sign-plugin-registry.mjs sign-entry --key keys/pub-acme.key \
//        --key-id acme-2026 --id acme-tools --version 1.4.0 --hash v2:<64 hex>
//       prints the `signature` object to paste into the registry entry
//
// The registry must be served byte-for-byte as signed: sign the final file,
// after any formatting, and re-sign on every change.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

const PUBLISHER_PREFIX = "geolibre-plugin-bundle\n";
// The same shapes deployment.json accepts (schema/deployment.schema.json).
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RAW_PUBLIC_KEY = /^[A-Za-z0-9+/_-]{43}=?$/;

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(
    "usage: sign-plugin-registry.mjs keygen --out <path-prefix>\n" +
      "       sign --key <private.key> --key-id <id> [--append] <registry.json>\n" +
      "       verify --pub <public.pub|base64> --key-id <id> <registry.json>\n" +
      "       sign-entry --key <private.key> --key-id <id> --id <plugin> --version <v> --hash <bundleSha256>",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (key === "append") {
        flags[key] = true;
      } else {
        const value = argv[i + 1];
        if (value === undefined) usage(`--${key} needs a value`);
        flags[key] = value;
        i += 1;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function rawPublicKeyBase64(publicKey) {
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

function publicKeyFromRaw(base64) {
  const raw = Buffer.from(base64.trim(), "base64");
  if (raw.length !== 32) throw new Error("public key must be 32 raw bytes");
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
    format: "jwk",
  });
}

function readPublicKey(value) {
  const text = (existsSync(value) ? readFileSync(value, "utf8") : value).trim();
  if (!RAW_PUBLIC_KEY.test(text))
    usage("--pub must be a .pub file or a raw 32-byte Ed25519 public key in base64");
  return publicKeyFromRaw(text);
}

function checkKeyId(keyId, what) {
  if (!KEY_ID.test(keyId))
    usage(`${what} must be 1-64 letters, digits, '.', '_' or '-' (got ${JSON.stringify(keyId)})`);
  return keyId;
}

function readPrivateKey(path) {
  return createPrivateKey(readFileSync(path, "utf8"));
}

function keygen(flags) {
  const out = flags.out;
  if (!out) usage("keygen needs --out");
  // The last path segment becomes the key id the signatures name.
  const last = out.split(/[\\/]/).pop();
  if (!last) usage("--out must end in the key id, not a path separator");
  const keyId = checkKeyId(last, "the last segment of --out");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(out) || ".", { recursive: true });
  const keyPath = `${out}.key`;
  const pubPath = `${out}.pub`;
  if (existsSync(keyPath) || existsSync(pubPath))
    usage(`${keyPath} or ${pubPath} already exists; refusing to overwrite`);
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  chmodSync(keyPath, 0o600);
  const raw = rawPublicKeyBase64(publicKey);
  writeFileSync(pubPath, `${raw}\n`);
  console.log(`private key: ${keyPath} (keep offline, never commit)`);
  console.log(`public key:  ${pubPath}`);
  console.log("deployment.json snippet:");
  console.log(
    JSON.stringify(
      { plugins: { registrySigningKeys: [{ keyId, alg: "ed25519", publicKey: raw }] } },
      null,
      2,
    ),
  );
}

function signBytes(privateKeyPath, keyId, bytes) {
  const privateKey = readPrivateKey(privateKeyPath);
  const signature = sign(null, bytes, privateKey);
  return { alg: "ed25519", keyId, sig: signature.toString("base64") };
}

function signRegistry(flags, positional) {
  const [file] = positional;
  if (!file || !flags.key || !flags["key-id"])
    usage("sign needs --key, --key-id and the registry file");
  const bytes = readFileSync(file);
  const entry = signBytes(flags.key, checkKeyId(flags["key-id"], "--key-id"), bytes);
  const sigPath = `${file}.sig`;
  let signatures = [];
  if (flags.append && existsSync(sigPath)) {
    const previous = JSON.parse(readFileSync(sigPath, "utf8"));
    signatures = (Array.isArray(previous.signatures) ? previous.signatures : [previous]).filter(
      (s) => s && s.keyId !== entry.keyId,
    );
  }
  signatures.push(entry);
  writeFileSync(sigPath, `${JSON.stringify({ signatures }, null, 2)}\n`);
  console.log(
    `wrote ${sigPath} (${signatures.length} signature${signatures.length === 1 ? "" : "s"})`,
  );
}

function verifyRegistry(flags, positional) {
  const [file] = positional;
  if (!file || !flags.pub || !flags["key-id"])
    usage("verify needs --pub, --key-id and the registry file");
  const bytes = readFileSync(file);
  const doc = JSON.parse(readFileSync(`${file}.sig`, "utf8"));
  const signatures = Array.isArray(doc.signatures) ? doc.signatures : [doc];
  const publicKey = readPublicKey(flags.pub);
  const match = signatures.find(
    (s) => s && typeof s === "object" && s.keyId === flags["key-id"],
  );
  if (!match) {
    console.error(`no signature for key id ${flags["key-id"]} in ${file}.sig`);
    process.exit(1);
  }
  if (match.alg !== undefined && match.alg !== "ed25519") {
    console.error(`FAIL: the signature for ${flags["key-id"]} is not ed25519`);
    process.exit(1);
  }
  const sig = typeof match.sig === "string" ? Buffer.from(match.sig, "base64") : Buffer.alloc(0);
  if (sig.length !== 64) {
    console.error(`FAIL: the signature for ${flags["key-id"]} is not 64 bytes of base64`);
    process.exit(1);
  }
  const ok = verify(null, bytes, publicKey, sig);
  console.log(
    ok ? `OK: ${file} verifies with ${flags["key-id"]}` : `FAIL: ${file} does not verify`,
  );
  process.exit(ok ? 0 : 1);
}

function signEntry(flags) {
  const { key, id, version, hash } = flags;
  const keyId = flags["key-id"];
  if (!key || !keyId || !id || !version || !hash)
    usage("sign-entry needs --key, --key-id, --id, --version and --hash");
  checkKeyId(keyId, "--key-id");
  if (!/^(?:v2:)?[0-9a-f]{64}$/.test(hash))
    usage("--hash must be a bundleSha256 (64 lowercase hex, optional v2: prefix)");
  const message = Buffer.from(`${PUBLISHER_PREFIX}${id}\n${version}\n${hash}\n`, "utf8");
  console.log(JSON.stringify({ signature: signBytes(key, keyId, message) }, null, 2));
}

const { flags, positional } = parseArgs(process.argv.slice(2));
const command = positional.shift();
switch (command) {
  case "keygen":
    keygen(flags);
    break;
  case "sign":
    signRegistry(flags, positional);
    break;
  case "verify":
    verifyRegistry(flags, positional);
    break;
  case "sign-entry":
    signEntry(flags);
    break;
  default:
    usage(command ? `unknown command ${command}` : undefined);
}
