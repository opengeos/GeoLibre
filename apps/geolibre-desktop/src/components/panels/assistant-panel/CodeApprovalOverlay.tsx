import { Button } from "@geolibre/ui";
import { ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

/**
 * Modal shown before the assistant runs a `run_python` / `run_maplibre_js`
 * snippet. Displays the code and requires an explicit decision, with an opt-in
 * to skip the prompt for the rest of the session.
 */
export function CodeApprovalOverlay({
  tool,
  code,
  onDecide,
}: {
  tool: "run_python" | "run_maplibre_js";
  code: string;
  onDecide: (approved: boolean, alwaysAllow: boolean) => void;
}) {
  const { t } = useTranslation();
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const language = tool === "run_python" ? "Python" : "JavaScript";
  // Move focus to the safe default (Decline) when the prompt opens so keyboard
  // users land inside the dialog, and let Escape dismiss it as a decline.
  const dialogRef = useRef<HTMLDivElement>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    declineRef.current?.focus();
  }, []);
  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center bg-background/80 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("assistant.codeApprovalTitle")}
        className="flex max-h-full w-full max-w-md flex-col gap-3 overflow-y-auto rounded-lg border bg-card p-4 shadow-lg"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            onDecide(false, false);
            return;
          }
          // Trap Tab within this security-critical dialog so a keyboard user
          // cannot move focus to background controls while the prompt is open.
          if (event.key === "Tab") {
            const focusables = dialogRef.current?.querySelectorAll<HTMLElement>(
              'button, input, [href], [tabindex]:not([tabindex="-1"])',
            );
            if (!focusables || focusables.length === 0) return;
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const active = document.activeElement;
            if (event.shiftKey && active === first) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && active === last) {
              event.preventDefault();
              first.focus();
            }
          }
        }}
      >
        <div className="flex items-center gap-2">
          <ShieldAlert className="h-4 w-4 text-amber-500" />
          <span className="text-sm font-semibold">{t("assistant.codeApprovalTitle")}</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {t("assistant.codeApprovalBody", { language })}
        </p>
        <pre className="max-h-48 min-h-16 overflow-auto whitespace-pre-wrap rounded border bg-muted p-2 text-xs [overflow-wrap:anywhere]">
          <code>{code}</code>
        </pre>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={alwaysAllow}
            onChange={(event) => setAlwaysAllow(event.target.checked)}
          />
          {t("assistant.codeApprovalAlways")}
        </label>
        <div className="flex justify-end gap-2">
          <Button
            ref={declineRef}
            size="sm"
            variant="outline"
            onClick={() => onDecide(false, false)}
          >
            {t("assistant.codeApprovalDecline")}
          </Button>
          <Button size="sm" onClick={() => onDecide(true, alwaysAllow)}>
            {t("assistant.codeApprovalRun")}
          </Button>
        </div>
      </div>
    </div>
  );
}
