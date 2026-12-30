import { useAppStore, useLayersWhen, type ProviderJobProgress } from "@geolibre/core";
import {
  getProcessingProvidersSnapshot,
  providerToolKey,
  subscribeProcessingProviders,
  type ProviderToolEntry,
} from "@geolibre/plugins/processing-provider-registry";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  ScrollArea,
  cn,
} from "@geolibre/ui";
import { Loader2, Play, Square } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { useTranslation } from "react-i18next";
import { ProviderRunRefused, runProviderTool } from "../../lib/processing/run-provider-tool";
import { buildToolDefaultParameters } from "../../lib/processing-tool-defaults";
import { ParameterField } from "./ParameterField";

/**
 * Runs tools contributed by runtime processing providers (plugins, sidecar
 * adapters such as QGIS `qgis_process`). One generic dialog for every provider:
 * the typed descriptor drives the form, the provider runs the job, and the
 * shared `runProviderTool` helper handles approval, provenance and the result
 * layer, so a provider tool is recorded exactly like a built-in one.
 */
export function ProviderToolsDialog(): ReactElement {
  const { t } = useTranslation();
  const openKey = useAppStore((s) => s.ui.providerToolOpen);
  const setProviderToolOpen = useAppStore((s) => s.setProviderToolOpen);
  const open = openKey !== null;
  const layers = useLayersWhen(open);
  const snapshot = useSyncExternalStore(
    subscribeProcessingProviders,
    getProcessingProvidersSnapshot,
  );
  const tools = useMemo<ProviderToolEntry[]>(
    () =>
      snapshot.entries.flatMap(({ provider }) =>
        provider.tools.map((tool) => ({
          provider,
          tool,
          key: providerToolKey(provider.id, tool.id),
        })),
      ),
    [snapshot.entries],
  );

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProviderJobProgress | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const cancelRef = useRef<(() => void) | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Read through a ref when seeding defaults: a layer change (including the
  // output a run just added) must not reset the form or wipe the log.
  const layersRef = useRef(layers);
  layersRef.current = layers;

  // Resolve the selection: the requested key, else the first tool.
  const selected: ProviderToolEntry | undefined = useMemo(() => {
    const key = selectedKey ?? (openKey && openKey !== "" ? openKey : null);
    return tools.find((entry) => entry.key === key) ?? tools[0];
  }, [tools, selectedKey, openKey]);

  useEffect(() => {
    if (!open) return;
    if (openKey) setSelectedKey(openKey);
  }, [open, openKey]);

  // Seed defaults whenever the selected tool changes.
  useEffect(() => {
    if (!selected) return;
    setParams(
      buildToolDefaultParameters(
        { parameters: selected.tool.parameters },
        { layers: layersRef.current },
      ),
    );
    setLog([]);
    setProgress(null);
  }, [selected]);

  const groups = useMemo(() => {
    const byProvider = new Map<string, { name: string; tools: ProviderToolEntry[] }>();
    for (const entry of tools) {
      let group = byProvider.get(entry.provider.id);
      if (!group) {
        group = { name: entry.provider.name, tools: [] };
        byProvider.set(entry.provider.id, group);
      }
      group.tools.push(entry);
    }
    return [...byProvider.entries()];
  }, [tools]);

  const layerOptions = useMemo(() => layers.map((l) => ({ id: l.id, name: l.name })), [layers]);

  const fieldOptions = useCallback(
    (sourceParamId: string | undefined): string[] => {
      const layerId = params[sourceParamId ?? "layer"];
      const layer = typeof layerId === "string" ? layers.find((l) => l.id === layerId) : undefined;
      const first = layer?.geojson?.features?.[0]?.properties;
      return first ? Object.keys(first) : [];
    },
    [layers, params],
  );

  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
    cancelRef.current?.();
  }, []);

  const handleRun = useCallback(async () => {
    if (!selected || running) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setLog([]);
    setProgress({ phase: "queued" });
    const append = (message: string) => setLog((prev) => [...prev, message]);
    try {
      const outcome = await runProviderTool({
        providerId: selected.provider.id,
        toolId: selected.tool.id,
        parameters: params,
        actor: "user",
        signal: controller.signal,
        confirm: (rationale) =>
          Promise.resolve(
            window.confirm(t("processing.providerTools.confirmRun", { tool: rationale })),
          ),
        onProgress: setProgress,
        onLog: append,
        onStarted: (cancel) => {
          cancelRef.current = cancel;
        },
      });
      append(
        t("processing.providerTools.done", {
          count: outcome.layerIds.length,
          engine: outcome.result.provenance.engine.id,
          version: outcome.result.provenance.engine.version ?? "",
        }),
      );
      for (const line of outcome.result.diagnostics) append(line);
    } catch (error) {
      if (controller.signal.aborted) {
        append(t("processing.providerTools.cancelled"));
      } else if (error instanceof ProviderRunRefused) {
        append(t(`processing.providerTools.refused.${error.reason}`));
      } else {
        append(
          t("processing.providerTools.failed", {
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      setRunning(false);
      cancelRef.current = null;
      abortRef.current = null;
    }
  }, [selected, running, params, t]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next: boolean) => {
        if (!next) {
          handleCancel();
          setProviderToolOpen(null);
        }
      }}
    >
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("processing.providerTools.title")}</DialogTitle>
          <DialogDescription>{t("processing.providerTools.description")}</DialogDescription>
        </DialogHeader>

        {tools.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("processing.providerTools.empty")}</p>
        ) : (
          <div className="flex gap-4">
            <ScrollArea className="h-[22rem] w-52 shrink-0 rounded-md border">
              <div className="p-1">
                {groups.map(([providerId, group]) => (
                  <div key={providerId} className="mb-1">
                    <div className="px-2 py-1 text-xs font-medium text-muted-foreground">
                      {group.name}
                    </div>
                    {group.tools.map((entry) => (
                      <button
                        key={entry.key}
                        type="button"
                        onClick={() => setSelectedKey(entry.key)}
                        className={cn(
                          "w-full rounded-md px-2 py-1.5 text-start text-sm transition-colors hover:bg-accent",
                          selected?.key === entry.key &&
                            "bg-accent font-medium text-accent-foreground",
                        )}
                      >
                        {entry.tool.name}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </ScrollArea>

            {selected && (
              <div className="flex min-w-0 flex-1 flex-col gap-3">
                {selected.tool.description && (
                  <p className="text-sm text-muted-foreground">{selected.tool.description}</p>
                )}
                <p className="text-xs text-muted-foreground">
                  {t("processing.providerTools.engine", {
                    engine: selected.provider.engine.id,
                    version:
                      selected.provider.engine.version ??
                      t("processing.providerTools.unknownVersion"),
                  })}
                  {selected.tool.unitPolicy ? ` · ${selected.tool.unitPolicy}` : ""}
                </p>

                <div className="flex flex-col gap-3">
                  {selected.tool.parameters.map((param) => (
                    <ParameterField
                      key={param.id}
                      param={param}
                      value={params[param.id]}
                      layerOptions={layerOptions}
                      fieldOptions={
                        param.type === "field" ? fieldOptions(param.fieldSource) : undefined
                      }
                      onChange={(value) => setParams((prev) => ({ ...prev, [param.id]: value }))}
                    />
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <Button size="sm" onClick={() => void handleRun()} disabled={running}>
                    {running ? (
                      <Loader2 className="me-1 h-4 w-4 animate-spin" />
                    ) : (
                      <Play className="me-1 h-4 w-4" />
                    )}
                    {t("processing.providerTools.run")}
                  </Button>
                  {running && selected.tool.supportsCancel !== false && (
                    <Button size="sm" variant="outline" onClick={handleCancel}>
                      <Square className="me-1 h-4 w-4" />
                      {t("processing.providerTools.cancel")}
                    </Button>
                  )}
                  {progress && (
                    <span className="text-xs text-muted-foreground">
                      {t(`processing.providerTools.phase.${progress.phase}`)}
                      {progress.percent !== undefined ? ` ${Math.round(progress.percent)}%` : ""}
                      {progress.message ? ` · ${progress.message}` : ""}
                    </span>
                  )}
                </div>

                {log.length > 0 && (
                  <ScrollArea className="h-28 rounded-md border bg-muted/30 p-2">
                    <pre className="whitespace-pre-wrap text-xs">{log.join("\n")}</pre>
                  </ScrollArea>
                )}
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
