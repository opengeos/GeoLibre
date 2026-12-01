import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  createElement,
  Info,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide";
import { previewI18n } from "./preview-i18n";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.status");

export interface StatusFailureEntry {
  source: string;
  message: string;
  count: number;
}

export interface AuthoringNotice {
  kind: "saved" | "error";
  message: string;
}

export interface StatusBannerState {
  loading: string;
  blockedOrigins: readonly string[];
  failures: readonly StatusFailureEntry[];
  notices: readonly string[];
  detailsExpanded: boolean;
  noticesDismissed: boolean;
  canRetry: boolean;
  staleConflict?: string;
  authoringNotice?: AuthoringNotice | null;
}

export interface StatusBannerHandlers {
  onReviewConnections(): void;
  onRetry(): void;
  onToggleDetails(): void;
  onDismissNotices(): void;
  onReloadProject?(): void;
  onDismissAuthoringNotice?(): void;
}

/** Whether the status banner currently has anything to display. */
export function hasVisibleStatus(state: StatusBannerState): boolean {
  return Boolean(
    state.loading ||
    state.staleConflict ||
    state.authoringNotice ||
    state.blockedOrigins.length > 0 ||
    state.failures.length > 0 ||
    (!state.noticesDismissed && state.notices.length > 0),
  );
}

/** Build a concise announcement for the persistent live region when status changes. */
export function formatStatusAnnouncement(state: StatusBannerState): string {
  const parts: string[] = [];
  if (state.loading) parts.push(state.loading);
  if (state.staleConflict) parts.push(state.staleConflict);
  if (state.authoringNotice) parts.push(state.authoringNotice.message);
  if (state.blockedOrigins.length > 0) {
    parts.push(t("blockedSummary", { count: state.blockedOrigins.length }));
  }
  if (state.failures.length > 0) {
    parts.push(t("failuresSummary", { count: state.failures.length }));
  }
  if (!state.noticesDismissed && state.notices.length > 0) {
    parts.push(t("notesSummary", { count: state.notices.length }));
  }
  return parts.join(" ");
}

