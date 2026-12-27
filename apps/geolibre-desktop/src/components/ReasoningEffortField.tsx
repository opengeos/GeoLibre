import { Label, Select } from "@geolibre/ui";
import { useTranslation } from "react-i18next";
import {
  parseReasoningEffort,
  REASONING_EFFORTS,
  type ReasoningEffort,
} from "../lib/assistant/reasoning-effort";

interface ReasoningEffortFieldProps {
  id: string;
  /** The pinned level, or undefined for the model's default. */
  value: ReasoningEffort | undefined;
  onChange: (effort: ReasoningEffort | undefined) => void;
}

/** Reasoning effort selector shared by the new-profile form and the profile editor. */
export function ReasoningEffortField({ id, value, onChange }: ReasoningEffortFieldProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <Label className="text-xs" htmlFor={id}>
        {t("settings.ai.reasoningEffort.label")}
      </Label>
      <Select
        id={id}
        aria-describedby={`${id}-hint`}
        value={value ?? ""}
        onChange={(event) => onChange(parseReasoningEffort(event.target.value))}
      >
        <option value="">{t("settings.ai.reasoningEffort.default")}</option>
        {REASONING_EFFORTS.map((effort) => (
          <option key={effort} value={effort}>
            {t(`settings.ai.reasoningEffort.${effort}`)}
          </option>
        ))}
      </Select>
      <p id={`${id}-hint`} className="text-[11px] text-muted-foreground">
        {t("settings.ai.reasoningEffort.hint")}
      </p>
    </div>
  );
}
