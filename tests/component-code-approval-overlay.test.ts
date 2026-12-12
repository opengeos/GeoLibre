import { fireEvent, render, screen } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";

const { CodeApprovalOverlay } =
  await import("../apps/geolibre-desktop/src/components/panels/assistant-panel/CodeApprovalOverlay");

describe("CodeApprovalOverlay", () => {
  it("focuses Decline on mount, dismisses on Escape, and traps Tab focus", () => {
    const decisions: Array<{ approved: boolean; alwaysAllow: boolean }> = [];
    const { unmount } = render(
      createElement(CodeApprovalOverlay, {
        tool: "run_python",
        code: "print('hello')",
        onDecide: (approved, alwaysAllow) => decisions.push({ approved, alwaysAllow }),
      }),
    );

    const dialog = screen.getByRole("dialog");
    const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const buttons = dialog.querySelectorAll<HTMLButtonElement>("button");
    assert.ok(checkbox, "always-allow checkbox");
    assert.equal(buttons.length, 2, "Decline and Run buttons");
    const [declineButton, runButton] = buttons;

    assert.ok(document.activeElement === declineButton, "focus lands on Decline by default");

    // Tab wraps from last focusable (Run) back to first (checkbox).
    runButton.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    assert.ok(document.activeElement === checkbox, "Tab wraps focus from Run to checkbox");

    // Shift+Tab wraps from first focusable (checkbox) back to last (Run).
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    assert.ok(document.activeElement === runButton, "Shift+Tab wraps focus from checkbox to Run");

    // Escape declines without setting alwaysAllow.
    fireEvent.keyDown(dialog, { key: "Escape" });
    assert.deepEqual(decisions, [{ approved: false, alwaysAllow: false }]);

    // Checking always-allow and clicking Run forwards both flags.
    fireEvent.click(checkbox);
    fireEvent.click(runButton);
    assert.deepEqual(decisions, [
      { approved: false, alwaysAllow: false },
      { approved: true, alwaysAllow: true },
    ]);

    unmount();
  });
});
