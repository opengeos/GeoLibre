import { Button } from "@geolibre/ui";
import { Wrench } from "lucide-react";
import { useCallback, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { useDeferredMenu } from "../../../hooks/useDeferredMenu";
import type { ProcessingMenuProps } from "./ProcessingMenu";

export type ProcessingMenuLoader = () => Promise<ComponentType<ProcessingMenuProps>>;

const loadDefaultProcessingMenu: ProcessingMenuLoader = () =>
  import("./ProcessingMenu").then((module) => module.ProcessingMenu);

export interface DeferredProcessingMenuProps extends ProcessingMenuProps {
  /** Test seam for proving that interaction precedes the import. */
  loadMenu?: ProcessingMenuLoader;
}

/**
 * Keeps the processing catalogue out of the first view until the user reaches
 * for the menu. Pointer or focus intent downloads it; activating the trigger
 * mounts it already open.
 */
export function DeferredProcessingMenu({
  loadMenu = loadDefaultProcessingMenu,
  ...props
}: DeferredProcessingMenuProps) {
  const { t } = useTranslation();
  const { onOpenChange } = props;
  // `open` lives in the toolbar, so a failed load has to take it back or the
  // menu would pop open by itself on a later attempt.
  const onLoadFailed = useCallback(() => onOpenChange(false), [onOpenChange]);
  const { Component: Menu, triggerProps } = useDeferredMenu({
    name: "ProcessingMenu",
    load: loadMenu,
    onLoadFailed,
  });

  if (Menu) return <Menu {...props} />;

  return (
    <Button
      className={props.chrome.buttonClass}
      variant="ghost"
      size={props.chrome.buttonSize}
      aria-label={t("toolbar.menu.processing")}
      {...triggerProps(() => onOpenChange(true))}
    >
      <Wrench className={props.chrome.iconClassName} />
      {props.chrome.renderLabel(t("toolbar.menu.processing"))}
    </Button>
  );
}
