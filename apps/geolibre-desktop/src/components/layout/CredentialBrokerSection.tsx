import { Button, Input } from "@geolibre/ui";
import { Check, Copy, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  BrokerUnsupportedError,
  createBrokerCredential,
  listBrokerCredentials,
  readDeploymentBrokerRoutes,
  revokeBrokerCredential,
  type BrokerAuthType,
  type BrokerCredential,
} from "../../lib/credential-broker";
import { resolveShareRequestToken, useShareOAuthStore } from "../../lib/share-oauth";

interface CredentialBrokerSectionProps {
  shareHost: string;
  shareToken: string;
  shareUsable: boolean;
}

export function CredentialBrokerSection({
  shareHost,
  shareToken,
  shareUsable,
}: CredentialBrokerSectionProps) {
  const { t } = useTranslation();
  const oauthIssuer = useShareOAuthStore((s) => s.issuer);
  const deploymentRoutes = useMemo(() => readDeploymentBrokerRoutes(), []);

  const [credentials, setCredentials] = useState<BrokerCredential[]>([]);
  const [loading, setLoading] = useState(false);
  const [unsupportedHost, setUnsupportedHost] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const loadRequestIdRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const authContextKey = `${String(shareUsable)}:${oauthIssuer ?? ""}:${shareToken}`;
  const authContextRef = useRef(authContextKey);
  authContextRef.current = authContextKey;

  const [name, setName] = useState("");
  const [upstreamBaseUrl, setUpstreamBaseUrl] = useState("");
  const [authType, setAuthType] = useState<BrokerAuthType>("header");
  const [authName, setAuthName] = useState("Authorization");
  const [authPrefix, setAuthPrefix] = useState("Bearer ");
  const [secret, setSecret] = useState("");
  const [allowedOrigins, setAllowedOrigins] = useState("https://web.geolibre.app");
  const [rateLimitPerMinute, setRateLimitPerMinute] = useState("120");
  const [monthlyCap, setMonthlyCap] = useState("50000");

  const hasAuth = oauthIssuer !== null || shareToken.trim().length > 0;

  const loadCredentials = useCallback(async () => {
    const requestId = ++loadRequestIdRef.current;
    if (!shareUsable || !hasAuth) {
      setCredentials([]);
      setUnsupportedHost(null);
      setError(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    setUnsupportedHost(null);
    try {
      const token = await resolveShareRequestToken(shareToken);
      if (loadRequestIdRef.current !== requestId) return;
      if (!token) {
        setCredentials([]);
        return;
      }
      const list = await listBrokerCredentials({ token });
      if (loadRequestIdRef.current !== requestId) return;
      setCredentials(list);
    } catch (err) {
      if (loadRequestIdRef.current !== requestId) return;
      if (err instanceof BrokerUnsupportedError) {
        setUnsupportedHost(err.host);
      } else {
        setError(err instanceof Error ? err.message : t("settings.env.broker.loadError"));
      }
    } finally {
      if (loadRequestIdRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [hasAuth, shareToken, shareUsable, t]);

  useEffect(() => {
    void loadCredentials();
    return () => {
      loadRequestIdRef.current += 1;
    };
  }, [loadCredentials]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const copyText = async (id: string, text: string) => {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopiedId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedId((prev) => (prev === id ? null : prev));
    }, 2000);
  };

  const handleCreate = async () => {
    const startedAuth = authContextRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const token = await resolveShareRequestToken(shareToken);
      if (authContextRef.current !== startedAuth) return;
      if (!token) throw new Error(t("settings.env.broker.signInRequired"));
      const created = await createBrokerCredential({
        token,
        input: {
          name: name.trim(),
          upstreamBaseUrl: upstreamBaseUrl.trim(),
          authType,
          authName: authName.trim(),
          authPrefix,
          credential: secret,
          allowedOrigins: allowedOrigins
            .split(/[\s,]+/)
            .map((entry) => entry.trim())
            .filter(Boolean),
          rateLimitPerMinute: Number(rateLimitPerMinute) || 120,
          monthlyCap: Number(monthlyCap) || 50000,
        },
      });
      if (authContextRef.current !== startedAuth) return;
      loadRequestIdRef.current += 1;
      setCredentials((prev) => [created, ...prev]);
      setName("");
      setUpstreamBaseUrl("");
      setSecret("");
      setShowForm(false);
      void loadCredentials();
    } catch (err) {
      if (authContextRef.current === startedAuth) {
        setError(err instanceof Error ? err.message : t("settings.env.broker.createError"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (id: string) => {
    const startedAuth = authContextRef.current;
    setRevokingId(id);
    setError(null);
    try {
      const token = await resolveShareRequestToken(shareToken);
      if (authContextRef.current !== startedAuth) return;
      if (!token) throw new Error(t("settings.env.broker.signInRequired"));
      const updated = await revokeBrokerCredential({ token, id });
      if (authContextRef.current !== startedAuth) return;
      loadRequestIdRef.current += 1;
      setLoading(false);
      setCredentials((prev) => prev.map((item) => (item.id === id ? updated : item)));
    } catch (err) {
      if (authContextRef.current === startedAuth) {
        setError(err instanceof Error ? err.message : t("settings.env.broker.revokeError"));
      }
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            <KeyRound className="h-4 w-4 text-muted-foreground" />
            <span>{t("settings.env.broker.title")}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("settings.env.broker.description", { shareHost })}
          </p>
        </div>
        {shareUsable && hasAuth && !unsupportedHost ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setShowForm((open) => !open)}
          >
            <Plus className="me-1.5 h-3.5 w-3.5" />
            {showForm ? t("common.cancel") : t("settings.env.broker.addButton")}
          </Button>
        ) : null}
      </div>

      {deploymentRoutes.length > 0 ? (
        <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-3">
          <p className="text-xs font-medium">{t("settings.env.broker.containerRoutesTitle")}</p>
          <ul className="space-y-1.5 text-xs">
            {deploymentRoutes.map((route) => (
              <li
                key={route.id}
                className="flex items-center justify-between gap-2 rounded border border-border/60 bg-background px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <p className="truncate font-mono font-medium">{route.brokerUrl}</p>
                  <p className="truncate text-muted-foreground">{route.upstreamBaseUrl}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={t("settings.env.broker.copyUrl")}
                  onClick={() => void copyText(`env:${route.id}`, route.brokerUrl)}
                >
                  {copiedId === `env:${route.id}` ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {!shareUsable ? null : !hasAuth ? (
        <p className="text-xs text-muted-foreground">{t("settings.env.broker.signInRequired")}</p>
      ) : unsupportedHost ? (
        <p className="text-xs text-muted-foreground">
          {t("settings.env.broker.unsupported", { shareHost: unsupportedHost })}
        </p>
      ) : (
        <>
          {error ? (
            <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          ) : null}

          {showForm ? (
            <div className="space-y-2.5 rounded-md border border-border bg-muted/20 p-3 text-xs">
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  placeholder={t("settings.env.broker.namePlaceholder")}
                  aria-label={t("settings.env.broker.nameLabel")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
                <Input
                  placeholder="https://api.mapbox.com/styles/v1/myorg/"
                  aria-label={t("settings.env.broker.upstreamLabel")}
                  value={upstreamBaseUrl}
                  onChange={(e) => setUpstreamBaseUrl(e.target.value)}
                />
              </div>
              <div className="grid gap-2 sm:grid-cols-3">
                <select
                  aria-label={t("settings.env.broker.authTypeLabel")}
                  className="h-9 rounded-md border border-input bg-background px-2 text-xs"
                  value={authType}
                  onChange={(e) => {
                    const next = e.target.value as BrokerAuthType;
                    setAuthType(next);
                    if (next === "query" && authName === "Authorization") {
                      setAuthName("key");
                      setAuthPrefix("");
                    } else if (next === "header" && authName === "key") {
                      setAuthName("Authorization");
                      setAuthPrefix("Bearer ");
                    }
                  }}
                >
                  <option value="header">{t("settings.env.broker.authTypeHeader")}</option>
                  <option value="query">{t("settings.env.broker.authTypeQuery")}</option>
                </select>
                <Input
                  placeholder={authType === "header" ? "Authorization" : "key"}
                  aria-label={t("settings.env.broker.authNameLabel")}
                  value={authName}
                  onChange={(e) => setAuthName(e.target.value)}
                />
                <Input
                  placeholder={authType === "header" ? "Bearer " : ""}
                  aria-label={t("settings.env.broker.authPrefixLabel")}
                  value={authPrefix}
                  onChange={(e) => setAuthPrefix(e.target.value)}
                />
              </div>
              <Input
                type="password"
                autoComplete="off"
                placeholder={t("settings.env.broker.secretPlaceholder")}
                aria-label={t("settings.env.broker.secretLabel")}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
              <div className="grid gap-2 sm:grid-cols-3">
                <Input
                  placeholder="https://web.geolibre.app"
                  aria-label={t("settings.env.broker.originsLabel")}
                  value={allowedOrigins}
                  onChange={(e) => setAllowedOrigins(e.target.value)}
                />
                <Input
                  type="number"
                  min={1}
                  max={10000}
                  aria-label={t("settings.env.broker.rateLimitLabel")}
                  value={rateLimitPerMinute}
                  onChange={(e) => setRateLimitPerMinute(e.target.value)}
                />
                <Input
                  type="number"
                  min={1}
                  max={10000000}
                  aria-label={t("settings.env.broker.monthlyCapLabel")}
                  value={monthlyCap}
                  onChange={(e) => setMonthlyCap(e.target.value)}
                />
              </div>
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting || !name.trim() || !upstreamBaseUrl.trim() || !secret.trim()}
                  onClick={() => void handleCreate()}
                >
                  {submitting ? <Loader2 className="me-1.5 h-3.5 w-3.5 animate-spin" /> : null}
                  {t("settings.env.broker.registerButton")}
                </Button>
              </div>
            </div>
          ) : null}

          {loading ? (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("settings.env.broker.loading")}
            </p>
          ) : credentials.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("settings.env.broker.empty")}</p>
          ) : (
            <ul className="space-y-2">
              {credentials.map((item) => (
                <li
                  key={item.id}
                  className="space-y-1.5 rounded-md border border-border/70 p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{item.name}</span>
                      <span
                        className={
                          item.status === "cap_reached"
                            ? "rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
                            : item.status === "active"
                              ? "rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
                              : "rounded bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive"
                        }
                      >
                        {t(`settings.env.broker.status.${item.status}`)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void copyText(item.id, item.brokerUrl)}
                      >
                        {copiedId === item.id ? (
                          <Check className="me-1 h-3 w-3" />
                        ) : (
                          <Copy className="me-1 h-3 w-3" />
                        )}
                        {t("settings.env.broker.copyUrl")}
                      </Button>
                      {item.status !== "revoked" ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={revokingId === item.id}
                          onClick={() => void handleRevoke(item.id)}
                        >
                          <Trash2 className="me-1 h-3 w-3 text-destructive" />
                          {t("settings.env.broker.revoke")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <p className="truncate font-mono text-[11px] text-muted-foreground">
                    {item.brokerUrl}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {t("settings.env.broker.usageSummary", {
                      month: item.usageMonth,
                      used: item.monthRequests.toLocaleString(),
                      cap: item.monthlyCap.toLocaleString(),
                      rate: item.rateLimitPerMinute,
                    })}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
