import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import { Check, Layers2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../../hooks/useDesktopSettings";
import {
  WORKSPACE_MODES,
  activeWorkspaceMode,
  applyWorkspaceMode,
  getWorkspaceModeDefinition,
} from "../../../lib/workspace-modes";

interface WorkspaceModeSwitcherProps {
  pluginIds: readonly string[];
}

/**
 * Compact one-click workspace persona switcher in the top toolbar.
 * Built on top of {@link UiProfileSettings} so users can toggle between
 * Explorer, Analyst, Cartographer, 3D & Remote Sensing, Field, and Developer
 * presets in a single click.
 */
export function WorkspaceModeSwitcher({ pluginIds }: WorkspaceModeSwitcherProps) {
  const { t } = useTranslation();
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const currentMode = activeWorkspaceMode(uiProfile);
  const currentDef = currentMode ? getWorkspaceModeDefinition(currentMode) : null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={t("workspaceModes.switcherAriaLabel")}
          className="h-7 gap-1 px-2 text-xs"
          disabled={uiProfile.locked}
          size="sm"
          title={t("workspaceModes.switcherTitle")}
          variant="ghost"
        >
          <Layers2 className="h-3.5 w-3.5 shrink-0" />
          <span className="hidden max-w-[120px] truncate lg:inline">
            {currentDef ? t(currentDef.labelKey) : t("workspaceModes.switcherDefault")}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="text-xs font-medium">
          {t("workspaceModes.menuHeading")}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {WORKSPACE_MODES.map((mode) => {
          const isSelected = currentMode === mode.id;
          return (
            <DropdownMenuItem
              key={mode.id}
              className="flex flex-col items-start gap-0.5 py-1.5"
              onSelect={() => {
                applyWorkspaceMode(mode.id, pluginIds);
              }}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className="text-xs font-medium">{t(mode.labelKey)}</span>
                {isSelected ? <Check className="h-3.5 w-3.5 shrink-0 text-primary" /> : null}
              </div>
              <span className="text-[11px] leading-snug text-muted-foreground">
                {t(mode.descriptionKey)}
              </span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
