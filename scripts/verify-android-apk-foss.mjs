// Verify built Android APKs satisfy F-Droid's FOSS packaging invariants:
// 1. No encrypted Google Play DependencyInfoBlock (APK Signing Block ID 0x504b4453).
// 2. No proprietary Google Play Services, Firebase, or Play Core DEX classes.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";

export const DEPENDENCY_INFO_BLOCK_ID = 0x504b4453;

const APK_SIG_BLOCK_MAGIC = Buffer.from("APK Sig Block 42", "ascii");
const EOCD_SIGNATURE = 0x06054b50;
const CD_FILE_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

export const FORBIDDEN_DEX_PREFIXES = [
  "Lcom/google/android/gms/",
  "Lcom/google/firebase/",
  "Lcom/google/android/play/core/",
];

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65535 - 22);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.length) {
        return offset;
      }
    }
  }
  throw new Error("APK is not a valid ZIP archive (End of Central Directory not found).");
}

/**
 * Parse APK Signing Block IDs if a v2/v3 signing block sits immediately before
 * the ZIP Central Directory. Returns an empty array for unsigned or v1-only APKs.
 */
export function readApkSigningBlockIds(buf) {
  const eocdOffset = findEocdOffset(buf);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset < 32 || cdOffset > eocdOffset) {
    return [];
  }
  const magicStart = cdOffset - 16;
  if (!buf.subarray(magicStart, cdOffset).equals(APK_SIG_BLOCK_MAGIC)) {
    return [];
  }
  const sizeOfBlock = Number(buf.readBigUInt64LE(magicStart - 8));
  const blockStart = cdOffset - sizeOfBlock - 8;
  if (blockStart < 0 || !Number.isSafeInteger(sizeOfBlock)) {
    throw new Error("Malformed APK Signing Block size.");
  }
  const leadingSize = Number(buf.readBigUInt64LE(blockStart));
  if (leadingSize !== sizeOfBlock) {
    throw new Error("APK Signing Block leading and trailing sizes do not match.");
  }

  const ids = [];
  let cursor = blockStart + 8;
  const pairsEnd = magicStart - 8;
  while (cursor < pairsEnd) {
    if (cursor + 12 > pairsEnd) {
      throw new Error("Truncated APK Signing Block entry.");
    }
    const pairLen = Number(buf.readBigUInt64LE(cursor));
    if (pairLen < 4 || cursor + 8 + pairLen > pairsEnd) {
      throw new Error("Malformed APK Signing Block pair length.");
    }
    const id = buf.readUInt32LE(cursor + 8);
    ids.push(id);
    cursor += 8 + pairLen;
  }
  return ids;
}

/** Extract all `classes*.dex` buffers from a ZIP/APK archive. */
export function extractDexEntries(buf) {
  const eocdOffset = findEocdOffset(buf);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOffset) {
    throw new Error("Malformed ZIP Central Directory bounds.");
  }

  const dexFiles = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== CD_FILE_HEADER_SIGNATURE) {
      throw new Error("Malformed ZIP Central Directory entry.");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!/^classes\d*\.dex$/.test(name)) {
      continue;
    }

    if (
      localHeaderOffset + 30 > buf.length ||
      buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIGNATURE
    ) {
      throw new Error(`Malformed local ZIP header for ${name}.`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawData = buf.subarray(dataStart, dataStart + compressedSize);

    let data;
    if (method === 0) {
      data = rawData;
    } else if (method === 8) {
      data = inflateRawSync(rawData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}.`);
    }
    dexFiles.push({ name, data });
  }

  return dexFiles;
}

/**
 * Inspect an APK buffer and return any F-Droid compliance violations.
 */
export function inspectApkFossCompliance(buf) {
  const violations = [];
  const blockIds = readApkSigningBlockIds(buf);
  if (blockIds.includes(DEPENDENCY_INFO_BLOCK_ID)) {
    violations.push(
      "APK contains Google Play DependencyInfoBlock (0x504b4453); set dependenciesInfo { includeInApk = false }.",
    );
  }

  const dexFiles = extractDexEntries(buf);
  if (dexFiles.length === 0) {
    violations.push("APK contains no classes*.dex entries; cannot verify DEX dependencies.");
  }
  for (const { name, data } of dexFiles) {
    for (const prefix of FORBIDDEN_DEX_PREFIXES) {
      if (data.includes(Buffer.from(prefix, "utf8"))) {
        violations.push(`${name} references proprietary package prefix ${prefix}`);
      }
    }
  }

  return {
    dexCount: dexFiles.length,
    signingBlockIds: blockIds,
    violations,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apkPaths = process.argv.slice(2);
  if (apkPaths.length === 0) {
    console.error("Usage: node scripts/verify-android-apk-foss.mjs <apk> [<apk> ...]");
    process.exit(1);
  }

  let failed = 0;
  for (const apkPath of apkPaths) {
    const result = inspectApkFossCompliance(readFileSync(apkPath));
    if (result.violations.length > 0) {
      failed += 1;
      for (const violation of result.violations) {
        console.error(`::error::${apkPath}: ${violation}`);
      }
    } else {
      console.log(
        `${apkPath}: clean (${result.dexCount} DEX file(s), no DependencyInfoBlock, no GMS/Firebase classes).`,
      );
    }
  }

  if (failed > 0) {
    process.exit(1);
  }
}
