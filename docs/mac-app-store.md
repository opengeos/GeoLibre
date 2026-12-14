# Mac App Store

GeoLibre Desktop is published on the
[Mac App Store](https://apps.apple.com/app/geolibre-desktop/id6796848769):

[Get GeoLibre Desktop on the Mac App Store](https://apps.apple.com/app/geolibre-desktop/id6796848769){ .md-button .md-button--primary }

For the user-facing comparison of the two macOS builds, see
[Downloads](downloads.md#mac-app-store). This page documents how the Store build
is produced and why it differs.

GeoLibre Desktop ships on macOS two ways:

- **Developer ID** (the default): the notarized `.dmg` published by
  `release.yml` on every GitHub release and distributed through the website
  and Homebrew. Full feature set, hardened runtime, no
  App Sandbox.
- **Mac App Store (MAS)**: a sandboxed variant built by the
  `mas-store.yml` workflow (or `npm run tauri:build:mas` locally). This page
  documents that variant.

The App Store imposes two hard rules the default build cannot satisfy:

1. **App Sandbox is mandatory.** The app is confined to its container plus
   files the user explicitly picks in an open dialog. Spawning downloaded,
   unsigned executables is impossible.
2. **Guideline 2.5.2**: the app may not download or execute code that changes
   its features. The default build bootstraps `uv`, a Python environment, and
   the martin tile server at runtime, all of which are downloads of executable
   code.

So the MAS build compiles those services out instead of shipping them broken.

## What the MAS build removes

The `mas` cargo feature (`apps/geolibre-desktop/src-tauri`) replaces these
Tauri commands with stubs, and `GEOLIBRE_MAS_BUILD=1` hides the matching UI:

- **Python sidecar** (Whitebox server engine, Conversion/Raster sidecar
  engines, PostGIS endpoints, SamGeo segmentation, SedonaDB SQL).
- **Jupyter server** (the Notebook panel falls back to the bundled
  JupyterLite, which the web build already uses; Pyodide executes inside
  WebKit, which App Review permits).
- **martin tile server** and its GitHub binary download. Add Data hides the
  sources with no client-side engine: **PostgreSQL** (martin), plus **SQL
  Server** and **File Geodatabase** (both sidecar-backed).
- **External plugin installation** (zip archives and registry installs).
  Built-in and bundled drop-in plugins keep working.
- **In-app update checks** (`GEOLIBRE_STORE_BUILD=1`, same as the Microsoft
  Store MSIX build): a Store app updates only through the Store.
- **Earth Engine sign-in** (Processing → Earth Engine, and the GeoAgent
  plugin's Earth Engine overlay). Unlike the items above this is not a sandbox
  limit but an *entitlement* one — see below.

### Earth Engine and the `network.server` entitlement

Earth Engine sign-in uses Google's OAuth **loopback-redirect** flow for native
apps: `src-tauri/src/earth_engine_oauth.rs` binds a listener on `127.0.0.1`,
opens the consent page in the system browser, and accepts the browser's inbound
redirect to receive the token. Accepting an inbound connection requires
`com.apple.security.network.server`.

App Review **rejected GeoLibre Desktop 2.4.0** over exactly this (guideline
2.4.5, submission `76036eca-dc21-45d3-873e-39b015d37036`): an automated analysis
flags the server entitlement when it cannot find matching functionality, and the
bind happens lazily inside a Tauri command, so nothing static points at it.

Rather than defend the entitlement in App Review Information, both Apple targets
drop the feature: the module is gated
`#[cfg(not(any(feature = "mas", target_os = "ios")))]` and replaced with stub
commands that bind nothing, so **neither the Mac App Store build nor the iOS app
ever opens a network listening socket** (the Live MCP relay below uses a Unix
domain socket, which the sandbox allows without the entitlement). The
entitlement is gone from `mas/Entitlements.mas.plist.template`, and
`mas-store.yml` fails the build if it reappears in the signature. (iOS has no entitlements file — those sandbox keys
are macOS-only — but it ships through the same review pipeline, so it gets the
same treatment.)

On the UI side, `isEarthEngineAvailable()`
(`packages/plugins/src/plugins/earth-engine-auth.ts`) hides the Processing menu
item and the command-palette entry, and `authenticateEarthEngine` throws early
if anything else reaches it. It detects the macOS build from the
`__GEOLIBRE_MAS_BUILD__` define and iOS from the user agent, and only applies
inside the packaged app — the **web build keeps Earth Engine everywhere**,
including Safari on iOS, because a browser uses Google's popup/redirect flow and
binds nothing.

If a future feature genuinely needs to accept an inbound connection, re-adding
the entitlement is not sufficient on its own: describe the functionality in **App
Review Information** before submitting, or the automated check rejects it again.

### Live MCP uses a Unix socket, not a network listener

The MCP server's `live_*` tools reach the open map through a command relay the
desktop shell hosts (`src-tauri/src/live_relay.rs`) once **Settings → Startup →
Allow AI agents to drive the map** is on. Other desktop builds listen on an
ephemeral `127.0.0.1` TCP port. The sandbox refuses that bind without
`com.apple.security.network.server` (verified: `bind` fails with `EPERM`), so the
`mas` build listens on a Unix domain socket instead, `live-relay.sock`, inside
the app container next to its discovery file
(`~/Library/Containers/org.geolibre.desktop/Data/.geolibre/runtime/`). Binding a
Unix socket in the container needs no entitlement, and a process outside the
sandbox, such as `geolibre-mcp`, may connect to it; `live.py` looks in the
container for the discovery file. The entitlement list is unchanged, and
`mas-store.yml`'s check that `network.server` stays absent still holds.

### Share.GeoLibre sign-in uses a custom URI, not a listener

The MAS desktop build retains Share.GeoLibre project sign-in and Settings →
Environment → session management. Its PKCE consent opens the system browser;
the exact registered callback `org.geolibre.desktop:/oauth/callback` returns
through the installed app's OS URI handler. No socket binds, so this does
**not** require `com.apple.security.network.server`. The app starts the
callback listener before accepting a sign-in; a callback that launches a cold
process has no pending verifier and shows a restart-sign-in message rather than
exchanging its code. A late callback from a timed-out or cancelled consent is
ignored so it cannot interrupt an immediate retry. A fresh management consent
lasts at most five minutes,
has no refresh token, and stays in memory only. The desktop project's refresh
token is kept in the OS keychain, so the sign-in survives a restart until the
user signs out. Pasted personal
API tokens remain a separate optional fallback.

For the shipped `https://share.geolibre.app` origin, authenticated desktop
requests use native HTTP with redirects disabled so a redirected Bearer header
cannot cross hosts. Self-hosted share origins use browser fetch and must allow
the Tauri webview origin in CORS; the MAS sandbox's `network.client`
entitlement permits those outgoing connections. Neither path adds an inbound
listener or changes the `network.server` ban.

Everything client-side is unchanged and fully functional: MapLibre/deck.gl
rendering, Add Data for local and remote files, DuckDB-WASM vector reading,
Whitebox WASM tools, Turf/Pyodide vector tools, browser-engine conversions,
client raster tools, the SQL Workspace on CereusDB/PGlite, the Python console,
onnxruntime-web detection/segment-everything, geocoding, and collaboration.

### Known limitations under the sandbox

- **Loose shapefiles**: the sandbox only grants access to the files the user
  picked, so the automatic read of `.dbf`/`.prj`/`.shx` siblings next to a
  picked `.shp` is denied. The MAS build compensates by matching companions
  out of the same dialog selection, so **multi-select every shapefile part**
  (`.shp`, `.dbf`, `.prj`, ...) or load a **zipped shapefile**. A `.shp`
  picked alone loads without attributes or CRS. This also applies when a saved
  project restores a loose `.shp` layer: re-add it or use a zip.
- **Environment variables**: the "read API keys from the shell environment"
  convenience returns nothing, because a sandboxed app does not inherit a
  login shell environment. Enter keys in Settings instead.
- **Reopening projects that reference local files**: the sandbox grant for a
  picked file ends with the process unless the app stores a security-scoped
  bookmark, which GeoLibre does not do yet. After a relaunch, a project layer
  backed by a local path outside the container fails to restore its data;
  re-add the file to reload it. Adopting security-scoped bookmarks (e.g. via
  `tauri-plugin-persisted-scope`'s macOS bookmark support) is the planned fix.

## Building locally

Unlike the other desktop builds, this one **embeds the JupyterLite site**, so
the `jupyter lite` CLI has to be installed before you build:

```bash
pip install -r apps/geolibre-desktop/jupyterlite/requirements.txt
```

Without it the build fails with an explicit error rather than producing an app
whose Notebook panel loads the wrong thing (Tauri answers a missing asset with
`index.html`, so a MAS build with no JupyterLite renders a second copy of
GeoLibre inside the panel).

```bash
# One-time: render the entitlements with your team id.
APPLE_TEAM_ID=XXXXXXXXXX scripts/render-mas-entitlements.sh

# Put a Mac App Store provisioning profile for org.geolibre.desktop at
# apps/geolibre-desktop/src-tauri/mas/embedded.provisionprofile
# (App Store Connect → Profiles → macOS App Development/Distribution).

APPLE_SIGNING_IDENTITY="Apple Distribution: Your Name (XXXXXXXXXX)" \
  npm run tauri:build:mas -- --target universal-apple-darwin

# Wrap the .app into a Store-submittable installer package.
xcrun productbuild \
  --sign "3rd Party Mac Developer Installer: Your Name (XXXXXXXXXX)" \
  --component "apps/geolibre-desktop/src-tauri/target/universal-apple-darwin/release/bundle/macos/GeoLibre Desktop.app" \
  /Applications GeoLibre-Desktop-mas.pkg
```

`npm run tauri:build:mas` wires everything else: the `mas` cargo feature, the
`tauri.mas.conf.json` overlay (App Sandbox entitlements, embedded provisioning
profile, no bundled sidecar resources, hardened runtime off), and the
`GEOLIBRE_MAS_BUILD`/`GEOLIBRE_STORE_BUILD` frontend flags. It refuses to run
with `--native-duckdb` (native DuckDB loads its spatial extension as unsigned
native code at runtime).

The sandboxed app can be smoke-tested by running the built
`GeoLibre Desktop.app` directly; `codesign -d --entitlements - --xml` on the
bundle should show `com.apple.security.app-sandbox`, and must **not** show
`com.apple.security.network.server`.

For an OAuth release smoke, **install** the signed `.app` before testing the
URI association. Configure the issuer with the `geolibre-desktop` client and
the exact callback above, then use Settings → Environment to sign in via the
system browser. Verify a matching callback completes only while consent is
pending, a cold callback asks for a restart, a second management consent
lists sessions, and revoking the current project session signs the app out.
Repeat the URI roundtrip with installed Windows/MSIX and Linux packages on
their respective OS runners; compiling a package on macOS does not verify
their protocol associations. Check packaged logs for redacted callback query
parameters, and check the app signature again for the missing
`com.apple.security.network.server` entitlement.

## CI: the `mas-store.yml` workflow

Runs on each **published GitHub release** (matching `release.yml`, `android.yml`
and `ios.yml`) and on demand via the "Run workflow" button: it stamps a unique
`CFBundleVersion` (`$GITHUB_RUN_NUMBER`, or `$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT`
on retries), builds the universal sandboxed app, signs it, verifies the sandbox
entitlement, produces the signed `.pkg`, and uploads it as the
`geolibre-mas-pkg` artifact. On a release run it also attaches that `.pkg` to
the release, so the exact submitted bytes for a tag remain available after the
CI artifact's retention window.

After the `.pkg` is attached, two sequential jobs run in the `mobile-release`
GitHub environment (restricted to `main` and `v*` tags) so a failed submission
can be retried without re-uploading the `.pkg`: `app-store-upload` uploads the
`.pkg` with `xcrun altool --upload-app --type macos`, and on published
non-prerelease releases (or manual runs with `submit_for_review` checked, which
also triggers the upload job) `app-store-submit` runs
`.github/scripts/appstore_submit.py` for Apple ID `6796848769`
(`platform: MAC_OS`, `releaseType: AFTER_APPROVAL`) to attach the processed
build and submit it for Mac App Store review with automatic release after
approval. Both jobs use the same `APP_STORE_CONNECT_API_KEY_ID`,
`APP_STORE_CONNECT_API_ISSUER_ID`, and `APP_STORE_CONNECT_API_KEY` secrets in
the `mobile-release` environment as `ios.yml`. Manual runs upload only when
`app_store` or `submit_for_review` is checked.

The job runs on GitHub's `xcode-27` runner, the same as `ios.yml`, and selects
the newest Xcode on it. It fails before building if that Xcode is older than 27,
and again before packaging if any slice of the app binary was linked against a
macOS SDK below 27 (read with `vtool -show-build`; the Tauri bundler writes no
`DTSDKName`). App Store Connect requires the iOS 27 SDK for iOS uploads from
April 2027 (ITMS-90725). No macOS floor has been announced, but this keeps the
store build on the current SDK in case one follows. Xcode 27 also needs rustup's
`llvm-tools` component, locally too; see the Xcode 27 notes in
[`ios.md`](ios.md#continuous-integration).

> A MAS-signed `.pkg` can only be installed through the App Store; downloading it
> from the releases page gets you a package that will not install. It is attached
> as a submission archive, not as a macOS download. Point users at the App Store
> listing, the Homebrew cask, or the Developer ID `.dmg` from `release.yml`.

A missing-secrets run is handled by the `secrets-gate` job: on a
`workflow_dispatch` it is a hard error (you asked for a `.pkg` and cannot get
one), while on a release it logs a warning and skips the macOS job so an
otherwise-good release does not go red.

Required repository secrets:

| Secret | Contents |
| --- | --- |
| `APPLE_MAS_CERTIFICATE` | base64 `.p12` containing **both** the "Apple Distribution" and "3rd Party Mac Developer Installer" certificates with private keys |
| `APPLE_MAS_CERTIFICATE_PASSWORD` | password of that `.p12` |
| `APPLE_MAS_SIGNING_IDENTITY` | `Apple Distribution: Name (TEAMID)` |
| `APPLE_MAS_INSTALLER_IDENTITY` | `3rd Party Mac Developer Installer: Name (TEAMID)` |
| `APPLE_MAS_PROVISIONING_PROFILE` | base64 Mac App Store `.provisionprofile` for `org.geolibre.desktop` |
| `APPLE_TEAM_ID` | already configured for `release.yml` |

Creating the inputs (Apple Developer account required):

1. In the developer portal, create an **App ID** for `org.geolibre.desktop`
   (macOS, no extra capabilities).
2. Create the two certificates ("Apple Distribution" and "3rd Party Mac
   Developer Installer") via Keychain Access CSRs, then export both together
   from Keychain Access as one `.p12`: `base64 -i certs.p12 | pbcopy`.
3. Create a **Mac App Store Connect** provisioning profile for that App ID and
   the distribution certificate: `base64 -i profile.provisionprofile | pbcopy`.

## Submitting

1. Create the app record in App Store Connect for `org.geolibre.desktop`
   (the same team as the iOS `org.geolibre.app` record; the two are separate
   apps). This is already done for GeoLibre Desktop, App Store ID `6796848769`
   (the numeric listing identifier App Store Connect labels "Apple ID" on the App
   Information page), so later releases start at step 2.
2. Download the `.pkg` — from the `geolibre-mas-pkg` artifact of the release's
   workflow run, or from the release's own
   `GeoLibre.Desktop_<version>_universal_mas.pkg` asset once the artifact has
   expired — and upload it with the **Transporter** app (or
   `xcrun altool --upload-app -f <pkg> -t macos`).
3. Fill in screenshots, description, and the privacy questionnaire
   (see `docs/privacy.md`; the app makes no tracking calls).
4. In the review notes, mention that processing engines run client-side as
   WebAssembly inside the webview and that the app downloads only data (map
   tiles, user-requested datasets), never code.

Version numbers come from `tauri.conf.json` (`CFBundleShortVersionString`);
every upload needs a version or build number higher than the last one in App
Store Connect.
