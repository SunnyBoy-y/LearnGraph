import { apiClient } from "./client";
import type { WorkspaceSetting } from "@/types/settings";

export type SettingValue = string | number | boolean | null;
export type NativeSetting = { key: string; available: false } | {
  key: string;
  available: true;
  label: string;
  category: string;
  component: "switch" | "theme_picker" | "color_theme_picker" | "radio" | "select" | "number_input" | "model_picker";
  value: SettingValue;
  options: { value: SettingValue; label: string }[];
  revision: string;
  budget_disabled?: boolean;
  custom_color?: string;
  editable: boolean;
  apply_mode: "immediate" | "manual";
};

export const readNativeSettings = (signal?: AbortSignal) => apiClient.get<NativeSetting[]>("/settings/native", { signal });
export const applyNativeSetting = (key: string, value: SettingValue, revision: string) =>
  apiClient.put<WorkspaceSetting | null, { value: SettingValue; revision: string }>(
    `/settings/native/${encodeURIComponent(key)}`, { value, revision },
  );
