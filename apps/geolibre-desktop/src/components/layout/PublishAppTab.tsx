import { parseProject } from "@geolibre/core";
import { Button, Input, Label, Select } from "@geolibre/ui";
import { Check, Copy, Download, Eye, EyeOff, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  buildPublishedAppSpec,
  buildStandaloneAppHtml,
  listOfflineUnsupportedLayers,
  sanitizePublishedShareUrl,
  type PublishedAppLayout,
  type PublishedAppTheme,
} from "../../lib/app-publisher";
import { saveBinaryFileWithFallback } from "../../lib/tauri-io";

interface PublishAppTabProps {
  initialTitle: string;
  initialShareUrl?: string;
  getProject: (
    title: string,
  ) => Promise<{ content: string; filename: string; redactedCount?: number }>;
  onClose: () => void;
}

/**
 * Standalone HTML App Publisher tab mounted inside `ShareProjectDialog`.
 * Works both offline (self-contained interactive SVG map HTML) and with an
 * optional hosted `shareUrl`.
 */
export function PublishAppTab({
  initialTitle,
  initialShareUrl = "",
  getProject,
  onClose,
}: PublishAppTabProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(initialTitle || "GeoLibre Map App");
  const [subtitle, setSubtitle] = useState("");
  const [layout, setLayout] = useState<PublishedAppLayout>("sidebar");
  const [theme, setTheme] = useState<PublishedAppTheme>("system");
  const [allowLayerToggle, setAllowLayerToggle] = useState(true);
  const [showLegend, setShowLegend] = useState(true);
  const [allowExport, setAllowExport] = useState(false);
  const [shareUrl, setShareUrl] = useState(initialShareUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [unsupportedNames, setUnsupportedNames] = useState<string[]>([]);
  const [redactedCount, setRedactedCount] = useState<number>(0);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const previewSeqRef = useRef(0);
  const buildsInFlightRef = useRef(0);

  const beginBuild = () => {
    buildsInFlightRef.current += 1;
    setBusy(true);
    setError(null);
  };

  const endBuild = () => {
    buildsInFlightRef.current = Math.max(0, buildsInFlightRef.current - 1);
    if (buildsInFlightRef.current === 0) {
      setBusy(false);
    }
  };

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialShareUrl) setShareUrl(initialShareUrl);
  }, [initialShareUrl]);

  // Invalidate stale preview (and cancel any in-flight preview build) whenever
  // publishing options change so the preview never disagrees with Download/Copy.
  useEffect(() => {
    previewSeqRef.current += 1;
    setPreviewHtml(null);
  }, [title, subtitle, layout, theme, allowLayerToggle, showLegend, allowExport, shareUrl]);

  const buildHtml = async (): Promise<{ html: string; filename: string }> => {
    const trimmedShareUrl = shareUrl.trim();
    if (trimmedShareUrl && !sanitizePublishedShareUrl(trimmedShareUrl)) {
      throw new Error(t("share.publishApp.invalidShareUrl"));
    }
    const effectiveTitle = title.trim() || "GeoLibre Map App";
    const { content, redactedCount: stripped = 0 } = await getProject(effectiveTitle);
    setRedactedCount(stripped);
    const project = parseProject(content);
    const unsupported = !trimmedShareUrl ? listOfflineUnsupportedLayers(project) : [];
    setUnsupportedNames(unsupported.map((l) => l.name));
    const spec = buildPublishedAppSpec(project, {
      title: effectiveTitle,
      subtitle,
      layout,
      theme,
      allowLayerToggle,
      showLegend,
      allowExport,
      ...(trimmedShareUrl ? { shareUrl: trimmedShareUrl } : {}),
    });
    const html = buildStandaloneAppHtml(spec);
    const safeSlug =
      effectiveTitle.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "geolibre-app";
    return { html, filename: `${safeSlug}.html` };
  };

  const handleTogglePreview = async () => {
    if (previewHtml) {
      previewSeqRef.current += 1;
      setPreviewHtml(null);
      return;
    }
    const seq = ++previewSeqRef.current;
    beginBuild();
    try {
      const { html } = await buildHtml();
      if (previewSeqRef.current === seq) {
        setPreviewHtml(html);
      }
    } catch (err) {
      if (previewSeqRef.current === seq) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      endBuild();
    }
  };

  const handleDownload = async () => {
    beginBuild();
    try {
      const { html, filename } = await buildHtml();
      const bytes = new TextEncoder().encode(html);
      await saveBinaryFileWithFallback(bytes, {
        defaultName: filename,
        mimeType: "text/html",
        filters: [{ name: "HTML", extensions: ["html"] }],
        browserTypes: [{ description: "HTML", accept: { "text/html": [".html"] } }],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      endBuild();
    }
  };

  const handleCopyHtml = async () => {
    beginBuild();
    try {
      const { html } = await buildHtml();
      await navigator.clipboard.writeText(html);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      endBuild();
    }
  };

  return (
    <div className="space-y-3" data-testid="publish-app-tab">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="publish-app-title">{t("share.publishApp.title")}</Label>
          <Input
            id="publish-app-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("share.publishApp.titlePlaceholder")}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="publish-app-subtitle">{t("share.publishApp.subtitle")}</Label>
          <Input
            id="publish-app-subtitle"
            value={subtitle}
            onChange={(e) => setSubtitle(e.target.value)}
            placeholder={t("share.publishApp.subtitlePlaceholder")}
          />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="publish-app-layout">{t("share.publishApp.layout")}</Label>
          <Select
            id="publish-app-layout"
            value={layout}
            onChange={(e) => setLayout(e.target.value as PublishedAppLayout)}
          >
            <option value="sidebar">{t("share.publishApp.layoutSidebar")}</option>
            <option value="split">{t("share.publishApp.layoutSplit")}</option>
            <option value="story-dashboard">{t("share.publishApp.layoutStoryDashboard")}</option>
            <option value="kiosk">{t("share.publishApp.layoutKiosk")}</option>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="publish-app-theme">{t("share.publishApp.theme")}</Label>
          <Select
            id="publish-app-theme"
            value={theme}
            onChange={(e) => setTheme(e.target.value as PublishedAppTheme)}
          >
            <option value="system">{t("share.publishApp.themeSystem")}</option>
            <option value="light">{t("share.publishApp.themeLight")}</option>
            <option value="dark">{t("share.publishApp.themeDark")}</option>
          </Select>
        </div>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="publish-app-share-url">{t("share.publishApp.shareUrlOptional")}</Label>
        <Input
          id="publish-app-share-url"
          value={shareUrl}
          onChange={(e) => setShareUrl(e.target.value)}
          placeholder={t("share.publishApp.shareUrlPlaceholder")}
        />
        <p className="text-xs text-muted-foreground">{t("share.publishApp.offlineFallbackHint")}</p>
      </div>

      <div className="flex flex-wrap gap-4 text-xs">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={allowLayerToggle}
            onChange={(e) => setAllowLayerToggle(e.target.checked)}
          />
          {t("share.publishApp.allowLayerToggle")}
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={showLegend}
            onChange={(e) => setShowLegend(e.target.checked)}
          />
          {t("share.publishApp.showLegend")}
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={allowExport}
            onChange={(e) => setAllowExport(e.target.checked)}
          />
          {t("share.publishApp.allowExport")}
        </label>
      </div>

      {!shareUrl.trim() && (
        <p className="text-[11px] text-muted-foreground">
          {t("share.publishApp.offlineDataNotice")}
        </p>
      )}

      {redactedCount > 0 && (
        <p className="text-[11px] text-muted-foreground">
          {t("share.publishApp.redactedNotice", { count: redactedCount })}
        </p>
      )}

      {!shareUrl.trim() && unsupportedNames.length > 0 && (
        <p
          role="status"
          className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-200"
        >
          {t("share.publishApp.unsupportedLayersWarning", {
            count: unsupportedNames.length,
            names: unsupportedNames.slice(0, 3).join(", "),
          })}
        </p>
      )}

      {previewHtml && (
        <div className="space-y-1">
          <div className="overflow-hidden rounded-md border">
            <iframe
              title={t("share.publishApp.previewTitle")}
              srcDoc={previewHtml}
              sandbox="allow-scripts"
              className="h-64 w-full border-0"
            />
          </div>
          {!shareUrl.trim() && (
            <p className="text-[11px] text-muted-foreground">
              {t("share.publishApp.previewStaticHint")}
            </p>
          )}
        </div>
      )}

      {error && (
        <p role="alert" className="rounded-md bg-destructive/10 p-2 text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void handleTogglePreview()}
        >
          {previewHtml ? (
            <EyeOff className="me-1.5 h-3.5 w-3.5" />
          ) : (
            <Eye className="me-1.5 h-3.5 w-3.5" />
          )}
          {previewHtml ? t("share.publishApp.hidePreview") : t("share.publishApp.preview")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void handleCopyHtml()}
        >
          {copied ? (
            <Check className="me-1.5 h-3.5 w-3.5" />
          ) : (
            <Copy className="me-1.5 h-3.5 w-3.5" />
          )}
          {copied ? t("share.publishApp.copied") : t("share.publishApp.copyHtml")}
        </Button>
        <Button type="button" size="sm" disabled={busy} onClick={() => void handleDownload()}>
          {busy ? (
            <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="me-1.5 h-3.5 w-3.5" />
          )}
          {t("share.publishApp.downloadHtml")}
        </Button>
      </div>
    </div>
  );
}
