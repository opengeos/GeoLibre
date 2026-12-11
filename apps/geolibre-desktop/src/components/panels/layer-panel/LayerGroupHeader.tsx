import { type MouseEvent as ReactMouseEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "@geolibre/core";
import type { LayerGroup } from "@geolibre/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import {
  ArrowDownAZ,
  ArrowDownZA,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Trash2,
} from "lucide-react";
import { openAddData } from "../../layout/add-data/open-add-data";
import { shouldSuppressNativeContextMenu } from "../../../lib/webview-context-guard";
import type { ADD_DATA_DIALOG_SOURCES } from "./layer-panel-utils";
import { LayerOpacitySlider } from "./LayerOpacitySlider";
import { useCompactLayerList } from "./useCompactLayerList";
import type { LayerRename } from "./useLayerRename";
import type { SelectionModifierEvent } from "./useLayerSelection";

interface LayerGroupHeaderProps {
  group: LayerGroup;
  /** Nesting depth of the group, in rem of inline-start indent. */
  depth: number;
  /** Whether this group header is part of the current group selection. */
  selected?: boolean;
  /** Group IDs moved when invoking "Move to group" or "Remove from group" from this header. */
  moveGroupIds?: string[];
  /** Whether any of `moveGroupIds` currently sits inside a parent group. */
  anyMovedGroupHasParent?: boolean;
  /** Whether every group in `moveGroupIds` already has `targetId` as its parent. */
  allMovedGroupsHaveParent?: (targetId: string) => boolean;
  /** Click or keyboard handler for single / Ctrl-Cmd / Shift group selection. */
  onSelect?: (event: SelectionModifierEvent, groupId: string) => void;
  /** Called after moving selected groups so the panel can clear batch selection if desired. */
  onGroupsMoved?: () => void;
  /** Whether a dragged layer is hovering this header. */
  isDropTarget: boolean;
  moveability: { up: boolean; down: boolean } | undefined;
  sortability: { asc: boolean; desc: boolean } | undefined;
  /** Groups the moving group(s) can be moved into (none of them or their descendants). */
  moveTargets: LayerGroup[];
  /** The Add Data sources offered by "Add data to group". */
  addDataGroupSources: typeof ADD_DATA_DIALOG_SOURCES;
  rename: Pick<
    LayerRename,
    | "editingGroupId"
    | "editingGroupName"
    | "setEditingGroupName"
    | "beginGroupRename"
    | "commitGroupRename"
    | "cancelGroupRename"
  >;
}

