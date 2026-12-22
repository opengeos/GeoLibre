import { Button } from "@geolibre/ui";
import { Wrench } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import type { ProcessingMenuProps } from "./ProcessingMenu";

type ProcessingMenuComponent = ComponentType<ProcessingMenuProps>;

export type ProcessingMenuLoader = () => Promise<ProcessingMenuComponent>;

const loadDefaultProcessingMenu: ProcessingMenuLoader = () =>
  import("./ProcessingMenu").then((module) => module.ProcessingMenu);

export interface DeferredProcessingMenuProps extends ProcessingMenuProps {
  /** False when deployment policy removes the Processing entry point. */
  enabled?: boolean;
  /** Test seam for proving that policy and interaction gates precede the import. */
  loadMenu?: ProcessingMenuLoader;
}

/**
 * Keeps the processing catalogue out of the first view until the user reaches
 * for the menu. Pointer hover preloads it; a direct click opens it as soon as
 * the chunk resolves. A policy-hidden menu renders nothing and never imports
 * its implementation.
 */
export function DeferredProcessingMenu({
  enabled = true,
  loadMenu = loadDefaultProcessingMenu,
  ...props
}: DeferredProcessingMenuProps) {
  const { t } = useTranslation();
  const [Menu, setMenu] = useState<ProcessingMenuComponent | null>(null);
  const loadRef = useRef<Promise<ProcessingMenuComponent> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureLoaded = useCallback(() => {
    if (!enabled || Menu) return;
    if (!loadRef.current) {
      loadRef.current = loadMenu().catch((error) => {
        loadRef.current = null;
        console.error("Failed to load ProcessingMenu", error);
        throw error;
      });
    }
    void loadRef.current
      .then((component) => {
        if (mountedRef.current) setMenu(() => component);
      })
      .catch(() => undefined);
  }, [Menu, enabled, loadMenu]);

  if (!enabled) return null;
  if (Menu) return <Menu {...props} />;

  return (
    <Button
      className={props.chrome.buttonClass}
      variant="ghost"
      size={props.chrome.buttonSize}
      aria-label={t("toolbar.menu.processing")}
      onPointerEnter={ensureLoaded}
      onClick={() => {
        props.onOpenChange(true);
        ensureLoaded();
      }}
    >
      <Wrench className={props.chrome.iconClassName} />
      {props.chrome.renderLabel(t("toolbar.menu.processing"))}
    </Button>
  );
}