/** Render the structured status, recovery, and notice UI into `container`. */
export function renderStatusBanner(
  container: HTMLElement,
  state: StatusBannerState,
  handlers: StatusBannerHandlers,
): void {
  container.replaceChildren();
  container.setAttribute("aria-label", t("regionLabel"));

  const visible = hasVisibleStatus(state);
  container.hidden = !visible;
  if (!visible) return;

  const stack = document.createElement("div");
  stack.className = "status-stack";

  if (state.loading) {
    const row = document.createElement("div");
    row.className = "status-bar status-bar-loading";
    const spinner = document.createElement("span");
    spinner.className = "status-spinner";
    spinner.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.className = "status-text";
    text.textContent = state.loading;
    row.append(spinner, text);
    stack.append(row);
  }

  if (state.staleConflict) {
    const row = document.createElement("div");
    row.className = "status-bar status-bar-stale";

    const icon = createElement(AlertTriangle, {
      width: 15,
      height: 15,
      class: "status-icon",
      "aria-hidden": "true",
    });
    const text = document.createElement("span");
    text.className = "status-text";
    text.textContent = state.staleConflict;
    row.append(icon, text);

    if (handlers.onReloadProject) {
      const reloadBtn = document.createElement("button");
      reloadBtn.type = "button";
      reloadBtn.className = "status-action-btn status-action-primary";
      reloadBtn.dataset.statusAction = "reload-project";
      reloadBtn.append(
        createElement(RefreshCw, { width: 12, height: 12, "aria-hidden": "true" }),
        document.createTextNode(t("reloadProject")),
      );
      reloadBtn.addEventListener("click", () => handlers.onReloadProject?.());
      row.append(reloadBtn);
    }

    stack.append(row);
  }

  if (state.authoringNotice) {
    const row = document.createElement("div");
    row.className =
      state.authoringNotice.kind === "saved"
        ? "status-bar status-bar-saved"
        : "status-bar status-bar-error";

    const icon = createElement(
      state.authoringNotice.kind === "saved" ? CheckCircle2 : AlertTriangle,
      {
        width: 15,
        height: 15,
        class: "status-icon",
        "aria-hidden": "true",
      },
    );
    const text = document.createElement("span");
    text.className = "status-text";
    text.textContent = state.authoringNotice.message;
    row.append(icon, text);

    if (handlers.onDismissAuthoringNotice) {
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "preview-icon-btn";
      dismissBtn.dataset.statusAction = "dismiss-authoring";
      dismissBtn.setAttribute("aria-label", t("dismissNotice"));
      dismissBtn.title = t("dismissNotice");
      dismissBtn.append(createElement(X, { width: 14, height: 14, "aria-hidden": "true" }));
      dismissBtn.addEventListener("click", () => handlers.onDismissAuthoringNotice?.());
      row.append(dismissBtn);
    }

    stack.append(row);
  }

  if (state.blockedOrigins.length > 0) {
    const row = document.createElement("div");
    row.className = "status-bar status-bar-blocked";

    const icon = createElement(ShieldAlert, {
      width: 15,
      height: 15,
      class: "status-icon",
      "aria-hidden": "true",
    });
    const text = document.createElement("span");
    text.className = "status-text";
    text.textContent = t("blockedSummary", { count: state.blockedOrigins.length });

    const reviewBtn = document.createElement("button");
    reviewBtn.type = "button";
    reviewBtn.className = "status-action-btn status-action-primary";
    reviewBtn.dataset.statusAction = "review-connections";
    reviewBtn.textContent = t("reviewConnections");
    reviewBtn.addEventListener("click", () => handlers.onReviewConnections());

    row.append(icon, text, reviewBtn);
    stack.append(row);
  }

  const showNotices = !state.noticesDismissed && state.notices.length > 0;
  const hasIssuesOrNotes = state.failures.length > 0 || showNotices;

  if (hasIssuesOrNotes) {
    const card = document.createElement("div");
    card.className =
      state.failures.length > 0 ? "status-bar status-bar-error" : "status-bar status-bar-info";

    const header = document.createElement("div");
    header.className = "status-summary-row";

    const icon = createElement(state.failures.length > 0 ? AlertTriangle : Info, {
      width: 15,
      height: 15,
      class: "status-icon",
      "aria-hidden": "true",
    });

    const summary = document.createElement("span");
    summary.className = "status-text";
    const summaryParts: string[] = [];
    if (state.failures.length > 0) {
      summaryParts.push(t("failuresSummary", { count: state.failures.length }));
    }
    if (showNotices) {
      summaryParts.push(t("notesSummary", { count: state.notices.length }));
    }
    summary.textContent = summaryParts.join(" · ");

    const actions = document.createElement("div");
    actions.className = "status-actions";

    if (state.failures.length > 0 && state.canRetry) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "status-action-btn";
      retryBtn.dataset.statusAction = "retry";
      retryBtn.append(
        createElement(RefreshCw, { width: 12, height: 12, "aria-hidden": "true" }),
        document.createTextNode(t("retry")),
      );
      retryBtn.addEventListener("click", () => handlers.onRetry());
      actions.append(retryBtn);
    }

    const detailsBtn = document.createElement("button");
    detailsBtn.type = "button";
    detailsBtn.className = "preview-icon-btn status-toggle-btn";
    detailsBtn.dataset.statusAction = "toggle-details";
    detailsBtn.setAttribute("aria-expanded", String(state.detailsExpanded));
    detailsBtn.setAttribute(
      "aria-label",
      state.detailsExpanded ? t("hideDetails") : t("showDetails"),
    );
    detailsBtn.title = state.detailsExpanded ? t("hideDetails") : t("showDetails");
    detailsBtn.append(
      createElement(state.detailsExpanded ? ChevronDown : ChevronUp, {
        width: 14,
        height: 14,
        "aria-hidden": "true",
      }),
    );
    detailsBtn.addEventListener("click", () => handlers.onToggleDetails());
    actions.append(detailsBtn);

    if (showNotices) {
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "preview-icon-btn";
      dismissBtn.dataset.statusAction = "dismiss";
      dismissBtn.setAttribute("aria-label", t("dismiss"));
      dismissBtn.title = t("dismiss");
      dismissBtn.append(createElement(X, { width: 14, height: 14, "aria-hidden": "true" }));
      dismissBtn.addEventListener("click", () => handlers.onDismissNotices());
      actions.append(dismissBtn);
    }

    header.append(icon, summary, actions);
    card.append(header);

    if (state.detailsExpanded) {
      const details = document.createElement("div");
      details.className = "status-details";

      if (state.failures.length > 0) {
        const failureList = document.createElement("ul");
        failureList.className = "status-detail-list status-failure-list";
        for (const failure of state.failures) {
          const li = document.createElement("li");
          li.className = "status-detail-item";

          const source = document.createElement("strong");
          source.className = "status-failure-source";
          source.textContent = `${failure.source}: `;

          const msg = document.createElement("span");
          msg.textContent = failure.message;

          li.append(source, msg);
          if (failure.count > 1) {
            const badge = document.createElement("span");
            badge.className = "status-count-badge";
            badge.textContent = t("failureCount", { count: failure.count });
            li.append(badge);
          }
          failureList.append(li);
        }
        details.append(failureList);
      }

      if (showNotices) {
        const noticeList = document.createElement("ul");
        noticeList.className = "status-detail-list status-notice-list";
        for (const notice of state.notices) {
          const li = document.createElement("li");
          li.className = "status-detail-item";
          li.textContent = notice;
          noticeList.append(li);
        }
        details.append(noticeList);
      }

      card.append(details);
    }

    stack.append(card);
  }

  container.append(stack);
}
