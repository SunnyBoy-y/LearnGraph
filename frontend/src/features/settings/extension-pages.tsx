import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Network,
  PackageCheck,
  Pencil,
  Puzzle,
  RefreshCcw,
  ShieldCheck,
  SquareCheck,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { toast } from '@/lib/notifications';
import { Checkbox } from "@/components/ui/checkbox";
import { useListSelection } from "@/lib/list-selection";

import {
  authorizeMcpServer,
  authorizeSkill,
  checkSkillUpdate,
  confirmSkillDeletion,
  deleteMcpServer,
  installSkill,
  invokeMcpTool,
  invokeSkill,
  listBuiltinNativeTools,
  listMcpServers,
  listPlugins,
  listSkills,
  refreshMcpServer,
  refreshOfficialSkills,
  registerMcpServer,
  requestSkillDeletion,
  revokeMcpServer,
  revokeSkill,
  togglePlugin,
  updateMcpServer,
  upgradeSkill,
} from "@/api";
import {
  ErrorState,
  LoadingState,
  PageFrame,
  PageIntro,
  SectionHeading,
  StatePill,
  Surface,
} from "@/components/shared/page-elements";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  ComponentAdministration,
  McpRevisionPanel,
  SandboxAdministration,
  SkillRevisionPanel,
} from "@/features/settings/control-pages";
import { SkillPackageEditor } from "@/features/settings/skill-package-editor";
import { AddSkillDialog } from "@/features/settings/skills-hub-extras";
import { McpMarketPanel } from "@/features/settings/mcp-market-panel";
import { RuntimeAdministration, useDesktopDeployment } from "@/features/settings/runtime-administration";
import { isWindowsDesktop } from '@/lib/deployment-profile';
import type {
  BuiltinNativeTool,
  MCPServer,
  MCPServerCreate,
  McpRegistryDetail,
  PermissionDecision,
  Skill,
  SkillCreate,
  SkillDeleteRequest,
} from "@/types/extensions";

/** Hub tabs for D-076 unified Extensions Center. */
export type ExtensionsHubTab =
  | "overview"
  | "skills"
  | "mcp"
  | "components"
  | "sandbox";

const HUB_TABS: Array<{
  value: ExtensionsHubTab;
  label: string;
}> = [
  { value: "overview", get label() { return translateUi("总览", "Overview") } },
  { value: "skills", label: "Skills Hub" },
  { value: "mcp", label: "MCP" },
  { value: "components", get label() { return translateUi("可信组件", "Trusted components") } },
  { value: "sandbox", get label() { return translateUi("沙箱", "Sandbox") } },
];

/** Legacy tab params from removed tabs redirect to their merged destination. */
const LEGACY_TAB_ALIASES: Record<string, ExtensionsHubTab> = {
  plugins: "overview",
  audit: "mcp",
};

function normalizeHubTab(raw: string | null): ExtensionsHubTab {
  if (raw && raw in LEGACY_TAB_ALIASES) return LEGACY_TAB_ALIASES[raw];
  const value = (raw ?? "overview") as ExtensionsHubTab;
  if (HUB_TABS.some((tab) => tab.value === value)) return value;
  return "overview";
}

