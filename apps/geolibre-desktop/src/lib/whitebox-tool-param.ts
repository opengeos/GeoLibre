/**
 * Query parameter that deep-links to a single Whitebox/Processing tool, e.g.
 * `…/?tool=adaptive_filter`. Opening the app with it preselects that tool in the
 * Processing (Whitebox toolbox) dialog. Mirrors the tool ids the Processing menu
 * uses (`ProcessingMenu.openWhiteboxTool`).
 *
 * Its own module so the first view can look for the parameter without loading
 * the tool catalog that `whitebox-tool-url.ts` checks ids against.
 */
export const WHITEBOX_TOOL_PARAM = "tool";
