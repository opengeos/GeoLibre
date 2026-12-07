import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";

import { configureAndroidBuildGradle } from "../scripts/pin-android-sdk.mjs";
import {
  DEPENDENCY_INFO_BLOCK_ID,
  inspectApkFossCompliance,
  readApkSigningBlockIds,
} from "../scripts/verify-android-apk-foss.mjs";

const SAMPLE_GRADLE = `android {
    compileSdk = 35
    namespace = "org.geolibre.app"
    defaultConfig {
        applicationId = "org.geolibre.app"
        minSdk = 24
        targetSdk = 35
    }
}
`;

interface SyntheticZipEntry {
  name: string;
  data: Buffer;
  compress?: boolean;
}

interface SigningBlockEntry {
  id: number;
  value: Buffer;
}

/** Build a minimal valid ZIP/APK buffer with optional APK Signing Block pairs. */
function buildSyntheticApk(
  entries: SyntheticZipEntry[],
  signingPairs: SigningBlockEntry[] = [],
): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localChunks.push(localHeader, nameBuf, payload);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(method, 10);
    cdHeader.writeUInt32LE(payload.length, 20);
    cdHeader.writeUInt32LE(entry.data.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    cdChunks.push(cdHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + payload.length;
  }

  let signingBlock = Buffer.alloc(0);
  if (signingPairs.length > 0) {
    const pairBuffers = signingPairs.map((pair) => {
      const pairLen = BigInt(4 + pair.value.length);
      const header = Buffer.alloc(12);
      header.writeBigUInt64LE(pairLen, 0);
      header.writeUInt32LE(pair.id, 8);
      return Buffer.concat([header, pair.value]);
    });
    const pairsData = Buffer.concat(pairBuffers);
    const sizeOfBlock = BigInt(pairsData.length + 8 + 16);
    const leadingSize = Buffer.alloc(8);
    leadingSize.writeBigUInt64LE(sizeOfBlock, 0);
    const trailingSize = Buffer.alloc(8);
    trailingSize.writeBigUInt64LE(sizeOfBlock, 0);
    const magic = Buffer.from("APK Sig Block 42", "ascii");
    signingBlock = Buffer.concat([leadingSize, pairsData, trailingSize, magic]);
  }

  const cdOffset = offset + signingBlock.length;
  const cdBuffer = Buffer.concat(cdChunks);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([...localChunks, signingBlock, cdBuffer, eocd]);
}

