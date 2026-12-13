import { useTranslation } from "react-i18next";
import { Input, Label } from "@geolibre/ui";
import { PrintTokenChips } from "./PrintTokenChips";
import type { LayoutEditorProps } from "./state";

interface FooterEditorProps extends LayoutEditorProps {
  atlasEnabled?: boolean;
}

/** The footer's text. */
export function FooterEditor({ layout, dispatch, atlasEnabled }: FooterEditorProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <Label htmlFor="layout-footer">{t("printLayout.footerTextLabel")}</Label>
      <Input
        id="layout-footer"
        value={layout.footerText}
        placeholder={t("printLayout.footerPlaceholder")}
        onChange={(e) => dispatch({ type: "setLayout", patch: { footerText: e.target.value } })}
      />
      <PrintTokenChips
        showAtlasTokens={atlasEnabled}
        onInsert={(token) => {
          const trimmedEnd = layout.footerText.trimEnd();
          const next = trimmedEnd ? `${trimmedEnd} ${token}` : token;
          dispatch({ type: "setLayout", patch: { footerText: next } });
        }}
      />
    </div>
  );
}
