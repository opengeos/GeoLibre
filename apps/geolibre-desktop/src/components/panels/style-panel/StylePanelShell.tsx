import type { GeoLibreLayer } from "@geolibre/core";
import { Button } from "@geolibre/ui";
import { PanelRightClose } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { STYLE_PANEL_ASIDE_CLASS } from "./constants";

export interface StylePanelShellProps {
  layer: GeoLibreLayer;
  resizeHandle: ReactNode;
  setIsCollapsed: (collapsed: boolean) => void;
  children?: ReactNode;
}

/**
 * The frame of the Style panel for a selected layer: the resize handle, the
 * heading with the layer name, and the collapse button. Without children it
 * holds the panel's place while the code for its controls loads.
 *
 * @param props - The layer, the shared shell controls and the panel body.
 * @returns The framed panel.
 */
export function StylePanelShell({
  layer,
  resizeHandle,
  setIsCollapsed,
  children,
}: StylePanelShellProps) {
  const { t } = useTranslation();
  return (
    <aside aria-label={t("style.panelLabel")} className={STYLE_PANEL_ASIDE_CLASS}>
      {resizeHandle}
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5">
        <span className="truncate text-sm font-semibold">
          {t("style.headingWithLayer", { name: layer.name })}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          title={t("style.collapse")}
          aria-label={t("style.collapse")}
          onClick={() => setIsCollapsed(true)}
        >
          <PanelRightClose className="h-4 w-4" />
        </Button>
      </div>
      {children}
    </aside>
  );
}