describe("configureAndroidBuildGradle", () => {
  it("pins compileSdk and targetSdk and disables dependenciesInfo", () => {
    const result = configureAndroidBuildGradle(SAMPLE_GRADLE, 36);
    assert.match(result, /compileSdk = 36/);
    assert.match(result, /targetSdk = 36/);
    assert.match(result, /dependenciesInfo \{/);
    assert.match(result, /includeInApk = false/);
    assert.match(result, /includeInBundle = false/);
  });

  it("is idempotent and overwrites an existing enabled dependenciesInfo block", () => {
    const first = configureAndroidBuildGradle(SAMPLE_GRADLE, 36);
    const second = configureAndroidBuildGradle(first, 36);
    assert.equal(second, first);

    const enabled = SAMPLE_GRADLE.replace(
      "android {\n",
      "android {\n    dependenciesInfo {\n        includeInApk = true\n        includeInBundle = true\n    }\n",
    );
    const fixed = configureAndroidBuildGradle(enabled, 36);
    assert.match(fixed, /includeInApk = false/);
    assert.match(fixed, /includeInBundle = false/);
    assert.doesNotMatch(fixed, /includeInApk = true/);
  });

  it("rejects invalid API levels or missing SDK declarations", () => {
    assert.throws(() => configureAndroidBuildGradle(SAMPLE_GRADLE, 21), /API level/);
    assert.throws(
      () => configureAndroidBuildGradle("android { compileSdk = 35 }", 36),
      /compileSdk and one targetSdk/,
    );
  });
});

describe("verify-android-apk-foss", () => {
  it("passes a clean signed APK with deflated DEX and APK Signature Scheme v2", () => {
    const apk = buildSyntheticApk(
      [
        { name: "AndroidManifest.xml", data: Buffer.from("manifest"), compress: true },
        {
          name: "classes.dex",
          data: Buffer.from(
            "dex\n035\0Lorg/geolibre/app/MainActivity;\0Landroidx/core/location/LocationManagerCompat;",
          ),
          compress: true,
        },
      ],
      [{ id: 0x7109871a, value: Buffer.from("v2-signature") }],
    );

    assert.deepEqual(readApkSigningBlockIds(apk), [0x7109871a]);
    const report = inspectApkFossCompliance(apk);
    assert.equal(report.dexCount, 1);
    assert.deepEqual(report.violations, []);
  });

  it("flags an APK carrying Google Play DependencyInfoBlock (0x504b4453)", () => {
    const apk = buildSyntheticApk(
      [{ name: "classes.dex", data: Buffer.from("Lorg/geolibre/app/MainActivity;") }],
      [
        { id: 0x7109871a, value: Buffer.from("v2-signature") },
        { id: DEPENDENCY_INFO_BLOCK_ID, value: Buffer.from("encrypted-deps") },
      ],
    );

    const report = inspectApkFossCompliance(apk);
    assert.equal(report.violations.length, 1);
    assert.match(report.violations[0], /DependencyInfoBlock/);
  });

  it("flags proprietary Google Play Services or Firebase classes in secondary DEX files", () => {
    const apk = buildSyntheticApk([
      { name: "classes.dex", data: Buffer.from("Lorg/geolibre/app/MainActivity;") },
      {
        name: "classes2.dex",
        data: Buffer.from("Lcom/google/android/gms/location/FusedLocationProviderClient;"),
        compress: true,
      },
    ]);

    const report = inspectApkFossCompliance(apk);
    assert.equal(report.violations.length, 1);
    assert.match(report.violations[0], /classes2\.dex.*Lcom\/google\/android\/gms\//);
  });

  it("refuses to pass vacuously when no classes*.dex is present", () => {
    const apk = buildSyntheticApk([{ name: "AndroidManifest.xml", data: Buffer.from("manifest") }]);
    const report = inspectApkFossCompliance(apk);
    assert.equal(report.dexCount, 0);
    assert.equal(report.violations.length, 1);
    assert.match(report.violations[0], /no classes\*\.dex/);
  });
});

describe("F-Droid repository metadata invariants", () => {
  it("keeps the vendored geolocation plugin free of Google Play Services", () => {
    const gradle = readFileSync(
      new URL(
        "../apps/geolibre-desktop/src-tauri/vendor/tauri-plugin-geolocation/android/build.gradle.kts",
        import.meta.url,
      ),
      "utf8",
    );
    assert.doesNotMatch(gradle, /com\.google\.android\.gms|play-services/);
  });

  it("ships valid Fastlane metadata within F-Droid length limits", () => {
    const base = new URL("../fastlane/metadata/android/en-US/", import.meta.url);
    const recipe = readFileSync(
      new URL("../packaging/fdroid/org.geolibre.app.yml", import.meta.url),
      "utf8",
    );
    const currentVersionCode = recipe.match(/^CurrentVersionCode:\s*(\d+)\s*$/m)?.[1];
    assert.ok(currentVersionCode, "CurrentVersionCode missing from F-Droid recipe");

    const title = readFileSync(new URL("title.txt", base), "utf8").trim();
    const shortDesc = readFileSync(new URL("short_description.txt", base), "utf8").trim();
    const fullDesc = readFileSync(new URL("full_description.txt", base), "utf8").trim();
    const changelog = readFileSync(
      new URL(`changelogs/${currentVersionCode}.txt`, base),
      "utf8",
    ).trim();

    assert.equal(title, "GeoLibre");
    assert.ok(
      shortDesc.length > 0 && shortDesc.length <= 80,
      `short_description length ${shortDesc.length}`,
    );
    assert.ok(
      fullDesc.length > 0 && fullDesc.length <= 4000,
      `full_description length ${fullDesc.length}`,
    );
    assert.ok(
      changelog.length > 0 && changelog.length <= 500,
      `changelog length ${changelog.length}`,
    );
    assert.equal(existsSync(new URL("images/icon.png", base)), true);
  });

  it("ships the reference F-Droid build recipe", () => {
    const recipe = readFileSync(
      new URL("../packaging/fdroid/org.geolibre.app.yml", import.meta.url),
      "utf8",
    );
    assert.match(recipe, /^License: MIT$/m);
    assert.match(recipe, /^Repo: https:\/\/github\.com\/opengeos\/GeoLibre\.git$/m);
    assert.match(recipe, /pin-android-sdk\.mjs/);
    // Recipe must not target pre-GMS-removal v3.12.0 or pipe curl into sh/bash.
    assert.doesNotMatch(recipe, /^\s*commit:\s*v3\.12\.0\s*$/m);
    assert.doesNotMatch(recipe, /curl\b.*\|\s*(?:ba)?sh/);
    // npm ci, tauri android init, and wasm-pack must run in build: (after fdroid scanner), not prebuild:.
    const prebuildSection = recipe.match(/prebuild:\n([\s\S]*?)\n\s*build:/)?.[1] ?? "";
    const buildSection = recipe.match(/\n\s*build:\n([\s\S]*?)\n\s*ndk:/)?.[1] ?? "";
    assert.doesNotMatch(prebuildSection, /npm ci|tauri android init|wasm-pack build/);
    assert.match(buildSection, /npm ci/);
    assert.match(buildSection, /wasm-pack build/);
    // Android RUSTFLAGS must not leak into wasm-pack build (wasm-ld rejects -z max-page-size).
    assert.ok(
      buildSection.indexOf("wasm-pack build") < buildSection.indexOf("export RUSTFLAGS="),
      "export RUSTFLAGS must appear after wasm-pack build",
    );
    // Directory-local commands in prebuild/build must use pushd/popd (fdroid lint rejects `(cd ...)` subshells).
    assert.doesNotMatch(recipe, /^\s*-\s+cd\s+/m);
    assert.doesNotMatch(recipe, /\(cd\s+/);
    // Toolchains come from Debian packages rather than srclibs (fdroiddata has no nvm srclib, and JDK 21 is preinstalled).
    assert.doesNotMatch(recipe, /^\s*srclibs:/m);
    assert.doesNotMatch(recipe, /openjdk-21-jdk-headless/);
  });

  it("commits the Android versionCode that F-Droid checkupdates reads from each tag", () => {
    // Tauri derives the versionCode at build time, which F-Droid's update bot
    // cannot see, so it is committed in tauri.android.conf.json. It must match
    // Tauri's own formula, or a release bump that forgot it ships a stale code.
    const recipe = readFileSync("packaging/fdroid/org.geolibre.app.yml", "utf8");
    const updateCheckData = recipe.match(/^UpdateCheckData:[ \t]*\n?[ \t]*(.+)$/m)?.[1]?.trim();
    assert.ok(updateCheckData, "recipe has UpdateCheckData");
    const fields = updateCheckData.split("|");
    assert.equal(fields.length, 4, "UpdateCheckData has file|regex|file|regex");
    const [codeFile, codeRegex, nameFile, nameRegex] = fields;
    // checkupdates uses Python `re`; these patterns are JS-compatible too.
    const code = readFileSync(codeFile, "utf8").match(new RegExp(codeRegex))?.[1];
    const name = readFileSync(nameFile, "utf8").match(new RegExp(nameRegex))?.[1];
    assert.ok(code && name, "UpdateCheckData regexes match the Tauri configs");

    const tauriConf = JSON.parse(
      readFileSync("apps/geolibre-desktop/src-tauri/tauri.conf.json", "utf8"),
    );
    const androidConf = JSON.parse(
      readFileSync("apps/geolibre-desktop/src-tauri/tauri.android.conf.json", "utf8"),
    );
    assert.equal(name, tauriConf.version);
    const [major, minor, patch] = String(tauriConf.version).split(".").map(Number);
    const expected = major * 1_000_000 + minor * 1_000 + patch;
    assert.equal(androidConf.bundle.android.versionCode, expected);
    assert.equal(Number(code), expected);
    assert.match(recipe, /^AutoUpdateMode: Version$/m);
  });
});

describe("Self-hosted F-Droid repository", () => {
  it("reads the index signing secrets from the environment only", () => {
    const config = readFileSync("packaging/fdroid-repo/config.yml", "utf8");
    // fdroidserver resolves `{env: NAME}`; a literal value here would publish
    // the keystore password in the repository.
    assert.match(config, /^keystorepass: \{ ?env: FDROID_REPO_KEYSTORE_PASSWORD ?\}$/m);
    assert.match(config, /^keypass: \{ ?env: FDROID_REPO_KEYSTORE_PASSWORD ?\}$/m);
    assert.match(config, /^keystore: keystore\.p12$/m);
  });

  it("keeps the app metadata in step with the fdroiddata recipe", () => {
    const fields = (text: string) => {
      const out = new Map<string, string>();
      // Top-level scalar keys and the Categories list.
      for (const match of text.matchAll(/^([A-Z][A-Za-z]+): (.+)$/gm)) {
        out.set(match[1], match[2].trim());
      }
      const categories = text.match(/^Categories:\n((?: {2}- .+\n)+)/m)?.[1] ?? "";
      out.set("Categories", categories.trim());
      return out;
    };
    const repo = fields(
      readFileSync("packaging/fdroid-repo/metadata/org.geolibre.app.yml", "utf8"),
    );
    const recipe = fields(readFileSync("packaging/fdroid/org.geolibre.app.yml", "utf8"));
    for (const [key, value] of repo) {
      assert.equal(value, recipe.get(key), `${key} differs from the fdroiddata recipe`);
    }
    for (const key of ["Categories", "License", "AuthorName", "AuthorWebSite", "AutoName"]) {
      assert.ok(repo.has(key), `self-hosted metadata sets ${key}`);
    }
  });

  it("serves the repository at the address the install docs give", () => {
    const config = readFileSync("packaging/fdroid-repo/config.yml", "utf8");
    const url = config.match(/^repo_url: (\S+)$/m)?.[1];
    assert.equal(url, "https://geolibre.app/fdroid/repo");
    const downloads = readFileSync("docs/downloads.md", "utf8");
    assert.ok(downloads.includes(`${url}?fingerprint=`), "docs link the repository");
    // The website workflow writes the repository to the matching site path.
    const pages = readFileSync(".github/workflows/pages.yml", "utf8");
    // Match the actual invocation (not a comment) and its output path.
    const outDir = pages.match(/^\s*run: scripts\/build-fdroid-repo\.sh "\$APK_DIR" (\S+)$/m)?.[1];
    assert.equal(outDir, `site${new URL(url ?? "").pathname}`);
  });
});
