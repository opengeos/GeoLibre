// Keep generated Tauri Android Gradle files aligned with the installed SDK
// platform and free of Google Play's encrypted DependencyInfoBlock (required
// for F-Droid and reproducible APK verification).
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEPENDENCIES_INFO_BLOCK = [
  "    dependenciesInfo {",
  "        includeInApk = false",
  "        includeInBundle = false",
  "    }",
].join("\n");

/**
 * Pin `compileSdk` / `targetSdk` and disable AGP's encrypted
 * `DependencyInfoBlock` in a generated `app/build.gradle.kts`.
 */
export function configureAndroidBuildGradle(source, api) {
  if (!Number.isSafeInteger(api) || api < 24) {
    throw new Error("Supply an Android API level >= 24.");
  }
  const sdkPattern = /^([ \t]*)(compileSdk|targetSdk)[ \t]*=[ \t]*\d+[ \t]*$/gm;
  const matches = [...source.matchAll(sdkPattern)];
  if (matches.length !== 2 || new Set(matches.map((match) => match[2])).size !== 2) {
    throw new Error(
      "The generated Android template must contain one compileSdk and one targetSdk.",
    );
  }
  let updated = source.replace(sdkPattern, (_match, indent, name) => `${indent}${name} = ${api}`);

  const existingDepsInfo = /dependenciesInfo\s*\{[\s\S]*?\}/m;
  if (existingDepsInfo.test(updated)) {
    updated = updated.replace(existingDepsInfo, DEPENDENCIES_INFO_BLOCK.trimStart());
  } else {
    const androidBlock = /^([ \t]*android[ \t]*\{[ \t]*\r?\n)/m;
    if (!androidBlock.test(updated)) {
      throw new Error("The generated Android template must contain an android { } block.");
    }
    updated = updated.replace(androidBlock, `$1${DEPENDENCIES_INFO_BLOCK}\n`);
  }

  return updated;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value =
    process.argv[2] ?? process.env.ANDROID_PLATFORM?.match(/^platforms;android-(\d+)$/)?.[1];
  const api = Number(value);
  if (!/^\d+$/.test(value ?? "") || !Number.isSafeInteger(api) || api < 24) {
    throw new Error("Supply an Android API level or set ANDROID_PLATFORM=platforms;android-N.");
  }
  const file = new URL(
    "../apps/geolibre-desktop/src-tauri/gen/android/app/build.gradle.kts",
    import.meta.url,
  );
  const source = readFileSync(file, "utf8");
  writeFileSync(file, configureAndroidBuildGradle(source, api));
  console.log(
    `Generated Android compileSdk/targetSdk pinned to ${api} and dependenciesInfo disabled.`,
  );
}
