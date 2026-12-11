import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { initializeNativeShareAuth } from "../apps/geolibre-desktop/src/lib/native-share-auth";
import {
  authorizeInPopup,
  getPluginOAuthRedirectUri,
  PluginOAuthError,
} from "../apps/geolibre-desktop/src/lib/plugin-oauth";
import { configureShareOAuthReadiness } from "../apps/geolibre-desktop/src/lib/share-oauth";

const APP_ORIGIN = "https://app.test";
const REDIRECT_URI = `${APP_ORIGIN}/oauth-callback.html`;
const ISSUER = "https://sso.example.org/realms/geo";

/** What the fake provider sends back once the popup is navigated to it. */
type Callback = { code?: string; state?: string; iss?: string; error?: string } | "close";

function authorizationUrl(params: Record<string, string>): string {
  const url = new URL("https://records.example.org/o/authorize/");
  url.search = new URLSearchParams(params).toString();
  return url.toString();
}

describe("plugin OAuth popup sign-in", () => {
  const realWindow = (globalThis as { window?: unknown }).window;
  let respond: (requestState: string | null) => Callback;
  let popupOpened: boolean;
  let popupClosed: boolean;
  let blockPopup: boolean;

  beforeEach(() => {
    respond = (requestState) => ({ code: "the-code", state: requestState ?? undefined });
    popupOpened = false;
    popupClosed = false;
    blockPopup = false;
    const listeners: Array<(event: unknown) => void> = [];
    const popup = {
      closed: false,
      location: {
        set href(value: string) {
          const callback = respond(new URL(value).searchParams.get("state"));
          queueMicrotask(() => {
            if (callback === "close") {
              popup.closed = true;
              return;
            }
            for (const listener of listeners) {
              listener({
                origin: APP_ORIGIN,
                source: popup,
                data: { type: "geolibre-share-oauth", ...callback },
              });
            }
          });
        },
      },
      close() {
        popupClosed = true;
      },
    };
    (globalThis as { window?: unknown }).window = {
      location: { origin: APP_ORIGIN, href: `${APP_ORIGIN}/` },
      open: () => {
        if (blockPopup) return null;
        popupOpened = true;
        return popup;
      },
      addEventListener: (_: string, listener: (event: unknown) => void) => listeners.push(listener),
      removeEventListener: () => {},
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
    };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = realWindow;
  });

  async function rejection(promise: Promise<unknown>): Promise<string> {
    const error = await promise.then(
      () => assert.fail("expected the sign-in to fail"),
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof PluginOAuthError);
    return error.reason;
  }

  it("uses the app's callback page as the redirect URI on the web", () => {
    assert.equal(getPluginOAuthRedirectUri(), REDIRECT_URI);
  });

  it("resolves with the code once the callback's state matches", async () => {
    const code = await authorizeInPopup(
      authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI, response_type: "code" }),
    );
    assert.equal(code, "the-code");
  });

  it("refuses an invalid request without opening a popup", async () => {
    assert.equal(
      await rejection(authorizeInPopup(authorizationUrl({ redirect_uri: REDIRECT_URI }))),
      "invalid-request",
    );
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    for (const timeoutMs of [Number.NaN, -1, 0, 2 ** 31]) {
      assert.equal(await rejection(authorizeInPopup(request, { timeoutMs })), "invalid-request");
    }
    assert.equal(popupOpened, false);
    assert.equal(
      await rejection(
        authorizeInPopup(
          authorizationUrl({ state: "s1", redirect_uri: "https://evil.example/callback" }),
        ),
      ),
      "invalid-request",
    );
  });

  it("reports a blocked popup", async () => {
    blockPopup = true;
    assert.equal(
      await rejection(
        authorizeInPopup(authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI })),
      ),
      "popup-blocked",
    );
    assert.equal(popupOpened, false);
  });

  it("rejects a callback for another flow, a denial, and a closed popup, closing its popup", async () => {
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    respond = () => ({ code: "foreign-code", state: "someone-else" });
    assert.equal(await rejection(authorizeInPopup(request)), "invalid-callback");
    assert.equal(popupClosed, true, "a failed sign-in closes its popup");
    respond = (requestState) => ({ error: "access_denied", state: requestState ?? undefined });
    assert.equal(await rejection(authorizeInPopup(request)), "access-denied");
    respond = () => "close";
    assert.equal(await rejection(authorizeInPopup(request)), "cancelled");
  });

  it("resolves when the callback's iss equals the expected issuer", async () => {
    respond = (requestState) => ({
      code: "kc-code",
      state: requestState ?? undefined,
      iss: ISSUER,
    });
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    assert.equal(await authorizeInPopup(request, { issuer: ISSUER }), "kc-code");
    assert.equal(popupClosed, false);
  });

  it("refuses a callback whose iss differs from the expected issuer", async () => {
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    for (const iss of [
      "https://other.example.org/realms/geo",
      `${ISSUER}/`,
      ISSUER.toUpperCase(),
    ]) {
      respond = (requestState) => ({
        code: "kc-code",
        state: requestState ?? undefined,
        iss,
      });
      assert.equal(
        await rejection(authorizeInPopup(request, { issuer: ISSUER })),
        "invalid-callback",
      );
      assert.equal(popupClosed, true, "a refused callback closes its popup");
      popupClosed = false;
    }
  });

  it("refuses a callback without iss when an issuer was given", async () => {
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    assert.equal(
      await rejection(authorizeInPopup(request, { issuer: ISSUER })),
      "invalid-callback",
    );
    assert.equal(popupClosed, true);
  });

  it("still reports a denial when an issuer was given", async () => {
    respond = (requestState) => ({ error: "access_denied", state: requestState ?? undefined });
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    assert.equal(await rejection(authorizeInPopup(request, { issuer: ISSUER })), "access-denied");
  });

  it("refuses a callback that carries an iss when no issuer was given", async () => {
    respond = (requestState) => ({
      code: "kc-code",
      state: requestState ?? undefined,
      iss: ISSUER,
    });
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    assert.equal(await rejection(authorizeInPopup(request)), "invalid-callback");
    assert.equal(popupClosed, true);
  });

  it("refuses an issuer that is not an absolute HTTP(S) URL without opening a popup", async () => {
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    for (const issuer of [
      "",
      "keycloak",
      "/realms/geo",
      "ftp://sso.example.org",
      "javascript:1",
      ` ${ISSUER}`,
      `${ISSUER} `,
      42,
    ]) {
      assert.equal(
        await rejection(authorizeInPopup(request, { issuer: issuer as string })),
        "invalid-request",
      );
    }
    assert.equal(popupOpened, false);
    // a refused request leaves no sign-in pending: the next one reaches the popup
    const next = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    assert.equal(
      await rejection(authorizeInPopup(next, { issuer: "http://localhost:8080/realms/geo" })),
      "invalid-callback",
    );
    assert.equal(popupOpened, true);
  });

  it("refuses a second sign-in without touching the first one's popup", async () => {
    let opened = 0;
    const realOpen = (window as unknown as { open: () => unknown }).open;
    (window as unknown as { open: () => unknown }).open = () => {
      opened += 1;
      return realOpen();
    };
    const request = authorizationUrl({ state: "s1", redirect_uri: REDIRECT_URI });
    const first = authorizeInPopup(request);
    assert.equal(await rejection(authorizeInPopup(request)), "already-pending");
    assert.equal(await first, "the-code");
    assert.equal(opened, 1);
    assert.equal(popupClosed, false);
  });
});