/** Unified Extensions Center (D-076): single entry for overview (incl. plugins), Skills, MCP, components, sandbox. */
export function ExtensionsPage() {
  useUiLocale();
  const deployment = useDesktopDeployment();
  const isDesktop = isWindowsDesktop(deployment.data);
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = normalizeHubTab(searchParams.get("extensionTab"));

  const setTab = (next: string) => {
    const normalized = normalizeHubTab(next);
    setSearchParams(
      (current) => { const next = new URLSearchParams(current); next.set("extensionTab", normalized); return next; },
      { replace: true },
    );
  };

  return (
    <PageFrame>
      <PageIntro
        description={translateUi("MCP、Skills、插件、可信组件与沙箱的统一入口。安装、秘密、权限、扫描与沙箱执行均由后端完成。", "Manage MCP, skills, plugins, trusted components and the sandbox. Installation, secrets, permissions, scans and sandbox execution are handled by the server.")}
        eyebrow="Extensions hub"
        title={translateUi("扩展中心", "Extensions")}
      />
      <Tabs onValueChange={setTab} value={tab}>
        <TabsList
          aria-label={translateUi("扩展中心分区", "Extension categories")}
          className="h-auto w-full flex-wrap justify-start gap-1"
        >
          {HUB_TABS.map((item) => (
            <TabsTrigger key={item.value} value={item.value}>
              {item.value === "sandbox" && isDesktop ? translateUi("运行环境", "Runtime") : item.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent className="mt-5 space-y-5" value="overview">
          <ExtensionsOverviewPanel embedded />
        </TabsContent>
        <TabsContent className="mt-5 space-y-5" value="skills">
          <ToolsPage embedded focus="skills" />
          <details>
            <summary className="cursor-pointer text-sm font-medium text-muted-foreground hover:text-foreground">
              高级 · Skill 详情与修订（版本、来源与 Manifest）
            </summary>
            <div className="mt-4">
              <SkillRevisionPanel />
            </div>
          </details>
        </TabsContent>
        <TabsContent className="mt-5 space-y-5" value="mcp">
          <ToolsPage embedded focus="mcp" />
          <details>
            <summary className="cursor-pointer text-sm font-medium text-muted-foreground hover:text-foreground">
              高级 · Transport 能力、Server 详情与快照
            </summary>
            <div className="mt-4">
              <McpRevisionPanel />
            </div>
          </details>
        </TabsContent>
        <TabsContent className="mt-5 space-y-5" value="components">
          <ComponentAdministration />
        </TabsContent>
        <TabsContent className="mt-5 space-y-5" value="sandbox">
          <RuntimeAdministration><SandboxAdministration /></RuntimeAdministration>
        </TabsContent>
      </Tabs>
    </PageFrame>
  );
}

export function ExtensionsOverviewPanel({
  embedded = false,
}: {
  embedded?: boolean;
}) {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const queryClient = useQueryClient();
  const plugins = useQuery({ queryKey: workspaceQueryKey(workspaceId, "plugins"), queryFn: listPlugins });
  const skills = useQuery({ queryKey: workspaceQueryKey(workspaceId, "skills"), queryFn: listSkills });
  const mcpServers = useQuery({ queryKey: workspaceQueryKey(workspaceId, "mcp-servers"), queryFn: listMcpServers });
  const [introduction, setIntroduction] = useState<{
    name: string; category: string; description: string; version: string;
    source: string; permissions: string[]; capabilities: string[];
  } | null>(null);
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      togglePlugin(id, { enabled }),
    onSuccess: () => {
      toast.success("插件状态已更新");
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "plugins") });
    },
    onError: (error) => toast.error(error.message),
  });
  const installedPlugins = useMemo(
    () => (plugins.data ?? []).filter((plugin) => plugin.plugin_type !== "agent_subapp"),
    [plugins.data],
  );
  const pluginSelection = useListSelection(
    useMemo(() => installedPlugins.map((plugin) => plugin.id), [installedPlugins]),
  );
  const batchTogglePlugins = useMutation({
    mutationFn: async ({ ids, enabled }: { ids: string[]; enabled: boolean }) => {
      const results = await Promise.allSettled(ids.map((id) => togglePlugin(id, { enabled })));
      const updated = ids.filter((_id, index) => results[index]?.status === "fulfilled");
      return { updated, failed: ids.length - updated.length, enabled };
    },
    onSuccess: ({ updated, failed, enabled }) => {
      pluginSelection.removeIds(updated);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "plugins") });
      if (failed === 0) toast.success(`已${enabled ? translateUi("启用", "Enable") : translateUi("停用", "Disable")} ${updated.length} 个插件`);
      else if (updated.length > 0) toast.warning(`已${enabled ? translateUi("启用", "Enable") : translateUi("停用", "Disable")} ${updated.length} 个插件，${failed} 个失败`);
      else toast.error("批量更新插件状态失败");
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "批量更新插件状态失败"),
  });
  const pluginBusy = toggle.isPending || batchTogglePlugins.isPending;

  if (plugins.isPending || skills.isPending || mcpServers.isPending)
    return embedded ? (
      <LoadingState />
    ) : (
      <PageFrame>
        <LoadingState />
      </PageFrame>
    );
  if (plugins.isError || skills.isError || mcpServers.isError)
    return embedded ? (
      <ErrorState
        message={
          (plugins.error ?? skills.error ?? mcpServers.error)?.message ?? "扩展状态读取失败"
        }
      />
    ) : (
      <PageFrame>
        <ErrorState
          message={
            (plugins.error ?? skills.error ?? mcpServers.error)?.message ?? "扩展状态读取失败"
          }
        />
      </PageFrame>
    );
  // Older servers may still include the internal manifest owner of a subapp.
  const capabilityRows = [
    ...skills.data.map((skill) => ({
      category: "Skill",
      description: typeof skill.manifest_json.description === "string"
        ? skill.manifest_json.description : "为 AI 提供专门的任务说明与工具使用指引，可在 Skills Hub 查看和管理。",
      icon: Puzzle,
      key: `skill:${skill.id}`,
      name: skill.name,
      status: skill.enabled ? skill.status : "disabled",
      version: skill.version,
      source: skill.source,
      permissions: skill.required_permissions,
      capabilities: skill.required_tools,
    })),
    ...mcpServers.data.map((server) => ({
      category: "MCP",
      description: typeof server.manifest_json.description === "string"
        ? server.manifest_json.description : "通过 MCP 连接外部工具与服务，工具调用受工作区授权控制。",
      icon: Network,
      key: `mcp:${server.id}`,
      name: server.display_name,
      status: server.enabled ? server.status : "disabled",
      version: server.version,
      source: server.source,
      permissions: server.required_permissions,
      capabilities: server.discovered_tools,
    })),
    ...installedPlugins.map((plugin) => ({
      category: plugin.plugin_type === "trusted_component" ? translateUi("可信组件", "Trusted components") : "插件",
      description: plugin.plugin_type === "document_processor"
        ? "处理上传的文档，为学习与对话提供可读取的内容。"
        : plugin.plugin_type === "trusted_component"
          ? "提供经过注册与授权的交互组件，可在可信组件分区查看和管理。"
          : "为工作区提供扩展能力，具体用途以声明的能力与权限为准。",
      icon: PackageCheck,
      key: `plugin:${plugin.id}`,
      name: plugin.name,
      status: plugin.enabled ? plugin.status : "disabled",
      version: plugin.version,
      source: plugin.plugin_key,
      permissions: plugin.permissions,
      capabilities: plugin.capabilities,
    })),
  ];
  const body = (
    <>
      <Surface className="p-5">
          <SectionHeading
            description="查看已安装的 Skills、MCP、插件与可信组件。模型服务在「模型与服务」中管理。"
            title="已安装扩展"
          />
          {capabilityRows.length ? (
            <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {capabilityRows.map((item) => {
                const Icon = item.icon;
                return (
                  <div className="rounded-xl border p-4" key={item.key}>
                    <div className="flex items-center justify-between gap-2"><Icon className="size-4 text-primary" /><Badge variant="outline">{item.category}</Badge></div>
                    <p className="mt-3 break-words text-sm font-semibold">{item.name}</p>
                    <div className="mt-2">
                      <StatePill status={item.status} />
                    </div>
                    <p className="mt-2 line-clamp-2 text-xs leading-5 text-muted-foreground">
                      {item.description}
                    </p>
                    <Button className="mt-3" onClick={() => setIntroduction(item)} size="xs" variant="outline">
                      查看介绍
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="py-12 text-center text-sm text-muted-foreground">
              当前工作区没有已安装扩展。可前往 Skills Hub 或 MCP 分区添加。
            </p>
          )}
          <div className="mt-5 flex flex-wrap gap-2">
            <Button asChild size="sm" variant="outline">
              <Link to={`/w/${workspaceId}/settings/tools?tab=extensions&extensionTab=skills`}>
                <Puzzle className="size-4" />
                Skills 安装与授权
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link to={`/w/${workspaceId}/settings/tools?tab=extensions&extensionTab=mcp`}>
                <Network className="size-4" />
                MCP 管理
              </Link>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link to={`/w/${workspaceId}/settings/tools?tab=extensions&extensionTab=sandbox`}>
                <TerminalSquare className="size-4" />
                沙箱管理
              </Link>
            </Button>
          </div>
        </Surface>
      <Surface className="overflow-hidden" id="installed-plugins">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b p-5">
          <SectionHeading title="已安装插件" />
          {installedPlugins.length ? (
            <Button
              aria-pressed={pluginSelection.multiSelect}
              onClick={pluginSelection.toggleMultiSelect}
              size="sm"
              variant={pluginSelection.multiSelect ? "secondary" : "outline"}
            >
              <SquareCheck className="size-4" />
              {pluginSelection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
            </Button>
          ) : null}
        </div>
        {pluginSelection.multiSelect && installedPlugins.length ? (
          <div
            aria-label="已安装插件批量操作"
            className="flex flex-wrap items-center gap-2 border-b bg-muted/30 px-5 py-2.5 text-sm"
            role="region"
          >
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                aria-label="全选当前插件"
                checked={pluginSelection.visibleCheckboxState}
                disabled={pluginBusy}
                onCheckedChange={(checked) => pluginSelection.toggleVisible(checked === true)}
              />
              {translateUi("全选当前列表", "Select all listed")}
            </label>
            <span className="tabular-nums text-muted-foreground">
              {translateUi("已选", "Selected ")} {pluginSelection.selectedCount} {translateUi("个", " items")}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button
                disabled={pluginBusy || !pluginSelection.selectedCount}
                onClick={() => batchTogglePlugins.mutate({ ids: pluginSelection.selectedList, enabled: true })}
                size="xs"
                variant="outline"
              >
                批量启用
              </Button>
              <Button
                disabled={pluginBusy || !pluginSelection.selectedCount}
                onClick={() => batchTogglePlugins.mutate({ ids: pluginSelection.selectedList, enabled: false })}
                size="xs"
                variant="outline"
              >
                批量停用
              </Button>
              <Button
                disabled={pluginBusy || !pluginSelection.selectedCount}
                onClick={pluginSelection.clear}
                size="xs"
                variant="ghost"
              >
                {translateUi("取消选择", "Deselect")}
              </Button>
            </div>
          </div>
        ) : null}
        {installedPlugins.length ? (
          <div className="divide-y">
            {installedPlugins.map((plugin) => (
              <div
                className={`flex flex-col gap-4 px-5 py-4 sm:flex-row sm:items-center ${pluginSelection.multiSelect && pluginSelection.selectedIds.has(plugin.id) ? "bg-primary/5" : ""}`}
                key={plugin.id}
              >
                {pluginSelection.multiSelect ? (
                  <Checkbox
                    aria-label={`选择插件 ${plugin.name}`}
                    disabled={pluginBusy}
                    {...pluginSelection.checkboxProps(plugin.id)}
                  />
                ) : null}
                <span className="grid size-9 place-items-center rounded-xl bg-muted">
                  <Puzzle className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-semibold">{plugin.name}</p>
                    <StatePill status={plugin.status} />
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {plugin.plugin_key} · v{plugin.version} ·{" "}
                    {plugin.plugin_type}
                  </p>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {plugin.permissions.map((permission) => (
                      <Badge
                        className="font-mono text-[10px]"
                        key={permission}
                        variant="secondary"
                      >
                        {permission}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <Label className="text-xs" htmlFor={`plugin-${plugin.id}`}>
                    {plugin.enabled ? translateUi("启用", "Enable") : translateUi("停用", "Disable")}
                  </Label>
                  <Switch
                    checked={plugin.enabled}
                    disabled={pluginBusy}
                    id={`plugin-${plugin.id}`}
                    onCheckedChange={(enabled) =>
                      toggle.mutate({ id: plugin.id, enabled })
                    }
                  />
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="py-12 text-center text-sm text-muted-foreground">
            没有已安装插件。
          </p>
        )}
      </Surface>
      <Dialog open={introduction !== null} onOpenChange={(open) => { if (!open) setIntroduction(null); }}>
        <DialogContent className="max-h-[80dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{introduction?.name}</DialogTitle>
            <DialogDescription>{introduction?.description}</DialogDescription>
          </DialogHeader>
          {introduction ? <dl className="space-y-4 text-sm">
            <div><dt className="text-muted-foreground">类型与版本</dt><dd className="mt-1">{introduction.category} · v{introduction.version}</dd></div>
            <div><dt className="text-muted-foreground">来源 / 标识</dt><dd className="mt-1 break-words">{introduction.source || "未声明"}</dd></div>
            <div><dt className="text-muted-foreground">声明的能力 / 工具</dt><dd className="mt-1 break-words">{introduction.capabilities.join("、") || "未声明"}</dd></div>
            <div><dt className="text-muted-foreground">所需权限</dt><dd className="mt-1 break-words">{introduction.permissions.join("、") || "未声明额外权限"}</dd></div>
          </dl> : null}
        </DialogContent>
      </Dialog>
    </>
  );
  if (embedded) return body;
  return (
    <PageFrame>
      <PageIntro
        description="查看当前工作区已安装扩展的用途、能力与权限。"
        eyebrow="Extension registry"
        title="扩展与可信组件中心"
      />
      {body}
    </PageFrame>
  );
}

import { McpContentControls, McpStdioControls } from "./mcp-advanced-controls";
import { SkillScriptControls } from "./skill-script-controls";
import { workspaceQueryKey } from "@/lib/query-keys";

export function InstallMcpDialog({
  busy,
  onInstall,
}: {
  busy: boolean;
  onInstall: (payload: MCPServerCreate) => void;
}) {
  useUiLocale();
  const [open, setOpen] = useState(false);
  const [serverKey, setServerKey] = useState("");
  const [serverKeyError, setServerKeyError] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [source, setSource] = useState("");
  const [version, setVersion] = useState("1.0.0");
  const [endpoint, setEndpoint] = useState("");
  const [bearerToken, setBearerToken] = useState("");
  const [tools, setTools] = useState("");
  const [resourceUris, setResourceUris] = useState("");
  const [promptNames, setPromptNames] = useState("");
  const [transport, setTransport] = useState<"streamable_http" | "stdio">("streamable_http");
  const deployment = useDesktopDeployment();
  const isDesktop = isWindowsDesktop(deployment.data);
  const [permissions, setPermissions] = useState("network");
  const [installTab, setInstallTab] = useState("market");
  const applyRegistryItem = (detail: McpRegistryDetail) => {
    const item = detail.item;
    setBearerToken("");
    setTransport("streamable_http");
    setTools(detail.tools.map((tool) => tool.name).join(","));
    setInstallTab("manual");
    const shortName =
      item.title || (item.name.split("/").pop() ?? item.name);
    setServerKey(
      shortName
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80),
    );
    setServerKeyError("");
    setDisplayName(shortName);
    setSource(item.repository_url || item.website_url || item.name);
    setVersion(item.version || "");
    setEndpoint(item.endpoint_url || "");
    if (item.env_hints.length) {
      toast.message(`该服务器声明了配置要求：${item.env_hints.join(", ")}`);
    }
    toast.success(
      item.supported
        ? "已从市场填入注册表；请确认工具与权限后注册"
        : item.endpoint_url
          ? `已预填；注意：${item.unsupported_reason || "远程类型可能不兼容"}`
          : "已预填基础信息；该服务器未提供远程端点，需要自行填写 Endpoint",
    );
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const normalizedServerKey = serverKey.trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(normalizedServerKey)) {
      setServerKeyError(
        "请输入 1–80 个字符：以小写字母或数字开头，仅使用小写字母、数字、点、下划线或连字符。",
      );
      return;
    }
    setServerKeyError("");
    const requestedTools = tools
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const requiredPermissions = permissions
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    onInstall({
      server_key: normalizedServerKey,
      display_name: displayName.trim(),
      source: source.trim(),
      version: version.trim(),
      transport,
      endpoint_url: transport === "stdio" ? null : endpoint.trim(),
      ...(transport === "streamable_http" && bearerToken ? { bearer_token: bearerToken } : {}),
      manifest: {
        schema_version: "1.0",
        identity: normalizedServerKey,
        requested_tools: requestedTools,
        permissions: requiredPermissions,
        requested_resources: resourceUris.split("\n").map(value => value.trim()).filter(Boolean),
        requested_prompts: promptNames.split("\n").map(value => value.trim()).filter(Boolean),
      },
    });
  };
  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Network className="size-4" />
          注册 MCP
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>添加 MCP</DialogTitle>
          <DialogDescription>
            注册后仍需刷新能力快照并明确授权，才可执行真实调用。
          </DialogDescription>
        </DialogHeader>
        <Tabs value={installTab} onValueChange={setInstallTab}>
          <TabsList><TabsTrigger value="market">市场</TabsTrigger><TabsTrigger value="manual">手动注册</TabsTrigger></TabsList>
          <TabsContent className="pt-4" value="market"><McpMarketPanel onSelect={applyRegistryItem} /></TabsContent>
          <TabsContent className="pt-4" value="manual">
        <form className="space-y-4" onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Label>
              Server Key
              <Input
                aria-describedby={serverKeyError ? "mcp-server-key-error" : undefined}
                aria-invalid={serverKeyError ? true : undefined}
                autoCapitalize="none"
                maxLength={80}
                onChange={(event) => {
                  setServerKey(event.currentTarget.value);
                  if (serverKeyError) setServerKeyError("");
                }}
                pattern="[a-z0-9][a-z0-9._-]{0,79}"
                placeholder="例如 box-mcp"
                required
                spellCheck={false}
                value={serverKey}
              />
              {serverKeyError ? (
                <span
                  className="text-xs font-normal text-destructive"
                  id="mcp-server-key-error"
                >
                  {serverKeyError}
                </span>
              ) : (
                <span className="text-xs font-normal text-muted-foreground">
                  1–80 个字符，仅限小写字母、数字、点、下划线和连字符。
                </span>
              )}
            </Label>
            <Label>
              {translateUi("显示名称", "Display name")}
              <Input
                onChange={(event) => setDisplayName(event.currentTarget.value)}
                required
                value={displayName}
              />
            </Label>
            <Label>
              {translateUi("来源", "Source")}
              <Input
                onChange={(event) => setSource(event.currentTarget.value)}
                placeholder="https://provider.example"
                required
                value={source}
              />
            </Label>
            <Label>
              {translateUi("版本", "Version")}
              <Input
                onChange={(event) => setVersion(event.currentTarget.value)}
                required
                value={version}
              />
            </Label>
          </div>
          <Label>传输方式<select className="mt-2 h-9 w-full rounded-lg border border-input bg-background px-3 text-sm" value={transport} onChange={event => setTransport(event.target.value as "streamable_http" | "stdio")}><option value="streamable_http">Streamable HTTP</option><option value="stdio">{isDesktop ? 'stdio（本机 Windows）' : 'stdio（隔离沙箱）'}</option></select></Label>
          <Label>
            Endpoint URL
            <Input
              onChange={(event) => setEndpoint(event.currentTarget.value)}
              placeholder="https://mcp.example/mcp"
              required={transport === "streamable_http"}
              disabled={transport === "stdio"}
              type="url"
              value={endpoint}
            />
          </Label>
          <Label>
            请求工具（英文逗号分隔）
            <Input
              onChange={(event) => setTools(event.currentTarget.value)}
              placeholder="search,fetch"
              value={tools}
            />
          </Label>
          <Label>
            权限（英文逗号分隔）
            <Input
              onChange={(event) => setPermissions(event.currentTarget.value)}
              value={permissions}
            />
          </Label>
          <Label>审核资源 URI / 模板（每行一个）<Textarea value={resourceUris} onChange={event => setResourceUris(event.target.value)} /></Label>
          <Label>审核提示名称（每行一个）<Textarea value={promptNames} onChange={event => setPromptNames(event.target.value)} /></Label>
          <Label>
            Bearer Token（可选，仅本次提交）
            <Input
              autoComplete="off"
              onChange={(event) => setBearerToken(event.currentTarget.value)}
              type="password"
              value={bearerToken}
            />
          </Label>
          <DialogFooter>
            <Button disabled={busy} type="submit">
              {busy ? "注册中…" : translateUi("注册", "Sign up")}
            </Button>
          </DialogFooter>
        </form>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function InstallSkillDialog({
  busy,
  onInstall,
}: {
  busy: boolean;
  onInstall: (payload: SkillCreate) => void;
}) {
  useUiLocale();
  const [skillKey, setSkillKey] = useState("");
  const [name, setName] = useState("");
  const [source, setSource] = useState("");
  const [instructions, setInstructions] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onInstall({
      skill_key: skillKey.trim(),
      name: name.trim(),
      source: source.trim(),
      version: "1.0.0",
      generated_by: "user_import",
      manifest: {
        schema_version: "1.0",
        kind: "declarative_review",
        instructions_markdown: instructions.trim(),
        required_tools: ["builtin.review.list_due"],
        permissions: ["mastery.read"],
        allowed_components: [],
        input_schema: { type: "object", additionalProperties: false },
        steps: [{ tool: "builtin.review.list_due", arguments: {} }],
      },
    });
  };
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          <TerminalSquare className="size-4" />
          安装声明式 Skill
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>安装复习 Skill</DialogTitle>
          <DialogDescription>
            首版只执行白名单声明式工具，不会在宿主进程执行脚本。
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          <div className="grid gap-3 sm:grid-cols-2">
            <Label>
              Skill Key
              <Input
                onChange={(event) => setSkillKey(event.currentTarget.value)}
                required
                value={skillKey}
              />
            </Label>
            <Label>
              {translateUi("名称", "Name")}
              <Input
                onChange={(event) => setName(event.currentTarget.value)}
                required
                value={name}
              />
            </Label>
          </div>
          <Label>
            {translateUi("来源", "Source")}
            <Input
              onChange={(event) => setSource(event.currentTarget.value)}
              required
              value={source}
            />
          </Label>
          <Label>
            指令 Markdown
            <Textarea
              onChange={(event) => setInstructions(event.currentTarget.value)}
              required
              rows={6}
              value={instructions}
            />
          </Label>
          <DialogFooter>
            <Button disabled={busy} type="submit">
              {busy ? "安装中…" : "安装"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function InvokeMcpDialog({
  busy,
  serverName,
  tools,
  onInvoke,
}: {
  busy: boolean;
  serverName: string;
  tools: string[];
  onInvoke: (tool: string, argumentsJson: Record<string, unknown>) => void;
}) {
  useUiLocale();
  const [tool, setTool] = useState(tools[0] ?? "");
  const [argumentsText, setArgumentsText] = useState("{}");
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button disabled={!tools.length} size="xs" variant="outline">
          手动测试
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>调用 {serverName}</DialogTitle>
          <DialogDescription>
            参数会按服务端快照 Schema 校验，调用结果与 Hash 进入审计记录。
          </DialogDescription>
        </DialogHeader>
        <Label>
          {translateUi("工具", "Tools")}
          <select
            className="mt-2 h-9 w-full rounded-lg border border-input bg-background px-3 text-sm"
            onChange={(event) => setTool(event.currentTarget.value)}
            value={tool}
          >
            {tools.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </Label>
        <Label>
          JSON 参数
          <Textarea
            className="font-mono"
            onChange={(event) => setArgumentsText(event.currentTarget.value)}
            rows={8}
            value={argumentsText}
          />
        </Label>
        <DialogFooter>
          <Button
            disabled={busy || !tool}
            onClick={() => {
              try {
                const parsed = JSON.parse(argumentsText) as unknown;
                if (
                  !parsed ||
                  Array.isArray(parsed) ||
                  typeof parsed !== "object"
                )
                  throw new Error("参数必须是 JSON 对象");
                onInvoke(tool, parsed as Record<string, unknown>);
              } catch (error) {
                toast.error(
                  error instanceof Error ? error.message : "JSON 参数无效",
                );
              }
            }}
          >
            {busy ? "调用中…" : "确认调用"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function EditMcpDialog({
  busy,
  server,
  onSave,
}: {
  busy: boolean;
  server: MCPServer;
  onSave: (payload: Parameters<typeof updateMcpServer>[1]) => void;
}) {
  useUiLocale();
  const manifest = server.manifest_json as Partial<{
    schema_version: "1.0";
    identity: string;
    requested_tools: string[];
    permissions: string[];
    requested_resources: string[];
    requested_prompts: string[];
    web_tools: NonNullable<import("@/types/extensions").MCPServerManifest["web_tools"]>;
  }>;
  const [open, setOpen] = useState(false);
  const [displayName, setDisplayName] = useState(server.display_name);
  const [source, setSource] = useState(server.source);
  const [version, setVersion] = useState(server.version);
  const [endpoint, setEndpoint] = useState(server.endpoint_url ?? "");
  const [bearerToken, setBearerToken] = useState("");
  const [clearBearerToken, setClearBearerToken] = useState(false);
  const [tools, setTools] = useState(server.requested_tools.join(", "));
  const [resourceUris, setResourceUris] = useState((manifest.requested_resources ?? []).join("\n"));
  const [promptNames, setPromptNames] = useState((manifest.requested_prompts ?? []).join("\n"));
  const [permissions, setPermissions] = useState(
    (manifest.permissions ?? server.required_permissions.filter(permission => !permission.startsWith("mcp.tool:"))).join(", "),
  );

  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <DialogTrigger asChild>
        <Button size="xs" variant="outline">
          <Pencil className="size-3" />
          {translateUi("编辑", "Edit")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{translateUi("编辑", "Edit")} {server.display_name}</DialogTitle>
          <DialogDescription>
            修改连接或能力声明后请重新探测。Server Key 与传输类型不可修改。
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSave({
              display_name: displayName.trim(),
              source: source.trim(),
              version: version.trim(),
              endpoint_url: endpoint.trim() || null,
              ...(bearerToken ? { bearer_token: bearerToken } : {}),
              clear_bearer_token: clearBearerToken,
              manifest: {
                schema_version: "1.0",
                identity: manifest.identity ?? server.server_key,
                requested_tools: tools.split(",").map((item) => item.trim()).filter(Boolean),
                permissions: permissions.split(",").map((item) => item.trim()).filter(Boolean),
                requested_resources: resourceUris.split("\n").map(value => value.trim()).filter(Boolean),
                requested_prompts: promptNames.split("\n").map(value => value.trim()).filter(Boolean),
                web_tools: Object.fromEntries(Object.entries(manifest.web_tools ?? {}).filter(([name]) => tools.split(",").some((tool) => tool.trim() === name))),
              },
            });
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Label>
              {translateUi("显示名称", "Display name")}
              <Input required value={displayName} onChange={(event) => setDisplayName(event.currentTarget.value)} />
            </Label>
            <Label>
              {translateUi("版本", "Version")}
              <Input required value={version} onChange={(event) => setVersion(event.currentTarget.value)} />
            </Label>
          </div>
          <Label>
            {translateUi("来源", "Source")}
            <Input required value={source} onChange={(event) => setSource(event.currentTarget.value)} />
          </Label>
          <Label>
            Endpoint URL
            <Input required={server.transport === "streamable_http"} value={endpoint} onChange={(event) => setEndpoint(event.currentTarget.value)} />
          </Label>
          <Label>
            工具（逗号分隔）
            <Input value={tools} onChange={(event) => setTools(event.currentTarget.value)} />
          </Label>
          <Label>
            权限（逗号分隔）
            <Input value={permissions} onChange={(event) => setPermissions(event.currentTarget.value)} />
          </Label>
          <Label>审核资源 URI / 模板（每行一个）<Textarea value={resourceUris} onChange={event => setResourceUris(event.target.value)} /></Label>
          <Label>审核提示名称（每行一个）<Textarea value={promptNames} onChange={event => setPromptNames(event.target.value)} /></Label>
          <Label>
            新 Bearer Token（留空则保持不变）
            <Input disabled={clearBearerToken} type="password" value={bearerToken} onChange={(event) => setBearerToken(event.currentTarget.value)} />
          </Label>
          {server.auth_configured ? (
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <Switch checked={clearBearerToken} onCheckedChange={setClearBearerToken} />
              清除现有 Bearer Token
            </label>
          ) : null}
          <DialogFooter>
            <Button disabled={busy} type="submit">
              {busy ? translateUi("保存中…", "Saving…") : translateUi("保存配置", "Save settings")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function BuiltinToolDetailDialog({
  tool,
  onOpenChange,
}: {
  tool: BuiltinNativeTool | null;
  onOpenChange: (open: boolean) => void;
}) {
  useUiLocale();
  const [locale, setLocale] = useState<"zh" | "en">("zh");
  const [copied, setCopied] = useState(false);
  const parametersText = tool
    ? JSON.stringify(tool.parameters, null, 2)
    : "";
  const zhAvailable = Boolean(tool?.description_zh);
  const description =
    locale === "zh" && tool?.description_zh
      ? tool.description_zh
      : tool?.description ?? "";
  const descriptionLabel =
    locale === "zh"
      ? zhAvailable
        ? translateUi("中文", "Chinese")
        : "中文（暂无译文，显示英文原文）"
      : "English";

  return (
    <Dialog onOpenChange={onOpenChange} open={tool !== null}>
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[90vh] overflow-y-auto p-0 sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="sr-only">
            {tool ? `系统工具 · ${tool.tool}` : "系统工具详情"}
          </DialogTitle>
        </DialogHeader>
        {tool ? (
          <div className="space-y-4 p-5">
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-mono text-sm font-semibold">{tool.tool}</p>
                  <Badge variant="secondary">系统</Badge>
                </div>
                <p className="mt-1 font-mono text-xs text-muted-foreground">
                  function: {tool.function_name}
                </p>
              </div>
            </div>

            <div>
              <Tabs
                onValueChange={(value) => setLocale(value as "zh" | "en")}
                value={locale}
              >
                <TabsList>
                  <TabsTrigger value="zh">{descriptionLabel}</TabsTrigger>
                  <TabsTrigger value="en">English</TabsTrigger>
                </TabsList>
                <TabsContent className="mt-3" value="zh">
                  <p className="text-sm leading-relaxed">{description}</p>
                </TabsContent>
                <TabsContent className="mt-3" value="en">
                  <p className="text-sm leading-relaxed">{tool.description}</p>
                </TabsContent>
              </Tabs>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-muted-foreground">
                  parameters（协议内容）
                </p>
                <Button
                  onClick={() => {
                    void navigator.clipboard
                      .writeText(parametersText)
                      .then(() => {
                        setCopied(true);
                        toast.success("已复制 parameters JSON");
                        window.setTimeout(() => setCopied(false), 1500);
                      })
                      .catch(() => toast.error(translateUi("复制失败", "Copy failed")));
                  }}
                  size="xs"
                  variant="ghost"
                >
                  {copied ? translateUi("已复制", "Copied") : translateUi("复制", "Copy")}
                </Button>
              </div>
              <pre className="mt-2 max-h-72 overflow-auto rounded-md bg-muted/60 p-3 font-mono text-xs leading-relaxed">
                {parametersText}
              </pre>
            </div>

            <div>
              <p className="text-xs font-medium text-muted-foreground">{translateUi("权限", "Permissions")}</p>
              {tool.permissions.length ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {tool.permissions.map((permission) => (
                    <Badge key={permission} variant="outline">{permission}</Badge>
                  ))}
                </div>
              ) : (
                <p className="mt-1 text-xs text-muted-foreground">无需额外权限</p>
              )}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function ToolsPage(props: Parameters<typeof ToolsWorkspace>[0]) {
  const { workspaceId = "" } = useParams();
  return <ToolsWorkspace key={workspaceId} {...props} />;
}

function ToolsWorkspace({
  embedded = false,
  focus = "all",
}: {
  embedded?: boolean;
  /** When embedded in the hub, show only skills, only mcp, or both. */
  focus?: "all" | "skills" | "mcp";
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const { workspaceId = "" } = useParams();
  const showMcp = focus === "all" || focus === "mcp";
  const deployment = useDesktopDeployment();
  const isDesktop = isWindowsDesktop(deployment.data);
  const showSkills = focus === "all" || focus === "skills";
  const servers = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "mcp-servers"),
    queryFn: listMcpServers,
  });
  const builtinTools = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "builtin-native-tools"),
    queryFn: listBuiltinNativeTools,
    enabled: showMcp,
  });
  const skills = useQuery({ queryKey: workspaceQueryKey(workspaceId, "skills"), queryFn: listSkills });
  const refreshOfficialSkillsMutation = useMutation({
    mutationFn: refreshOfficialSkills,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "skills") });
    },
  });
  const officialSkillsBootRef = useRef(false);
  useEffect(() => {
    if (
      officialSkillsBootRef.current ||
      !skills.isSuccess ||
      !skills.data ||
      skills.data.length > 0
    ) {
      return;
    }
    officialSkillsBootRef.current = true;
    refreshOfficialSkillsMutation.mutate();
  }, [skills.isSuccess, skills.data, refreshOfficialSkillsMutation]);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "mcp-servers") });
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "skills") });
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "builtin-native-tools") });
  };
  const installMcp = useMutation({
    mutationFn: registerMcpServer,
    onSuccess: () => {
      toast.success("MCP 已注册，请刷新能力并授权");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const installSkillMutation = useMutation({
    mutationFn: installSkill,
    onSuccess: () => {
      toast.success("Skill 已安装，请明确授权后使用");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [skillSearch, setSkillSearch] = useState("");
  const [mcpSearch, setMcpSearch] = useState("");
  const [batchExtBusy, setBatchExtBusy] = useState(false);
  const [viewingBuiltinTool, setViewingBuiltinTool] = useState<BuiltinNativeTool | null>(
    null,
  );
  const [deleteTarget, setDeleteTarget] = useState<Skill | null>(null);
  const [deleteRequest, setDeleteRequest] =
    useState<SkillDeleteRequest | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [deletePassword, setDeletePassword] = useState("");
  const requestSkillDeleteMutation = useMutation({
    mutationFn: (skill: Skill) => requestSkillDeletion(skill.id),
    onSuccess: (request, skill) => {
      setDeleteTarget(skill);
      setDeleteRequest(request);
      setDeleteConfirmation("");
      setDeletePassword("");
    },
    onError: (error) => toast.error(error.message),
  });
  const confirmSkillDeleteMutation = useMutation({
    mutationFn: () => {
      if (!deleteRequest) throw new Error("删除确认请求不存在或已过期");
      return confirmSkillDeletion(
        deleteRequest.id,
        deleteConfirmation,
        deletePassword,
      );
    },
    onSuccess: () => {
      toast.success("Skill 已删除");
      setEditingSkillId(null);
      setDeleteTarget(null);
      setDeleteRequest(null);
      setDeleteConfirmation("");
      setDeletePassword("");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const { confirm, dialog } = useActionConfirmation();
  const updateCheckMutation = useMutation({
    mutationFn: checkSkillUpdate,
    onSuccess: (result) => {
      if (!result.supported) {
        toast.info(result.message || "此 Skill 不支持上游更新检查");
        return;
      }
      if (!result.update_available) {
        toast.success(
          `已是最新（${result.current_commit.slice(0, 12)} @ ${result.checked_ref}）`,
        );
        return;
      }
      confirm({
        title: "升级技能包？",
        description: `发现上游更新：${result.current_commit.slice(0, 12)} → ${result.latest_commit.slice(0, 12)}。升级会替换包内容，需要重新授权。`,
        label: "升级",
        run: () => upgradeSkillMutation.mutate(result.skill_id),
      });
    },
    onError: (error) => toast.error(error.message),
  });
  const upgradeSkillMutation = useMutation({
    mutationFn: upgradeSkill,
    onSuccess: (skill) => {
      toast.success(`已升级到 ${skill.version}，请重新授权`);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const capabilityRefresh = useMutation({
    mutationFn: (serverId: string) => refreshMcpServer(serverId, isDesktop),
    onSuccess: (result) => {
      toast.success(
        result.snapshot.changed
          ? "能力快照已更新，需要重新授权"
          : "能力快照已核验",
      );
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const updateMcpMutation = useMutation({
    mutationFn: ({
      serverId,
      payload,
    }: {
      serverId: string;
      payload: Parameters<typeof updateMcpServer>[1];
    }) => updateMcpServer(serverId, payload),
    onSuccess: () => {
      toast.success("MCP 配置已保存，请重新探测能力");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const deleteMcpMutation = useMutation({
    mutationFn: deleteMcpServer,
    onSuccess: () => {
      toast.success("MCP Server 已删除");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const decide = useMutation({
    mutationFn: ({
      targetType,
      targetId,
      decision,
      permissions,
    }: {
      targetType: "mcp" | "skill";
      targetId: string;
      decision: PermissionDecision;
      permissions: string[];
    }) =>
      targetType === "mcp"
        ? authorizeMcpServer(targetId, decision, permissions)
        : authorizeSkill(targetId, decision, permissions),
    onSuccess: (grant) => {
      const decisionLabel =
        grant.decision === "always"
          ? "已启用（总是允许）"
          : grant.decision === "allow_once"
            ? translateUi("允许一次", "Allow once")
            : translateUi("已禁用", "Disabled");
      toast.success(`权限决定已保存：${decisionLabel}`);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const invokeMcp = useMutation({
    mutationFn: ({
      serverId,
      tool,
      argumentsJson,
    }: {
      serverId: string;
      tool: string;
      argumentsJson: Record<string, unknown>;
    }) => invokeMcpTool(serverId, tool, argumentsJson, isDesktop),
    onSuccess: (invocation) => {
      toast.success(`调用已记录：${invocation.status}`);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const invokeSkillMutation = useMutation({
    mutationFn: invokeSkill,
    onSuccess: (invocation) => {
      toast.success(`Skill 调用已记录：${invocation.status}`);
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const revoke = useMutation({
    mutationFn: ({
      targetType,
      targetId,
    }: {
      targetType: "mcp" | "skill";
      targetId: string;
    }) =>
      targetType === "mcp"
        ? revokeMcpServer(targetId).then(() => undefined)
        : revokeSkill(targetId).then(() => undefined),
    onSuccess: () => {
      toast.success("授权与启用状态已撤销");
      refresh();
    },
    onError: (error) => toast.error(error.message),
  });
  const filteredServers = useMemo(() => {
    const list = servers.data ?? [];
    const q = mcpSearch.trim().toLocaleLowerCase();
    if (!q) return list;
    return list.filter((server) =>
      `${server.display_name} ${server.endpoint_url ?? ""} ${server.discovered_tools.join(" ")}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [mcpSearch, servers.data]);
  const mcpSelection = useListSelection(
    useMemo(() => filteredServers.map((server) => server.id), [filteredServers]),
  );
  const selectedServers = useMemo(
    () => (servers.data ?? []).filter((server) => mcpSelection.selectedIds.has(server.id)),
    [mcpSelection.selectedIds, servers.data],
  );

  const skillKeyword = skillSearch.trim().toLowerCase();
  const filteredOfficialSkills = useMemo(
    () =>
      (skills.data ?? []).filter(
        (skill) =>
          skill.is_official &&
          (!skillKeyword ||
            `${skill.name} ${skill.skill_key} ${skill.source}`.toLowerCase().includes(skillKeyword)),
      ),
    [skillKeyword, skills.data],
  );
  const filteredUserSkills = useMemo(
    () =>
      (skills.data ?? []).filter(
        (skill) =>
          !skill.is_official &&
          (!skillKeyword ||
            `${skill.name} ${skill.skill_key} ${skill.source}`.toLowerCase().includes(skillKeyword)),
      ),
    [skillKeyword, skills.data],
  );
  const skillSelection = useListSelection(
    useMemo(() => filteredUserSkills.map((skill) => skill.id), [filteredUserSkills]),
  );
  const selectedUserSkills = useMemo(
    () =>
      (skills.data ?? []).filter(
        (skill) => !skill.is_official && skillSelection.selectedIds.has(skill.id),
      ),
    [skillSelection.selectedIds, skills.data],
  );

  async function runMcpBatch(mode: "enable" | "disable" | "refresh" | "delete", targets: typeof selectedServers) {
    if (!targets.length || batchExtBusy) return;
    setBatchExtBusy(true);
    try {
      const results = await Promise.allSettled(
        targets.map((server) => {
          if (mode === "enable") return authorizeMcpServer(server.id, "always", server.required_permissions);
          if (mode === "disable") return revokeMcpServer(server.id);
          if (mode === "refresh") return refreshMcpServer(server.id, isDesktop);
          return deleteMcpServer(server.id);
        }),
      );
      const okIds: string[] = [];
      results.forEach((result, index) => {
        if (result.status === "fulfilled") okIds.push(targets[index].id);
      });
      if (mode === "delete") mcpSelection.removeIds(okIds);
      refresh();
      const label = mode === "enable" ? translateUi("启用", "Enable") : mode === "disable" ? translateUi("停用", "Disable") : mode === "refresh" ? "探测" : translateUi("删除", "Delete");
      const failed = targets.length - okIds.length;
      if (failed === 0) toast.success(`已${label} ${okIds.length} 个 MCP 服务`);
      else if (okIds.length > 0) toast.warning(`已${label} ${okIds.length} 个 MCP 服务，${failed} 个失败`);
      else toast.error(`批量${label}失败`);
    } finally {
      setBatchExtBusy(false);
    }
  }

  async function runSkillBatch(mode: "enable" | "disable" | "checkUpdate", targets: Skill[]) {
    if (!targets.length || batchExtBusy) return;
    setBatchExtBusy(true);
    try {
      if (mode === "checkUpdate") {
        const results = await Promise.allSettled(targets.map((skill) => checkSkillUpdate(skill.id)));
        const okCount = results.filter((result) => result.status === "fulfilled").length;
        const updatable = results.filter(
          (result) =>
            result.status === "fulfilled" &&
            result.value.supported &&
            result.value.update_available,
        ).length;
        toast.info(`已检查 ${okCount} 个 Skill，发现 ${updatable} 个可更新`);
        return;
      }
      const results = await Promise.allSettled(
        targets.map((skill) =>
          mode === "enable"
            ? authorizeSkill(skill.id, "always", skill.required_permissions)
            : authorizeSkill(skill.id, "deny", []),
        ),
      );
      const okCount = results.filter((result) => result.status === "fulfilled").length;
      refresh();
      const label = mode === "enable" ? translateUi("启用", "Enable") : translateUi("禁用", "Disable");
      if (okCount === targets.length) toast.success(`已${label} ${okCount} 个 Skill`);
      else if (okCount > 0) toast.warning(`已${label} ${okCount} 个 Skill，${targets.length - okCount} 个失败`);
      else toast.error(`批量${label}失败`);
    } finally {
      setBatchExtBusy(false);
    }
  }

  const queries = [servers, skills, ...(showMcp ? [builtinTools] : [])];
  if (queries.some((query) => query.isPending))
    return embedded ? (
      <LoadingState />
    ) : (
      <PageFrame>
        <LoadingState />
      </PageFrame>
    );
  const queryError = queries.find((query) => query.isError)?.error;
  if (queryError)
    return embedded ? (
      <ErrorState message={queryError.message} />
    ) : (
      <PageFrame>
        <ErrorState message={queryError.message} />
      </PageFrame>
    );

  const actions = (
    <div className="flex flex-wrap gap-2">
      {showMcp ? (
        <InstallMcpDialog
          busy={installMcp.isPending}
          onInstall={(payload) => installMcp.mutate(payload)}
        />
      ) : null}
      {showSkills ? (
        <>
          <AddSkillDialog
            onCreatedPackage={(skill) => {
              setEditingSkillId(skill.id);
              refresh();
            }}
            onInstalled={refresh}
          />
          <InstallSkillDialog
            busy={installSkillMutation.isPending}
            onInstall={(payload) => installSkillMutation.mutate(payload)}
          />
        </>
      ) : null}
    </div>
  );

  const body = (
    <>
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !confirmSkillDeleteMutation.isPending) {
            setDeleteTarget(null);
            setDeleteRequest(null);
            setDeleteConfirmation("");
            setDeletePassword("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>永久删除 Skill</DialogTitle>
            <DialogDescription>
              此操作不可恢复，并可能影响依赖该 Skill 的智能体或工作流。
              必须由你本人完成二次确认；智能体不能代替你点击确认。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <Label>
              输入 Skill 名称“{deleteTarget?.name ?? ""}”
              <Input
                autoComplete="off"
                onChange={(event) =>
                  setDeleteConfirmation(event.currentTarget.value)
                }
                value={deleteConfirmation}
              />
            </Label>
            <Label>
              {translateUi("输入当前账户密码", "Enter your account password")}
              <Input
                autoComplete="current-password"
                onChange={(event) => setDeletePassword(event.currentTarget.value)}
                type="password"
                value={deletePassword}
              />
            </Label>
          </div>
          <DialogFooter>
            <Button
              disabled={
                confirmSkillDeleteMutation.isPending ||
                deleteConfirmation !== (deleteTarget?.name ?? "") ||
                deletePassword.length === 0
              }
              onClick={(event) => {
                if (!event.isTrusted) return;
                confirmSkillDeleteMutation.mutate();
              }}
              variant="destructive"
            >
              {confirmSkillDeleteMutation.isPending
                ? translateUi("正在删除…", "Deleting…")
                : translateUi("由我本人确认永久删除", "I confirm permanent deletion")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {!embedded ? (
        <PageIntro
          actions={actions}
          description="安装、能力刷新、允许一次/总是/拒绝、真实调用、撤销和审计均由服务端工作区控制面执行。本页已并入扩展中心。"
          eyebrow="Tools & skills"
          title="MCP 与 Skills 管理"
        />
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-3">
          {actions}
        </div>
      )}
      {showMcp ? (
      <>
      <Surface className="overflow-hidden">
        <div className="border-b p-5">
          <SectionHeading
            description={`${builtinTools.data?.length ?? 0} 个第一方工具 · 随系统提供，只读`}
            title="LearnGraph 原生工具"
          />
        </div>
        {builtinTools.data?.length ? (
          <div className="grid gap-px bg-border sm:grid-cols-2 lg:grid-cols-3">
            {builtinTools.data.map((tool) => (
              <button
                className="group bg-background p-4 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                key={tool.tool}
                onClick={() => setViewingBuiltinTool(tool)}
                type="button"
              >
                <div className="flex items-start gap-3">
                  <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate font-mono text-sm font-semibold">{tool.tool}</p>
                      <Badge variant="secondary">系统</Badge>
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                      {tool.description_zh ?? tool.description}
                    </p>
                    {tool.permissions.length ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {tool.permissions.map((permission) => (
                          <Badge key={permission} variant="outline">{permission}</Badge>
                        ))}
                      </div>
                    ) : null}
                    <p className="mt-2 text-[11px] text-muted-foreground/70 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                      点击查看协议内容 →
                    </p>
                  </div>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <p className="py-10 text-center text-sm text-muted-foreground">暂无 LearnGraph 原生工具</p>
        )}
      </Surface>
      <Surface className="overflow-hidden">
        <div className="border-b p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SectionHeading
              description={`${servers.data?.length ?? 0} 个用户配置`}
              title="用户配置的 MCP"
            />
            {(servers.data?.length ?? 0) > 0 ? (
              <Button
                aria-pressed={mcpSelection.multiSelect}
                disabled={batchExtBusy}
                onClick={mcpSelection.toggleMultiSelect}
                size="sm"
                type="button"
                variant={mcpSelection.multiSelect ? "secondary" : "outline"}
              >
                <SquareCheck className="size-4" />
                {mcpSelection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
              </Button>
            ) : null}
          </div>
          {(servers.data?.length ?? 0) > 0 ? (
            <ClearableSearchInput
              aria-label="搜索用户 MCP 服务"
              containerClassName="mt-3"
              onChange={setMcpSearch}
              placeholder="搜索 MCP 名称、地址或已探测工具…"
              value={mcpSearch}
            />
          ) : null}
          {mcpSelection.multiSelect && filteredServers.length > 0 ? (
            <div
              aria-label="MCP 批量操作"
              className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border bg-muted/25 px-3 py-2 text-xs"
              role="region"
            >
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  aria-label="全选当前 MCP"
                  checked={mcpSelection.visibleCheckboxState}
                  disabled={batchExtBusy}
                  onCheckedChange={(checked) => mcpSelection.toggleVisible(checked === true)}
                />
                {translateUi("全选当前列表", "Select all listed")}
              </label>
              <span className="tabular-nums text-muted-foreground">
                {translateUi("已选", "Selected ")} {mcpSelection.selectedCount} {translateUi("个", " items")}
              </span>
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                <Button
                  disabled={batchExtBusy || !selectedServers.some((s) => !s.enabled)}
                  onClick={() => void runMcpBatch("enable", selectedServers.filter((s) => !s.enabled))}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  批量启用
                </Button>
                <Button
                  disabled={batchExtBusy || !selectedServers.some((s) => s.enabled)}
                  onClick={() => void runMcpBatch("disable", selectedServers.filter((s) => s.enabled))}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  批量停用
                </Button>
                <Button
                  disabled={batchExtBusy || !selectedServers.length}
                  onClick={() => void runMcpBatch("refresh", selectedServers)}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <RefreshCcw className="size-3" />
                  批量探测
                </Button>
                <Button
                  disabled={batchExtBusy || !selectedServers.length}
                  onClick={() =>
                    confirm({
                      title: `删除选中的 ${selectedServers.length} 个 MCP 服务？`,
                      description: "将同时移除其凭据、能力快照与授权记录。",
                      label: `删除 ${selectedServers.length} 项`,
                      destructive: true,
                      run: () => void runMcpBatch("delete", selectedServers),
                    })
                  }
                  size="xs"
                  type="button"
                  variant="destructive"
                >
                  <Trash2 className="size-3" />
                  {translateUi("批量删除", "Delete selected")}
                </Button>
                {mcpSelection.selectedCount > 0 ? (
                  <Button disabled={batchExtBusy} onClick={mcpSelection.clear} size="xs" type="button" variant="ghost">
                    {translateUi("取消选择", "Deselect")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {servers.data?.length ? (
          filteredServers.length ? (
          <div className="divide-y">
            {filteredServers.map((server) => (
              <div className={`space-y-3 p-5 ${mcpSelection.multiSelect && mcpSelection.selectedIds.has(server.id) ? "bg-primary/5" : ""}`} key={server.id}>
                <div className="flex flex-wrap items-start gap-3">
                  {mcpSelection.multiSelect ? (
                    <Checkbox
                      aria-label={`选择 MCP ${server.display_name}`}
                      className="mt-1"
                      disabled={batchExtBusy}
                      {...mcpSelection.checkboxProps(server.id)}
                    />
                  ) : null}
                  <Network className="mt-1 size-4 text-primary" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{server.display_name}</p>
                      <StatePill status={server.status} />
                    </div>
                    <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                      {server.endpoint_url ?? (isDesktop ? (server.native_launch?.configuration_error ? '本机规范暂时不可读' : server.native_launch?.cwd || '本机启动规范未配置') : 'stdio runner 未配置')}
                    </p>
                    <div className="mt-2 space-y-1.5">
                      <p className="text-[11px] text-muted-foreground">
                        已探测工具（当前快照）
                      </p>
                      <div className="flex flex-wrap gap-1">
                        {server.discovered_tools.map((tool) => (
                          <Badge key={tool} variant="secondary">
                            {tool}
                          </Badge>
                        ))}
                        {!server.discovered_tools.length ? (
                          <span className="text-xs text-muted-foreground">尚未探测</span>
                        ) : null}
                      </div>
                      <p className="text-[11px] text-muted-foreground">
                        已审核调用范围：{server.requested_tools.join("、") || translateUi("无", "None")}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Agent 自动调用：{server.agent_auto_invoke ? translateUi("允许", "Allow") : "禁止"}
                      </p>
                    </div>
                    {server.last_error ? (
                      <p className="mt-2 text-xs text-destructive">
                        {server.last_error}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      disabled={capabilityRefresh.isPending}
                      onClick={() => capabilityRefresh.mutate(server.id)}
                      size="xs"
                      variant="outline"
                    >
                      <RefreshCcw className="size-3" />
                      探测
                    </Button>
                    <InvokeMcpDialog
                      busy={invokeMcp.isPending}
                      onInvoke={(tool, argumentsJson) =>
                        invokeMcp.mutate({
                          serverId: server.id,
                          tool,
                          argumentsJson,
                        })
                      }
                      serverName={server.display_name}
                      tools={server.discovered_tools.filter((tool) =>
                        server.requested_tools.includes(tool),
                      )}
                    />
                    <McpContentControls key={`${server.id}-${server.current_snapshot_id}`} server={server} />
                    <McpStdioControls key={`${server.id}-${server.launch_spec_hash ?? "none"}`} server={server} onChanged={refresh} />
                    <EditMcpDialog
                      busy={updateMcpMutation.isPending}
                      onSave={(payload) =>
                        updateMcpMutation.mutate({ serverId: server.id, payload })
                      }
                      server={server}
                    />
                    <label className="flex cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground">
                      <Switch
                        aria-label={`启用或禁用 ${server.display_name}`}
                        checked={server.enabled}
                        disabled={decide.isPending || revoke.isPending}
                        onCheckedChange={(checked) => {
                          if (checked) {
                            decide.mutate({
                              targetType: "mcp",
                              targetId: server.id,
                              decision: "always",
                              permissions: server.required_permissions,
                            });
                          } else {
                            revoke.mutate({ targetType: "mcp", targetId: server.id });
                          }
                        }}
                      />
                      {server.enabled ? translateUi("已启用", "Enabled") : translateUi("已停用", "Disabled")}
                    </label>
                    <Button
                      className="text-destructive hover:text-destructive"
                      disabled={deleteMcpMutation.isPending}
                      onClick={() => {
                        confirm({ title: `删除「${server.display_name}」？`, description: "将同时移除其凭据、能力快照与授权记录。", label: translateUi("删除", "Delete"), destructive: true, run: () => deleteMcpMutation.mutate(server.id) });
                      }}
                      size="xs"
                      variant="ghost"
                    >
                      <Trash2 className="size-3" />
                      {translateUi("删除", "Delete")}
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
          ) : (
            <p className="py-12 text-center text-sm text-muted-foreground">
              {translateUi("没有匹配「", "No files matching “")}{mcpSearch.trim()}」的 MCP 服务。
            </p>
          )
        ) : (
          <p className="py-12 text-center text-sm text-muted-foreground">
            尚未配置用户 MCP 服务
          </p>
        )}
      </Surface>
      </>
      ) : null}
      {showSkills ? (
      <Surface className="overflow-hidden">
        <div className="border-b p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SectionHeading
              description={`${skills.data?.length ?? 0} 个已安装 · 授权后可用`}
              title="已安装 Skills"
            />
            {filteredUserSkills.length > 0 ? (
              <Button
                aria-pressed={skillSelection.multiSelect}
                disabled={batchExtBusy}
                onClick={skillSelection.toggleMultiSelect}
                size="sm"
                type="button"
                variant={skillSelection.multiSelect ? "secondary" : "outline"}
              >
                <SquareCheck className="size-4" />
                {skillSelection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
              </Button>
            ) : null}
          </div>
          {(skills.data?.length ?? 0) > 0 ? (
            <ClearableSearchInput
              aria-label="搜索已安装 Skills"
              containerClassName="mt-3"
              onChange={setSkillSearch}
              placeholder="搜索名称、skill key、来源…"
              value={skillSearch}
            />
          ) : null}
          {skillSelection.multiSelect && filteredUserSkills.length > 0 ? (
            <div
              aria-label="用户 Skills 批量操作"
              className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border bg-muted/25 px-3 py-2 text-xs"
              role="region"
            >
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  aria-label="全选当前用户 Skills"
                  checked={skillSelection.visibleCheckboxState}
                  disabled={batchExtBusy}
                  onCheckedChange={(checked) => skillSelection.toggleVisible(checked === true)}
                />
                全选用户 Skills ({filteredUserSkills.length})
              </label>
              <span className="tabular-nums text-muted-foreground">
                {translateUi("已选", "Selected ")} {skillSelection.selectedCount} {translateUi("个", " items")}
              </span>
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                <Button
                  disabled={batchExtBusy || !selectedUserSkills.some((s) => s.status !== "enabled")}
                  onClick={() => void runSkillBatch("enable", selectedUserSkills.filter((s) => s.status !== "enabled"))}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  批量启用
                </Button>
                <Button
                  disabled={batchExtBusy || !selectedUserSkills.some((s) => s.status === "enabled")}
                  onClick={() => void runSkillBatch("disable", selectedUserSkills.filter((s) => s.status === "enabled"))}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  批量禁用
                </Button>
                <Button
                  disabled={batchExtBusy || !selectedUserSkills.some((s) => s.origin_type === "github_import")}
                  onClick={() =>
                    void runSkillBatch(
                      "checkUpdate",
                      selectedUserSkills.filter((s) => s.origin_type === "github_import"),
                    )
                  }
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  <RefreshCcw className="size-3" />
                  {translateUi("检查更新", "Check for updates")}
                </Button>
                {skillSelection.selectedCount > 0 ? (
                  <Button disabled={batchExtBusy} onClick={skillSelection.clear} size="xs" type="button" variant="ghost">
                    {translateUi("取消选择", "Deselect")}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
        {skills.data?.length ? (
          (() => {
            const officialSkills = filteredOfficialSkills;
            const userSkills = filteredUserSkills;
            const renderSkillRow = (skill: Skill) => (
              <div
                className={`flex flex-col gap-3 p-4 sm:flex-row sm:items-center ${!skill.is_official && skillSelection.multiSelect && skillSelection.selectedIds.has(skill.id) ? "bg-primary/5" : ""}`}
                key={skill.id}
              >
                {!skill.is_official && skillSelection.multiSelect ? (
                  <Checkbox
                    aria-label={`选择 Skill ${skill.name}`}
                    disabled={batchExtBusy}
                    {...skillSelection.checkboxProps(skill.id)}
                  />
                ) : null}
                <TerminalSquare className="size-4 shrink-0 text-primary" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold">{skill.name}</p>
                    <StatePill status={skill.status} />
                    {skill.is_official ? (
                      <Badge className="gap-1" variant="default">
                        <ShieldCheck className="size-3" />
                        官方
                      </Badge>
                    ) : null}
                    {skill.kind === "agent_skill_package" ||
                    skill.package_format === "skill_md_v1" ? (
                      <Badge variant="secondary">文件包</Badge>
                    ) : (
                      <Badge variant="outline">声明式</Badge>
                    )}
                    {skill.has_scripts ? (
                      <Badge variant="secondary">scripts</Badge>
                    ) : null}
                    {(() => {
                      const scan = (
                        skill.validation_report as {
                          security_scan?: { risk_level?: string };
                        }
                      )?.security_scan;
                      const risk = scan?.risk_level;
                      if (risk !== "high" && risk !== "medium") return null;
                      return (
                        <Badge
                          variant={risk === "high" ? "destructive" : "outline"}
                        >
                          风险{risk === "high" ? "高" : "中"}
                        </Badge>
                      );
                    })()}
                  </div>
                  <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
                    {skill.skill_key} · v{skill.version} · {skill.source}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {skill.is_official ? (
                    <span className="text-xs text-muted-foreground">
                      系统管理 · 自动启用
                    </span>
                  ) : (
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <Switch
                        aria-label={`启用或禁用 ${skill.name}`}
                        checked={skill.status === "enabled"}
                        disabled={decide.isPending}
                        onCheckedChange={(checked) =>
                          decide.mutate({
                            targetType: "skill",
                            targetId: skill.id,
                            decision: checked ? "always" : "deny",
                            permissions: checked
                              ? skill.required_permissions
                              : [],
                          })
                        }
                      />
                      {skill.status === "enabled" ? translateUi("启用", "Enable") : translateUi("禁用", "Disable")}
                    </label>
                  )}
                  {skill.kind === "agent_skill_package" ||
                  skill.package_format === "skill_md_v1" ? (
                    <Button
                      onClick={() => setEditingSkillId(skill.id)}
                      size="xs"
                      variant="outline"
                    >
                      {skill.is_official ? "查看" : translateUi("编辑", "Edit")}
                    </Button>
                  ) : (
                    <Button
                      disabled={invokeSkillMutation.isPending}
                      onClick={() => invokeSkillMutation.mutate(skill.id)}
                      size="xs"
                      variant="outline"
                    >
                      {translateUi("运行", "Run")}
                    </Button>
                  )}
                  <SkillScriptControls key={`${skill.id}-${skill.content_hash}`} skill={skill} workspaceId={workspaceId} />
                  {skill.origin_type === "github_import" ? (
                    <Button
                      disabled={
                        updateCheckMutation.isPending ||
                        upgradeSkillMutation.isPending
                      }
                      onClick={() => updateCheckMutation.mutate(skill.id)}
                      size="xs"
                      variant="outline"
                    >
                      <RefreshCcw className="size-3" />
                      {upgradeSkillMutation.isPending ? "升级中…" : "更新"}
                    </Button>
                  ) : null}
                  {!skill.is_official ? (
                    <Button
                      disabled={requestSkillDeleteMutation.isPending}
                      onClick={() => requestSkillDeleteMutation.mutate(skill)}
                      size="xs"
                      variant="ghost"
                    >
                      <Trash2 className="size-3" />
                      {translateUi("删除", "Delete")}
                    </Button>
                  ) : null}
                </div>
              </div>
            );
            if (!officialSkills.length && !userSkills.length) {
              return (
                <p className="py-12 text-center text-sm text-muted-foreground">
                  {translateUi("没有匹配「", "No files matching “")}{skillSearch.trim()}」的 Skill。
                </p>
              );
            }
            return (
              <div className="max-h-[420px] overflow-y-auto">
                {officialSkills.length ? (
                  <div>
                    <p className="border-b bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground">
                      官方 Skills · LearnGraph 内置工作流（图谱生成、路线规划、复习等，系统管理）
                    </p>
                    <div className="divide-y">
                      {officialSkills.map(renderSkillRow)}
                    </div>
                  </div>
                ) : null}
                {userSkills.length ? (
                  <div>
                    <p className="border-y bg-muted/40 px-4 py-2 text-xs font-medium text-muted-foreground">
                      用户 Skills · 市场安装 / 导入 / 自建
                    </p>
                    <div className="divide-y">{userSkills.map(renderSkillRow)}</div>
                  </div>
                ) : null}
              </div>
            );
          })()
        ) : (
          <p className="py-12 text-center text-sm text-muted-foreground">
            尚未安装 Skill。可从市场安装，或创建文件包 / 声明式 Skill。
          </p>
        )}
      </Surface>
      ) : null}
      {showSkills
        ? (() => {
            const skill = skills.data?.find(
              (item) => item.id === editingSkillId,
            );
            return (
              <Dialog
                onOpenChange={(nextOpen) => {
                  if (!nextOpen) setEditingSkillId(null);
                }}
                open={Boolean(skill)}
              >
                <DialogContent
                  aria-describedby={undefined}
                  className="max-h-[90vh] overflow-y-auto p-0 sm:max-w-4xl [&>.surface]:rounded-none [&>.surface]:border-0 [&>.surface]:shadow-none"
                >
                  <DialogTitle className="sr-only">
                    {skill ? `文件包 · ${skill.name}` : "Skill 详情"}
                  </DialogTitle>
                  {skill ? (
                    <SkillPackageEditor
                      key={skill.id}
                      skill={skill}
                    />
                  ) : null}
                </DialogContent>
              </Dialog>
            );
          })()
        : null}
      {dialog}
      <BuiltinToolDetailDialog
        onOpenChange={(open) => {
          if (!open) setViewingBuiltinTool(null);
        }}
        tool={viewingBuiltinTool}
      />
    </>
  );
  if (embedded) return <div className="space-y-5">{body}</div>;
  return <PageFrame>{body}</PageFrame>;
}

