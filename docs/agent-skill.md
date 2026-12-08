# Agent skill

GeoLibre ships an **agent skill** — a `SKILL.md` that teaches an external AI
coding agent (Claude Code, Claude Desktop, or any runtime that loads skills) how
to build GeoLibre maps on your behalf.

It lives in the repository at
[`skills/geolibre/`](https://github.com/opengeos/GeoLibre/tree/main/skills/geolibre).
A second one, for [digitizing features from imagery](#digitizing-skill), sits
beside it.

## What it is for

GeoLibre already has an in-app [AI Assistant](user-guide/ai-assistant.md), which
chats with your data *inside* the running app and applies changes through the
app's own store. The skill covers the other direction: an agent working
**outside** GeoLibre — in your terminal, your editor, or a notebook — that
should produce a GeoLibre map as its output.

| | AI Assistant | Agent skill |
| --- | --- | --- |
| Runs | Inside the app | In your agent, outside the app |
| Acts on | The live map you are looking at | A `.geolibre.json` file on disk |
| Needs | A configured AI provider | An agent that loads skills |
| Output | Edits you can undo with Ctrl/Cmd + Z | A project file and/or a standalone HTML page |

They compose: an agent authors the project, you open it in GeoLibre and keep
working with the Assistant. The MCP server's `live_*` tools are a third path:
they move the map already open in Desktop, through the app's loopback relay. See
[MCP server](mcp.md).

## What it teaches

- **Which entry point to use** — the [MCP server](mcp.md) for a chat session,
  the [Python package](python.md) for notebooks and scripts, hand-written
  [project JSON](project-format.md) when nothing is installed, and the
  [embed API](user-guide/embedding.md) for a live instance in a page.
- **The authoring workflow** — create a project, add layers, frame the camera,
  style or classify, add a legend or colorbar, export a shareable HTML page.
- **The rules that are easy to get wrong** — that `classify_layer` needs inlined
  GeoJSON, that a local file path does not travel to a recipient, that a `bbox`
  resolves to a camera approximately, that basemap and color-ramp names should
  come from `list_catalog` rather than a guess, and that `export_html`'s
  `app_url` is a trust boundary.

## Install

```bash
git clone --depth 1 https://github.com/opengeos/GeoLibre /tmp/geolibre
mkdir -p ~/.claude/skills
cp -r /tmp/geolibre/skills/geolibre ~/.claude/skills/
```

Use `.claude/skills/` inside a project instead of `~/.claude/skills/` to scope
it to one repository. Start a new agent session afterwards; the skill loads
itself when a request matches.

For the shortest path, install the MCP server the skill prefers:

```bash
pip install "geolibre[mcp]"
claude mcp add geolibre -- geolibre-mcp --root ~/maps
```

The skill still works without it — it falls back to the Python API and to
writing project JSON directly.

## Digitizing skill

A second skill,
[`skills/geolibre-digitize/`](https://github.com/opengeos/GeoLibre/tree/main/skills/geolibre-digitize),
goes the other way from "you do not need to drive a UI": it has the agent
digitize features from imagery **in** a running GeoLibre, where you can watch.

Ask for something like _"digitize the buildings and roads around
35.9606, -83.9207"_ and the agent:

1. Opens <https://web.geolibre.app> in a visible browser with Esri World Imagery
   and the GeoEditor toolbar (see [Plugins](user-guide/plugins.md)).
2. Captures the view with a pixel grid, reads the imagery, and decides each
   feature's vertices.
3. Traces them with real mouse input: a labelled cursor picks the polygon, line
   or marker tool, clicks each vertex, and types OSM-style tags
   (`building=house`, `highway=residential`) into the Feature properties form.
4. Captures the view again, compares each outline with the imagery under it,
   and redraws the ones that missed.
5. Exports GeoJSON, an `.osm` file for JOSM, and a `.geolibre.json` project.

The result lands in the ordinary **Sketches** layer, so you can take the mouse
at any point and keep editing with the same tools. The session can be recorded
to video, which makes it a ready demonstration of AI-assisted mapping.

Install it like the first skill, plus the browser driver it uses:

```bash
cp -r /tmp/geolibre/skills/geolibre-digitize ~/.claude/skills/
npm install -g @playwright/cli@latest
```

Things to know:

- **It is a draft for review.** Accuracy depends on the imagery and on the
  model reading it; expect to correct some outlines. The `.osm` export is
  marked `upload="false"`, so a person validates it in JOSM or iD before
  anything reaches OpenStreetMap.
- **Imagery licensing is yours to check.** Esri permits OpenStreetMap tracing
  from the default, World Imagery (see the
  [OSM wiki](https://wiki.openstreetmap.org/wiki/Esri)); check its terms for
  any other use. `--imagery` accepts any XYZ template or a
  CORS-readable COG; make sure its terms allow deriving vector data.
- **It needs a display** for the watchable mode. `--headless` runs without a
  window and still records video.
- **It targets the hosted app by default.** `--app http://localhost:5173`
  points it at a local build instead.

## Other agent runtimes

`SKILL.md` is plain Markdown with YAML frontmatter, so most agent runtimes that
support skills can load it as-is. If yours has no skill loader, paste the file
into your system prompt or `AGENTS.md` — it is written to stand on its own, and
its `references/` files are only read when a task needs them.
