import { Button } from "@geolibre/ui";
import { Settings } from "lucide-react";
import { useCallback, useEffect, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { useDeferredMenu } from "../../hooks/useDeferredMenu";
import type { SettingsDialogProps } from "./SettingsDialog";
import { OPEN_SETTINGS_EVENT, type OpenSettingsRequest } from "./settings/settings-sections";

export type SettingsDialogLoader = () => Promise<ComponentType<SettingsDialogProps>>;

const loadDefaultSettingsDialog: SettingsDialogLoader = () =>
  import("./SettingsDialog").then((module) => module.SettingsDialog);

export interface DeferredSettingsDialogProps extends SettingsDialogProps {
  /** Test seam for proving that interaction precedes the import. */
  loadDialog?: SettingsDialogLoader;
}

/**
 * Lightweight Settings entry point. The settings sections are downloaded on
 * first pointer or focus intent and mounted on activation, either the toolbar
 * trigger or an `openSettingsSection` deep link; whichever came first is
 * replayed when the implementation mounts.
 */
export function DeferredSettingsDialog({
  loadDialog = loadDefaultSettingsDialog,
  ...props
}: DeferredSettingsDialogProps) {
  const { t } = useTranslation();
  const [openTriggerOnLoad, setOpenTriggerOnLoad] = useState(false);
  const [initialOpenRequest, setInitialOpenRequest] = useState<OpenSettingsRequest | undefined>();
  const onLoadFailed = useCallback(() => {
    setOpenTriggerOnLoad(false);
    setInitialOpenRequest(undefined);
  }, []);
  const {
    Component: Dialog,
    activate,
    triggerProps,
  } = useDeferredMenu({ name: "SettingsDialog", load: loadDialog, onLoadFailed });

  useEffect(() => {
    if (Dialog) return;
    const onOpenSettings = (event: Event) => {
      // The dialog wins over a menu press still waiting on the chunk.
      setOpenTriggerOnLoad(false);
      setInitialOpenRequest((event as CustomEvent<OpenSettingsRequest>).detail);
      void activate();
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpenSettings);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpenSettings);
  }, [Dialog, activate]);

  if (Dialog) {
    return (
      <Dialog
        {...props}
        initialTriggerOpen={openTriggerOnLoad}
        initialOpenRequest={initialOpenRequest}
      />
    );
  }

  // Mobile has its own visible Settings entry in MobileToolbarChrome; this host
  // only listens for its deep-link event.
  if (props.renderTrigger === false) return null;

  return (
    <Button
      className={props.buttonClassName}
      variant="ghost"
      size={props.buttonSize ?? "sm"}
      aria-label={t("settings.title")}
      {...triggerProps(() => setOpenTriggerOnLoad(true))}
    >
      <Settings className={props.iconClassName} />
      {props.showLabels !== false ? (
        <span className="hidden sm:inline">{t("settings.title")}</span>
      ) : null}
    </Button>
  );
}
