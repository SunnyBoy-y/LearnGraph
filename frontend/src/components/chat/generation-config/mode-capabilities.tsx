import { Box, Files, Globe, Slash } from "lucide-react";
import { tx } from "@/lib/i18n";
import type { ResponseMode } from "@/lib/session-composer-prefs";
import { cn } from "@/lib/utils";

export function ModeCapabilities({ mode, supportsAgent, decorative = false }: {
  mode: ResponseMode;
  supportsAgent: boolean;
  decorative?: boolean;
}) {
  // Mode eligibility is distinct from sandbox provisioning or runtime health.
  const enabled = mode === "agentic" && supportsAgent;
  const capabilities = [
    { key: "search", icon: Globe, label: tx("联网搜索", "Web search") },
    { key: "sandbox", icon: Box, label: tx("沙箱", "Sandbox") },
    { key: "files", icon: Files, label: tx("文件工具", "File tools") },
  ];
  return <span aria-hidden={decorative || undefined} aria-label={decorative ? undefined : tx("当前模式能力", "Current mode capabilities")} role={decorative ? undefined : "group"} className="ml-auto inline-flex shrink-0 items-center gap-2.5">
    {capabilities.map(({ key, icon: Icon, label }) => {
      const description = `${label} · ${enabled ? tx("模式支持", "Supported in this mode") : tx("模式不支持", "Unavailable in this mode")}`;
      return <span key={key} role="img" aria-label={description} title={description} data-capability={key} data-supported={enabled} className={cn("relative inline-flex size-4 items-center justify-center", enabled ? "text-foreground/75" : "text-muted-foreground/55")}>
        <Icon aria-hidden="true" className="size-4" />
        {!enabled ? <Slash aria-hidden="true" className="absolute inset-0 size-4" strokeWidth={2.5} /> : null}
      </span>;
    })}
  </span>;
}