describe("plugin OAuth desktop sign-in", () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const DESKTOP_REDIRECT = "org.geolibre.desktop:/oauth/callback";
  let reply: (state: string) => string;

  beforeEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { crypto, setTimeout, clearTimeout },
    });
    mockIPC(
      (command, args) => {
        if (command === "plugin:deep-link|get_current") return null;
        if (command === "plugin:opener|open_url") {
          const state = new URL(String((args as { url: string }).url)).searchParams.get("state");
          setTimeout(() => void emit("deep-link://new-url", [reply(state ?? "")]), 0);
          return null;
        }
        throw new Error(`Unexpected Tauri command: ${command}`);
      },
      { shouldMockEvents: true },
    );
  });

  afterEach(() => {
    clearMocks();
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  async function signIn(options?: { issuer?: string }): Promise<string> {
    await initializeNativeShareAuth(() => {});
    configureShareOAuthReadiness(Promise.resolve());
    return authorizeInPopup(
      authorizationUrl({ state: "d1", redirect_uri: DESKTOP_REDIRECT }),
      options,
    );
  }

  const callback = (params: Record<string, string>) =>
    `${DESKTOP_REDIRECT}?${new URLSearchParams(params)}`;

  it("passes the expected issuer to the deep-link receiver", async () => {
    reply = (state) => callback({ code: "kc-code", state, iss: ISSUER });
    assert.equal(await signIn({ issuer: ISSUER }), "kc-code");
  });

  it("accepts a Keycloak deep-link callback that includes session_state", async () => {
    reply = (state) =>
      callback({ code: "kc-code", state, iss: ISSUER, session_state: "kc-session-1" });
    assert.equal(await signIn({ issuer: ISSUER }), "kc-code");
  });

  it("refuses a deep-link callback with another or no iss when an issuer was given", async () => {
    reply = (state) => callback({ code: "kc-code", state, iss: "https://other.example.org" });
    await assert.rejects(
      signIn({ issuer: ISSUER }),
      (error: unknown) => error instanceof PluginOAuthError && error.reason === "invalid-callback",
    );
    reply = (state) => callback({ code: "kc-code", state });
    await assert.rejects(
      signIn({ issuer: ISSUER }),
      (error: unknown) => error instanceof PluginOAuthError && error.reason === "invalid-callback",
    );
  });

  it("keeps refusing any iss when no issuer was given", async () => {
    reply = (state) => callback({ code: "kc-code", state, iss: ISSUER });
    await assert.rejects(
      signIn(),
      (error: unknown) => error instanceof PluginOAuthError && error.reason === "invalid-callback",
    );
    reply = (state) => callback({ code: "plain-code", state });
    assert.equal(await signIn(), "plain-code");
  });

  it("reports access-denied on a desktop denial without iss when an issuer was given", async () => {
    reply = (state) => callback({ error: "access_denied", state });
    await assert.rejects(
      signIn({ issuer: ISSUER }),
      (error: unknown) => error instanceof PluginOAuthError && error.reason === "access-denied",
    );
  });

  it("refuses a desktop denial whose state does not match even without iss", async () => {
    reply = () => callback({ error: "access_denied", state: "wrong-state" });
    await assert.rejects(
      signIn({ issuer: ISSUER }),
      (error: unknown) => error instanceof PluginOAuthError && error.reason === "invalid-callback",
    );
  });
});