/** A group (folder) header row in the layer list, with its actions menu. */
export function LayerGroupHeader({
  group,
  depth,
  selected = false,
  moveGroupIds,
  anyMovedGroupHasParent,
  allMovedGroupsHaveParent,
  onSelect,
  onGroupsMoved,
  isDropTarget,
  moveability,
  sortability,
  moveTargets,
  addDataGroupSources,
  rename,
}: LayerGroupHeaderProps) {
  const { i18n, t } = useTranslation();
  const removeLayerGroup = useAppStore((s) => s.removeLayerGroup);
  const setLayerGroupVisibility = useAppStore((s) => s.setLayerGroupVisibility);
  const setLayerGroupOpacity = useAppStore((s) => s.setLayerGroupOpacity);
  const toggleLayerGroupCollapsed = useAppStore((s) => s.toggleLayerGroupCollapsed);
  const moveLayerGroupToGroup = useAppStore((s) => s.moveLayerGroupToGroup);
  const moveLayerGroupsToGroup = useAppStore((s) => s.moveLayerGroupsToGroup);
  const reorderLayerGroup = useAppStore((s) => s.reorderLayerGroup);
  const sortLayerGroup = useAppStore((s) => s.sortLayerGroup);
  const movingIds = moveGroupIds && moveGroupIds.length > 0 ? moveGroupIds : [group.id];
  const isMultiMove = movingIds.length > 1;
  const canRemoveFromParent = anyMovedGroupHasParent ?? Boolean(group.parentId);
  const isTargetDisabled = (targetId: string) =>
    allMovedGroupsHaveParent ? allMovedGroupsHaveParent(targetId) : group.parentId === targetId;
  const {
    editingGroupId,
    editingGroupName,
    setEditingGroupName,
    beginGroupRename,
    commitGroupRename,
    cancelGroupRename,
  } = rename;
  const [compactLayerList] = useCompactLayerList();
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  return (
    <div
      data-group-header=""
      data-testid="layer-group-header"
      data-group-name={group.name}
      data-group-id={group.id}
      data-selected={selected ? "true" : undefined}
      // Its level in the layer list's hierarchy; the expanded state is on
      // the collapse toggle, and the selected state is exposed via
      // `aria-pressed` on the focusable group title button.
      role="listitem"
      aria-level={depth + 1}
      onClick={(e) => onSelect?.(e, group.id)}
      onContextMenu={(e) => {
        if (e.defaultPrevented) return;
        if (!shouldSuppressNativeContextMenu(e.target, window.getSelection())) return;
        e.preventDefault();
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        setActionsMenuOpen(true);
      }}
      className={`w-full min-w-0 max-w-full rounded-md border transition-colors ${
        compactLayerList ? "px-2 py-0.5" : "p-2"
      } ${
        isDropTarget
          ? "border-primary bg-primary/10"
          : selected
            ? "border-primary bg-primary/10 ring-1 ring-primary/30"
            : "border-border bg-muted/30 hover:border-muted-foreground/40"
      }`}
      style={{
        marginInlineStart: `${depth}rem`,
        width: `calc(100% - ${depth}rem)`,
      }}
    >
      <div className="flex min-w-0 items-center gap-1">
        <button
          type="button"
          className="rounded p-0.5 text-muted-foreground hover:bg-muted"
          title={group.collapsed ? t("layers.expandGroup") : t("layers.collapseGroup")}
          aria-label={group.collapsed ? t("layers.expandGroup") : t("layers.collapseGroup")}
          aria-expanded={!group.collapsed}
          onClick={(e) => {
            e.stopPropagation();
            toggleLayerGroupCollapsed(group.id);
          }}
        >
          {group.collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5" />
          )}
        </button>
        <button
          type="button"
          className="rounded p-0.5 hover:bg-muted"
          title={group.visible ? t("layers.hideGroup") : t("layers.showGroup")}
          aria-label={group.visible ? t("layers.hideGroup") : t("layers.showGroup")}
          onClick={(e) => {
            e.stopPropagation();
            setLayerGroupVisibility(group.id, !group.visible);
          }}
        >
          {group.visible ? (
            <Eye className="h-3.5 w-3.5" />
          ) : (
            <EyeOff className="h-3.5 w-3.5 text-muted-foreground" />
          )}
        </button>
        {group.collapsed ? (
          <Folder className="h-3.5 w-3.5 text-muted-foreground" />
        ) : (
          <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        {editingGroupId === group.id ? (
          <input
            autoFocus
            type="text"
            className="flex-1 min-w-0 rounded border border-input bg-background px-1 py-0.5 text-sm font-semibold outline-none focus:ring-1 focus:ring-ring"
            value={editingGroupName}
            aria-label={t("layers.renameNamed", { name: group.name })}
            onChange={(e) => setEditingGroupName(e.target.value)}
            onClick={(e: ReactMouseEvent) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={commitGroupRename}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitGroupRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelGroupRename();
              }
            }}
          />
        ) : (
          <button
            type="button"
            aria-pressed={selected}
            className="min-w-0 flex-1 truncate text-start text-sm font-semibold focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-sm"
            title={`${group.name}\n${t("layers.doubleClickToRename")}`}
            onClick={(e: ReactMouseEvent<HTMLButtonElement>) => {
              e.stopPropagation();
              onSelect?.(e, group.id);
            }}
            onDoubleClick={(e: ReactMouseEvent<HTMLButtonElement>) => {
              e.stopPropagation();
              beginGroupRename(group);
            }}
          >
            {group.name}
          </button>
        )}
        <DropdownMenu open={actionsMenuOpen} onOpenChange={setActionsMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              title={t("layers.groupActions")}
              aria-label={t("layers.groupActions")}
              onClick={(e: ReactMouseEvent) => e.stopPropagation()}
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e: ReactMouseEvent) => e.stopPropagation()}>
            <DropdownMenuItem
              onSelect={(e: Event) => {
                e.preventDefault();
                beginGroupRename(group);
              }}
            >
              <Pencil className="me-2 h-3.5 w-3.5" />
              {t("layers.renameGroup")}
            </DropdownMenuItem>
            {addDataGroupSources.length > 0 && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <FolderPlus className="h-3.5 w-3.5" />
                  {t("layers.addDataToGroup")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent onClick={(e: ReactMouseEvent) => e.stopPropagation()}>
                  {addDataGroupSources.map((entry) => (
                    <DropdownMenuItem
                      key={entry.id}
                      onSelect={() => openAddData(entry.id, { groupId: group.id })}
                    >
                      {t(entry.labelKey)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {moveTargets.length > 0 && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Folder className="h-3.5 w-3.5" />
                  {isMultiMove
                    ? t("layers.moveSelectedGroupsToGroup", { count: movingIds.length })
                    : t("layers.moveToGroup")}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent onClick={(e: ReactMouseEvent) => e.stopPropagation()}>
                  {moveTargets.map((target) => (
                    <DropdownMenuItem
                      key={target.id}
                      disabled={isTargetDisabled(target.id)}
                      onSelect={() => {
                        if (isMultiMove) {
                          moveLayerGroupsToGroup(movingIds, target.id);
                          onGroupsMoved?.();
                        } else {
                          moveLayerGroupToGroup(group.id, target.id);
                        }
                      }}
                    >
                      {target.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            {canRemoveFromParent && (
              <DropdownMenuItem
                onSelect={() => {
                  if (isMultiMove) {
                    moveLayerGroupsToGroup(movingIds, null);
                    onGroupsMoved?.();
                  } else {
                    moveLayerGroupToGroup(group.id, null);
                  }
                }}
              >
                <FolderMinus className="me-2 h-3.5 w-3.5" />
                {isMultiMove
                  ? t("layers.removeSelectedGroupsFromGroup", { count: movingIds.length })
                  : t("layers.removeFromGroup")}
              </DropdownMenuItem>
            )}
            {/* Action items below omit preventDefault so Radix dismisses the
                menu on select; only the rename item above keeps it, so the
                menu's close does not race its input autofocus. */}
            <DropdownMenuItem
              disabled={!moveability?.up}
              onSelect={() => {
                reorderLayerGroup(group.id, "up");
              }}
            >
              <ChevronUp className="me-2 h-3.5 w-3.5" />
              {t("layers.moveGroupUp")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!moveability?.down}
              onSelect={() => {
                reorderLayerGroup(group.id, "down");
              }}
            >
              <ChevronDown className="me-2 h-3.5 w-3.5" />
              {t("layers.moveGroupDown")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!sortability?.asc}
              onSelect={() => {
                sortLayerGroup(group.id, "asc", i18n.language);
              }}
            >
              <ArrowDownAZ className="me-2 h-3.5 w-3.5" />
              {t("layers.sortGroupAscending")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!sortability?.desc}
              onSelect={() => {
                sortLayerGroup(group.id, "desc", i18n.language);
              }}
            >
              <ArrowDownZA className="me-2 h-3.5 w-3.5" />
              {t("layers.sortGroupDescending")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                removeLayerGroup(group.id);
              }}
            >
              <FolderMinus className="me-2 h-3.5 w-3.5" />
              {t("layers.ungroupKeepLayers")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-destructive"
              onSelect={() => {
                removeLayerGroup(group.id, { removeChildren: true });
              }}
            >
              <Trash2 className="me-2 h-3.5 w-3.5" />
              {t("layers.deleteGroupAndLayers")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {!group.collapsed && !compactLayerList && (
        <LayerOpacitySlider
          label={t("layers.groupOpacity")}
          ariaLabel={t("layers.groupOpacityAria", { name: group.name })}
          value={group.opacity}
          onChange={(v) => setLayerGroupOpacity(group.id, v)}
        />
      )}
    </div>
  );
}
