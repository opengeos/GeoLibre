import { useTranslation } from "react-i18next";
import { Label, Select } from "@geolibre/ui";
import type { PrintLayoutConfig } from "@geolibre/core";
import { bookletSheet, bookletSheetCount } from "../../../lib/print-booklet";
import { pageMm, resolvePageSize } from "../../../lib/print-layout";
import type { LayoutEditorProps } from "./state";

interface BookletFieldProps extends LayoutEditorProps {
  atlasPageCount: number;
  disabled: boolean;
}

/** Single pages or a booklet for the atlas PDF, with the paper and print setting a booklet needs. */
export function BookletField({ layout, dispatch, atlasPageCount, disabled }: BookletFieldProps) {
  const { t } = useTranslation();
  const { atlasBooklet, paperSize, orientation, customWidth, customHeight, customUnit } = layout;
  const { widthMm, heightMm } = pageMm(
    resolvePageSize({
      paperSize,
      orientation,
      customSize: { width: customWidth, height: customHeight, unit: customUnit },
    }),
  );
  const sheet = bookletSheet(widthMm, heightMm);
  // Isolated, so that width and height keep their order in right-to-left text.
  const sheetSize = `\u2066${Math.round(sheet.widthMm)} × ${Math.round(sheet.heightMm)} mm\u2069`;
  const hintId = atlasBooklet !== "none" && atlasPageCount > 0 ? "atlas-booklet-hint" : undefined;
  return (
    <div className="space-y-1.5">
      <Label htmlFor="atlas-booklet">{t("printLayout.atlas.booklet.label")}</Label>
      <Select
        id="atlas-booklet"
        value={atlasBooklet}
        disabled={disabled}
        aria-describedby={hintId}
        onChange={(e) =>
          dispatch({
            type: "setLayout",
            patch: { atlasBooklet: e.target.value as PrintLayoutConfig["atlasBooklet"] },
          })
        }
      >
        <option value="none">{t("printLayout.atlas.booklet.none")}</option>
        <option value="left">{t("printLayout.atlas.booklet.left")}</option>
        <option value="right">{t("printLayout.atlas.booklet.right")}</option>
      </Select>
      {hintId && (
        <div id={hintId} className="space-y-1 text-xs text-muted-foreground">
          <p>
            {t("printLayout.atlas.booklet.sheets", {
              count: bookletSheetCount(atlasPageCount),
              paper: sheet.paper?.label ?? sheetSize,
            })}
          </p>
          {!sheet.paper && <p>{t("printLayout.atlas.booklet.paperTip")}</p>}
          <p>
            {t(
              sheet.orientation === "landscape"
                ? "printLayout.atlas.booklet.flipShort"
                : "printLayout.atlas.booklet.flipLong",
            )}
          </p>
        </div>
      )}
    </div>
  );
}
