/** How credentials should be handled when the current project is saved. */
export type CredentialSaveChoice = "strip" | "keep";

/** How local vector data should be handled when the current project is saved. */
export type VectorDataSaveChoice = "embed" | "noembed";

/** Whether this host can safely reopen a project that stores local vector paths. */
export function canSaveVectorFileReferences(desktop: boolean, masBuild: boolean): boolean {
  return desktop && !masBuild;
}

/** Force durable embedded data when the Mac App Store sandbox cannot retain file access. */
export function durableVectorDataChoice(
  choice: VectorDataSaveChoice | "cancel",
  masBuild: boolean,
): VectorDataSaveChoice | "cancel" {
  return masBuild && choice === "noembed" ? "embed" : choice;
}

/**
 * How far embedded data may grow past an acknowledged size before the
 * large-embed warning is shown again. A project gains features between saves,
 * so re-prompting on any growth would defeat the point of remembering the
 * choice; doubling is a change of scale the user has not actually agreed to.
 */
export const EMBED_REACKNOWLEDGE_GROWTH_FACTOR = 2;

/** Save choices remembered for one loaded project during the current session. */
export interface ProjectSaveChoices {
  projectGeneration: number;
  credentials?: CredentialSaveChoice;
  /** Credential fingerprints covered by the last explicit Keep choice. */
  keptCredentialFingerprints?: readonly string[];
  vectorData?: VectorDataSaveChoice;
  /** Embedded size, in bytes, the user accepted after seeing the large-data warning. */
  acknowledgedEmbedBytes?: number;
  /** Layers whose data the user accepted discarding with an explicit Save without data. */
  discardedVectorLayerIds?: readonly string[];
  /** Size of the embedded GeoTIFFs the user accepted, in bytes. */
  acknowledgedRasterBytes?: number;
  /** Local GeoTIFF layers the user accepted leaving out of the file. */
  discardedRasterLayerIds?: readonly string[];
}

/** What the current save would write, measured against a remembered choice. */
export interface VectorDataSaveRisk {
  /** Estimated size of the data this save would embed. */
  embedBytes: number;
  /** Edited layers require a fresh confirmation before saving without their edits. */
  editedLayerIds?: readonly string[];
  /** Threshold at which the large-embed warning applies. */
  warningBytes: number;
  /**
   * Ids of layers whose data or geometry edits this save would discard.
   * Desktop references also lose geometry edits made since reading the file.
   */
  discardedLayerIds: readonly string[];
  /** Size the local GeoTIFFs would add to the file, in bytes. */
  rasterBytes?: number;
  /** Local GeoTIFF layers this save would embed or leave out. */
  rasterLayerIds?: readonly string[];
}

/**
 * Returns remembered choices only when they belong to the current project.
 *
 * The store increments `projectGeneration` for every new or loaded project, so
 * this keeps potentially sensitive save decisions from leaking into another
 * project while allowing repeated saves of the same project to stay silent.
 *
 * @param remembered - Choices retained by the project-file hook, if any.
 * @param projectGeneration - Generation of the currently loaded project.
 * @returns Existing choices for this project, or an empty choice set.
 */
export function saveChoicesForProject(
  remembered: ProjectSaveChoices | null,
  projectGeneration: number,
): ProjectSaveChoices {
  return remembered?.projectGeneration === projectGeneration ? remembered : { projectGeneration };
}

/**
 * Remembers one or more save choices for the current project.
 *
 * @param remembered - Choices retained by the project-file hook, if any.
 * @param projectGeneration - Generation of the currently loaded project.
 * @param choices - New choices to retain.
 * @returns Updated choices scoped to the supplied project generation.
 */
export function rememberProjectSaveChoices(
  remembered: ProjectSaveChoices | null,
  projectGeneration: number,
  choices: Partial<Omit<ProjectSaveChoices, "projectGeneration">>,
): ProjectSaveChoices {
  return {
    ...saveChoicesForProject(remembered, projectGeneration),
    ...choices,
  };
}

