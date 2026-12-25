import { lazyChunk } from "../lazy-chunk";

/**
 * Load the scripting commands. They bring the processing tools with them, so
 * code that is part of the first view must use this instead of a static import
 * (issue #4110).
 */
export const loadScriptingApi = lazyChunk("The scripting commands", () => import("./scriptingApi"));
