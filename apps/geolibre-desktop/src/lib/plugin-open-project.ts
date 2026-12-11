import {
  explainS3ReadError,
  parseProject,
  parseS3Url,
  resolveReadableUrl,
  s3ObjectHttpsUrl,
  useAppStore,
} from "@geolibre/core";
import { confirmDiscardAttributeDrafts } from "./attribute-draft-guard";
import { readLimitedBody } from "./bounded-response";
import { fetchUrlBytes } from "./native-http";
import { isTauri } from "./tauri-io";
import { isNativeS3MediaUrl } from "./tauri-s3-media";
import { confirmUnsavedProjectBeforeOpen } from "./unsaved-project-prompt";
import { resolveProjectXyzLayers } from "./xyz-url";

/** Same cap as opening a project from a URL in the toolbar. */
const MAX_PROJECT_BYTES = 25 * 1024 * 1024;

/**
 * Fetches a `.geolibre.json` project from a URL (including `s3://` URIs, signed
 * with the app's S3 connections when one covers the bucket) and opens it,
 * replacing the current project.
 *
 * A project read with credentials is not added to Open Recent, since reopening
 * it later would need a fresh signature; a public one is remembered by its
 * object URL.
 *
 * @param sourceUrl An `http(s)://` or `s3://` URL of the project file.
 * @param translate Translates the CORS explanation for a blocked S3 read.
 * @param signal Aborts the download before the project loads.
 * @throws When the file cannot be read or is not a valid project.
 */
export async function openProjectFromUrlForPlugin(
  sourceUrl: string,
  translate?: (key: string, fallback: string, params?: Record<string, unknown>) => string,
  signal?: AbortSignal,
): Promise<void> {
  const startGeneration = useAppStore.getState().projectGeneration;
  const location = parseS3Url(sourceUrl);
  const readUrl = location ? await resolveReadableUrl(sourceUrl, signal) : sourceUrl;
  // Whether the read was actually signed or routed through a session-scoped
  // native geolibre-s3 handle (including one passed directly by a plugin):
  // temporary credentials and handles are never remembered in Open Recent.
  const isNativeS3 = isNativeS3MediaUrl(readUrl);
  const credentialed =
    isNativeS3 || (readUrl !== sourceUrl && /[?&]x-amz-signature=/i.test(readUrl));
  // The URL a later reopen can use: an `s3://` URI becomes its anonymous object
  // URL, an `http(s)` URL is kept as given (a `versionId` included), and
  // anything that depends on a temporary signature is not remembered.
  const rememberedUrl =
    credentialed || /[?&]x-amz-signature=/i.test(sourceUrl)
      ? null
      : location && /^s3:/i.test(sourceUrl)
        ? s3ObjectHttpsUrl(location)
        : sourceUrl;

  let text: string;
  try {
    if (isTauri() && !isNativeS3) {
      const bytes = await fetchUrlBytes(readUrl, {
        context: "Open project",
        maxBytes: MAX_PROJECT_BYTES,
      });
      const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      text = new TextDecoder().decode(array);
    } else {
      const response = await fetch(readUrl, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      // Counted as the body streams in, so an oversized object is never
      // buffered whole.
      text = new TextDecoder().decode(await readLimitedBody(response, MAX_PROJECT_BYTES));
    }
  } catch (error) {
    if (signal?.aborted) return;
    if (error instanceof Error && /tooLarge|download limit/.test(error.message)) {
      throw new Error("Project file is too large to load (over 25 MB).");
    }
    throw location ? await explainS3ReadError(sourceUrl, error, translate) : error;
  }

  const project = await resolveProjectXyzLayers(parseProject(text), signal);
  if (signal?.aborted || useAppStore.getState().projectGeneration !== startGeneration) return;
  if (!(await confirmUnsavedProjectBeforeOpen())) return;
  if (signal?.aborted || useAppStore.getState().projectGeneration !== startGeneration) return;
  if (!confirmDiscardAttributeDrafts()) return;
  useAppStore.getState().loadProject(project, rememberedUrl);
}
