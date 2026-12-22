import { type ComponentType, type ReactElement } from "react";
import { Trans } from "react-i18next";
import { openSettingsSection } from "./settings/settings-sections";

// `Trans` is typed against the catalog's key union; the cast keeps the rich
// hint text (a button that deep-links into Settings) type-checkable here the
// same way PrimaryMapboxCanvas and SettingsDialog do.
const HintTrans = Trans as ComponentType<{
  i18nKey: string;
  components: Record<string, ReactElement>;
}>;

/**
 * The corner hint shown on a globe with no Cesium Ion token.
 *
 * The globe works without one — it draws keyless imagery — so this says what a
 * token would add rather than hiding the view, and its Settings part opens the
 * Environment section with the token field focused so setup is one click.
 * Bottom-end keeps it clear of Cesium's own credit display (bottom-left) and of
 * the pane's controls and label along the top. Only the link takes pointer
 * events; the rest must not swallow drags meant for the globe behind it.
 */
export function CesiumTokenHint(): ReactElement {
  return (
    <div className="pointer-events-none absolute bottom-2 end-2 z-10 max-w-[70%] rounded-md border border-input map-glass px-2 py-1 text-xs text-muted-foreground shadow-sm">
      <HintTrans
        i18nKey="mapGrid.cesiumTokenHint"
        components={{
          settingsLink: (
            // eslint-disable-next-line jsx-a11y/control-has-associated-label -- react-i18next Trans injects localized button text
            <button
              type="button"
              className="pointer-events-auto underline underline-offset-2 hover:text-foreground"
              onClick={() => openSettingsSection("environment", { focus: "cesiumToken" })}
            />
          ),
        }}
      />
    </div>
  );
}