/**
 * Returns a remembered vector-data choice when it still covers what this save
 * would do.
 *
 * An Embed acknowledgement covers the size the user actually saw, plus the
 * ordinary growth of a project being edited. Data that balloons past
 * {@link EMBED_REACKNOWLEDGE_GROWTH_FACTOR} times that size is a materially
 * different write and is confirmed again.
 *
 * Save without data is reused only for the layers the user accepted losing.
 * Dismissing the prompt for one throwaway layer must not silently discard a
 * layer added afterwards, which is the one branch here that destroys data.
 *
 * Local GeoTIFFs share the choice but have a stricter allowance: they are large
 * and never grow through editing, so any increase past the acknowledged size is
 * a raster the user was not asked about.
 *
 * @param remembered - Choices scoped to the current project.
 * @param risk - What the current save would embed or discard.
 * @returns The reusable choice, or undefined when the user must confirm again.
 */
export function reusableVectorDataChoice(
  remembered: ProjectSaveChoices,
  risk: VectorDataSaveRisk,
): VectorDataSaveChoice | undefined {
  const rasterLayerIds = risk.rasterLayerIds ?? [];
  if (remembered.vectorData === "embed") {
    if ((risk.rasterBytes ?? 0) > (remembered.acknowledgedRasterBytes ?? 0)) return undefined;
    if (risk.embedBytes < risk.warningBytes) return remembered.vectorData;
    const acknowledged = remembered.acknowledgedEmbedBytes;
    return acknowledged != null &&
      risk.embedBytes <= acknowledged * EMBED_REACKNOWLEDGE_GROWTH_FACTOR
      ? remembered.vectorData
      : undefined;
  }
  if (remembered.vectorData === "noembed") {
    if (risk.editedLayerIds?.length) return undefined;
    const discardedRasters = new Set(remembered.discardedRasterLayerIds ?? []);
    if (!rasterLayerIds.every((id) => discardedRasters.has(id))) return undefined;
    if (risk.discardedLayerIds.length === 0) return remembered.vectorData;
    const acknowledged = new Set(remembered.discardedVectorLayerIds ?? []);
    return risk.discardedLayerIds.every((id) => acknowledged.has(id))
      ? remembered.vectorData
      : undefined;
  }
  return remembered.vectorData;
}

/** Which credentials the current save would write, from the redaction pass. */
export interface CredentialSaveRisk {
  /** Fingerprints of the credentials this save would keep. */
  fingerprints: readonly string[];
  /** Whether any credential could not be fingerprinted, and so cannot be compared. */
  hasUnfingerprintable: boolean;
}

/**
 * Returns a remembered credential choice when it covers the current risk.
 *
 * Stripping remains safe however the project changes. Keeping credentials is
 * reused only while every credential this save would write is one the user
 * explicitly accepted. Fingerprints rather than a count, because swapping one
 * credentialed layer for another leaves the count unchanged while putting a
 * secret the user never saw on disk. A credential that could not be
 * fingerprinted cannot be shown to be unchanged, so it is confirmed again.
 *
 * @param remembered - Choices scoped to the current project.
 * @param risk - The credentials this save would keep.
 * @returns The reusable choice, or undefined when Keep must be confirmed again.
 */
export function reusableCredentialChoice(
  remembered: ProjectSaveChoices,
  risk: CredentialSaveRisk,
): CredentialSaveChoice | undefined {
  if (remembered.credentials !== "keep") return remembered.credentials;
  if (risk.hasUnfingerprintable) return undefined;
  const acknowledged = remembered.keptCredentialFingerprints;
  if (acknowledged == null) return undefined;
  const covered = new Set(acknowledged);
  return risk.fingerprints.every((fingerprint) => covered.has(fingerprint))
    ? remembered.credentials
    : undefined;
}
