import { Button } from "@geolibre/ui";
import { Settings } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import type { SettingsDialogProps } from "./SettingsDialog";
import {
  OPEN_SETTINGS_EVENT,
  type OpenSettingsRequest,
} from "./settings/settings-sections";

type SettingsDialogComponent = ComponentType<SettingsDialogProps>;

export type SettingsDialogLoader = () => Promise<SettingsDialogComponent>;

const loadDefaultSettingsDialog: SettingsDialogLoader = () =>
  import("./SettingsDialog").then((module) => module.SettingsDialog);

export interface DeferredSettingsDialogProps extends SettingsDialogProps {
  /** False when deployment capabilities remove Settings from this shell. */
  enabled?: boolean;
  /** Test seam for proving that policy and interaction gates precede the import. */
  loadDialog?: SettingsDialogLoader;
}

/**
 * Lightweight Settings entry point. The full settings sections are fetched on
 * first pointer intent or activation, never when policy hides Settings. A
 * direct click made before the preload finishes is replayed by opening the
 * real trigger menu when the chunk mounts.
 */
export function DeferredSettingsDialog({
  enabled = true,
  loadDialog = loadDefaultSettingsDialog,
  ...props
}: DeferredSettingsDialogProps) {
  const { t } = useTranslation();
  const [Dialog, setDialog] = useState<SettingsDialogComponent | null>(null);
  const [openTriggerOnLoad, setOpenTriggerOnLoad] = useState(false);
  const [initialOpenRequest, setInitialOpenRequest] = useState<OpenSettingsRequest | undefined>();
  const loadRef = useRef<Promise<SettingsDialogComponent> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureLoaded = useCallback(() => {
    if (!enabled || Dialog) return;
    if (!loadRef.current) {
      loadRef.current = loadDialog().catch((error) => {
        loadRef.current = null;
        console.error("Failed to load SettingsDialog", error);
        throw error;
      });
    }
    void loadRef.current
      .then((component) => {
        if (mountedRef.current) setDialog(() => component);
      })
      .catch(() => undefined);
  }, [Dialog, enabled, loadDialog]);

  useEffect(() => {
    if (!enabled || Dialog) return;
    const onOpenSettings = (event: Event) => {
      setInitialOpenRequest((event as CustomEvent<OpenSettingsRequest>).detail);
      ensureLoaded();
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpenSettings);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpenSettings);
  }, [Dialog, enabled, ensureLoaded]);

  if (!enabled) return null;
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
  // only listens for its deep-link event, so load immediately after that entry
  // is activated rather than drawing a duplicate button here.
  if (props.renderTrigger === false) {
    return null;
  }

  return (
    <Button
      className={props.buttonClassName}
      variant="ghost"
      size={props.buttonSize ?? "sm"}
      aria-label={t("settings.title")}
      onPointerEnter={ensureLoaded}
      onClick={() => {
        setOpenTriggerOnLoad(true);
        ensureLoaded();
      }}
    >
      <Settings className={props.iconClassName} />
      {props.showLabels !== false ? (
        <span className="hidden sm:inline">{t("settings.title")}</span>
      ) : null}
    </Button>
  );
}
