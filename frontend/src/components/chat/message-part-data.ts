export type PartData = Record<string, unknown> | undefined;

export function graphLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (item && typeof item === "object" && "label" in item) {
      const label = (item as { label?: unknown }).label;
      return typeof label === "string" ? [label] : [];
    }
    return [];
  });
}

export function stringField(data: PartData, field: string) {
  const value = data?.[field];
  return typeof value === "string" ? value.trim() : "";
}

export function safeHref(value: unknown) {
  if (typeof value !== "string") return "";
  if (value.startsWith("data:image/")) return value;
  if (value.startsWith("/")) return value;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.toString() : "";
  } catch {
    return "";
  }
}
