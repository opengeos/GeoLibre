import projectConstants from "../project-constants.json";

/**
 * Camera target captured for a story chapter. `pitch` and `bearing` are
 * optional in memory: a location built in code may omit them, and every engine
 * then keeps that part of the current camera (see `storyLocationView`). A
 * chapter read from a project file or a CSV never omits them: loading fills an
 * absent value with 0 (`normalizeStoryChapter`, `parseStoryMapCsv`), so a file
 * without them still plays north-up and flat, as it always has.
 */
export interface StoryChapterLocation {
  center: [number, number];
  zoom: number;
  pitch?: number;
  bearing?: number;
}

/** Where a chapter's text panel sits over the map. */
export type StoryChapterAlignment = "left" | "center" | "right" | "full";

/** How the map transitions to a chapter's location. */
export type StoryChapterAnimation = "flyTo" | "easeTo" | "jumpTo";

/** A layer opacity change triggered when a chapter is entered or exited. */
export interface StoryLayerOpacityChange {
  /** Stable identity for React list keys; optional for older project files. */
  id?: string;
  /** GeoLibre store layer id whose opacity should change. */
  layerId: string;
  opacity: number;
  /** Transition duration in milliseconds. */
  duration?: number;
}

/** A single scene in a story map. */
export interface StoryChapter {
  id: string;
  title: string;
  description: string;
  /** Optional image shown in the chapter panel (URL or data URI). */
  image?: string;
  alignment: StoryChapterAlignment;
  /** Hide the text panel while still transitioning the map. */
  hidden: boolean;
  location: StoryChapterLocation;
  mapAnimation: StoryChapterAnimation;
  /** Slowly rotate the camera once the transition settles. */
  rotateAnimation: boolean;
  /** Autoplay dwell time after the camera arrives, in seconds (1–3600; default 15). */
  durationSeconds?: number;
  onChapterEnter: StoryLayerOpacityChange[];
  onChapterExit: StoryLayerOpacityChange[];
}

export type StoryInsetPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/**
 * A non-chapter intro/outro slide shown before the first or after the last
 * chapter (#998). `"none"` disables it. The remaining modes are:
 * - `"blank"` a solid screen in the panel theme color,
 * - `"black"` a solid black screen,
 * - `"global"` a zoomed-out global view of the map with no text,
 * - `"adjacent"` the camera of the neighboring chapter (the first chapter for
 *   the start slide, the last chapter for the closing slide) with all text and
 *   media hidden, so the presenter can zoom into the full content next.
 */
export type StorySlideMode = "none" | "blank" | "black" | "global" | "adjacent";

/** A start/closing slide that is actually shown (every mode except `"none"`). */
export type StoryActiveSlideMode = Exclude<StorySlideMode, "none">;

/** Story map authored on top of a GeoLibre project. */
export interface StoryMap {
  title: string;
  subtitle: string;
  byline: string;
  footer: string;
  theme: "light" | "dark";
  showMarkers: boolean;
  markerColor: string;
  inset: boolean;
  insetPosition: StoryInsetPosition;
  /**
   * Start the presentation with the chapter itinerary/navigation panel hidden,
   * revealing chapters one at a time instead of listing every upcoming location
   * up front (#995). The presenter still offers a toggle to open the list.
   */
  hideChapterNav: boolean;
  /** Optional intro slide shown before the first chapter (#998). */
  startSlide: StorySlideMode;
  /** Optional closing slide shown after the last chapter (#998). */
  endSlide: StorySlideMode;
  chapters: StoryChapter[];
}

export const DEFAULT_STORY_MAP: StoryMap = projectConstants.DEFAULT_STORY_MAP as StoryMap;
