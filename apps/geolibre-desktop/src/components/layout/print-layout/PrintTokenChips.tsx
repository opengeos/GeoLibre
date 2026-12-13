import { PRINT_LAYOUT_DYNAMIC_TOKENS } from "@geolibre/core";
import { useTranslation } from "react-i18next";

interface PrintTokenChipsProps {
  /** Called when the user clicks a token chip to append/insert it. */
  onInsert: (token: string) => void;
  /** Whether atlas-only tokens should also be shown. */
  showAtlasTokens?: boolean;
}

/** Compact dynamic-token insertion chips for Print Layout text fields. */
export function PrintTokenChips({ onInsert, showAtlasTokens = false }: PrintTokenChipsProps) {
  const { t } = useTranslation();
  const tokens = PRINT_LAYOUT_DYNAMIC_TOKENS.filter((item) => showAtlasTokens || !item.atlasOnly);

  return (
    <div className="flex flex-wrap items-center gap-1 pt-0.5">
      <span className="text-[11px] text-muted-foreground">{t("printLayout.tokens.insert")}</span>
      {tokens.map((item) => (
        <button
          key={item.id}
          type="button"
          className="rounded border bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:bg-muted hover:text-foreground"
          title={t(`printLayout.tokens.items.${item.id}`)}
          onClick={() => onInsert(item.token)}
        >
          {item.token}
        </button>
      ))}
    </div>
  );
}
