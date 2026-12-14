import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Network, Pencil } from "lucide-react";
import { updateMcpServer } from "@/api/control";
import { approveMcpCommand, connectMcpOAuth, refreshMcpServer, registerMcpServer } from "@/api/extensions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/lib/notifications";
import type { MCPServer, MCPServerCreate, McpRegistryDetail } from "@/types/extensions";
import { McpMarketPanel } from "./mcp-market-panel";

type Transport = MCPServerCreate["transport"];
const selectStyle = "h-9 w-full rounded-lg border border-input bg-background px-3 text-sm text-foreground";
const labelStyle = "grid min-w-0 gap-2 text-sm font-medium";

function parseHeaders(text: string) {
  const entries: [string, string][] = [];
  const seen = new Set<string>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const separator = line.indexOf("=");
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (separator < 1 || !name || !value) throw new Error(`Headers 第 ${index + 1} 行请使用 key=VALUE`);
    if (seen.has(name.toLowerCase())) throw new Error(`Headers 第 ${index + 1} 行的名称重复`);
    entries.push([name, value]);
    seen.add(name.toLowerCase());
  }
  return Object.fromEntries(entries);
}

// Preserve Windows paths and quoted arguments without evaluating shell syntax.
function parseCommand(line: string) {
  const args: string[] = [];
  let quote = "";
  let part = "";
  for (const ch of line.trim()) {
    if (quote) {
      if (ch === quote) quote = "";
      else part += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (part) args.push(part);
      part = "";
    } else part += ch;
  }
  if (quote) throw new Error("请补全启动命令中的引号");
  if (part) args.push(part);
  if (!args.length) throw new Error("请输入启动命令");
  return args;
}

export function McpConnectionDialog({ server, onChanged }: { server?: MCPServer; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [market, setMarket] = useState(false);
  return <Dialog open={open} onOpenChange={value => { setOpen(value); setMarket(false); }}>
    <DialogTrigger asChild>
      {server ? <Button size="xs" variant="outline"><Pencil className="size-3" />编辑</Button>
        : <Button size="sm"><Network className="size-4" />添加 MCP</Button>}
    </DialogTrigger>
    <DialogContent className={`max-h-[92dvh] grid-cols-[minmax(0,1fr)] overflow-y-auto ${market ? "sm:max-w-5xl" : "sm:max-w-xl"}`}>
      <DialogHeader>
        <DialogTitle>{server ? "编辑 MCP" : "添加 MCP"}</DialogTitle>
        <DialogDescription>连接后自动扫描工具，启用后允许 Agent 调用。</DialogDescription>
      </DialogHeader>
      {open && <ConnectionForm server={server} market={market} setMarket={setMarket} close={() => setOpen(false)} onChanged={onChanged} />}
    </DialogContent>
  </Dialog>;
}

interface FormProps {
  server?: MCPServer;
  market: boolean;
  setMarket: (value: boolean) => void;
  close: () => void;
  onChanged: () => void;
}

function ConnectionForm({ server, market, setMarket, close, onChanged }: FormProps) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(server?.display_name ?? "");
  const [transport, setTransport] = useState<Transport>((server?.transport as Transport) ?? "streamable_http");
  const [endpoint, setEndpoint] = useState(server?.endpoint_url ?? "");
  const initialCommand = server?.launch_command?.map(arg => /[\s']/.test(arg) ? `"${arg}"` : arg).join(" ") ?? "";
  const [command, setCommand] = useState(initialCommand);
  const [headers, setHeaders] = useState("");
  const [clearHeaders, setClearHeaders] = useState(false);
  const [oauth, setOAuth] = useState(server?.auth_mode === "oauth2.1");
  const [scope, setScope] = useState(server?.scope ?? "");
  const [clientId, setClientId] = useState(server?.client_id ?? "");
  const [error, setError] = useState("");
  const stdio = transport === "stdio";
  const savedHeaders = [...(server?.header_names ?? [])];
  if (server?.auth_configured && server.auth_mode !== "oauth2.1") savedHeaders.push("Authorization");

  function selectMarket({ item }: McpRegistryDetail) {
    setName(item.title || item.name.split("/").pop() || item.name);
    setEndpoint(item.endpoint_url ?? "");
    setTransport("streamable_http");
    setHeaders("");
    setScope("");
    setClientId("");
    setOAuth(false);
    setMarket(false);
    setError("");
  }

  const save = useMutation({
    mutationFn: async (payload: MCPServerCreate) => {
      let saved = server ? await updateMcpServer(server.id, payload) : await registerMcpServer(payload);
      if (saved.transport === "stdio" && JSON.stringify(saved.launch_command) !== JSON.stringify(payload.command)) {
        toast.error(saved.last_error || "启动命令发生变化，请重新确认");
        return;
      }
      if (saved.transport === "stdio" && saved.launch_status !== "approved") {
        try {
          await approveMcpCommand(saved);
          saved = (await refreshMcpServer(saved.id, true)).server;
        } catch (err) {
          toast.error(`命令已保存，启动或扫描失败。${(err as Error).message}`);
          return;
        }
      }
      if (saved.auth_mode === "oauth2.1" && !saved.auth_configured) {
        try {
          const result = await connectMcpOAuth(saved.id);
          return result.authorization_url;
        } catch (err) {
          toast.error(`连接已保存。${(err as Error).message}`);
          return;
        }
      }
      if (saved.last_error) toast.error(`连接已保存，扫描失败。${saved.last_error}`);
      else toast.success(`已扫描到 ${saved.discovered_tools.length} 个工具`);
    },
    onSuccess: url => {
      onChanged();
      void queryClient.invalidateQueries({queryKey: ["mcp-snapshots"]});
      void queryClient.invalidateQueries({queryKey: ["mcp-server"]});
      if (!url) close();
    },
    onError: err => setError(err.message),
    gcTime: 0,
  });

  function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      if (!name.trim()) throw new Error("请输入 MCP 名称");
      const payload: MCPServerCreate = { display_name: name.trim(), transport };
      if (stdio) {
        payload.command = server?.launch_command?.length && command === initialCommand ? server.launch_command : parseCommand(command);
      } else {
        payload.endpoint_url = endpoint.trim();
        payload.auth_mode = oauth ? "oauth2.1" : "none";
        if (headers.trim() || clearHeaders) payload.headers = parseHeaders(headers);
        if (oauth) {
          payload.scope = scope.trim() || null;
          payload.client_id = clientId.trim() || null;
        }
      }
      save.mutate(payload);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (save.data) return <div className="flex justify-end gap-2">
    <Button variant="outline" onClick={close}>关闭</Button>
    <Button asChild><a target="_blank" rel="noopener noreferrer" href={save.data} onClick={close}>前往 OAuth 授权<ExternalLink className="size-4" /></a></Button>
  </div>;

  const form = <form onSubmit={submit} className="min-w-0 space-y-4">
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">
      <Label className={labelStyle}>名称
        <Input required maxLength={160} placeholder="例如，团队知识库" value={name} onChange={e => setName(e.target.value)} />
      </Label>
      <Label className={labelStyle}>传输方式
        <select className={selectStyle} value={transport} onChange={e => setTransport(e.target.value as Transport)}>
          {server?.transport !== "stdio" && <option value="streamable_http">Streamable HTTP</option>}
          {(!server || stdio) && <option value="stdio">stdio（子进程）</option>}
          {server?.transport !== "stdio" && <option value="legacy_http_sse">Legacy HTTP+SSE</option>}
        </select>
      </Label>
    </div>
    {stdio ? <div className="space-y-2">
      <Label className={labelStyle}>启动命令
        <Input required className="font-mono" dir="ltr" spellCheck={false} placeholder={'python "C:\\MCP\\server.py"'} value={command} onChange={e => setCommand(e.target.value)} />
      </Label>
      <p className="text-xs leading-5 text-muted-foreground">保存时将运行这条命令以扫描工具。Windows 桌面端会以当前用户身份启动子进程。</p>
    </div> : <>
      <Label className={labelStyle}>URL（HTTP Endpoint）
        <Input required type="url" maxLength={1000} dir="ltr" spellCheck={false} placeholder={transport === "legacy_http_sse" ? "https://example.com/sse" : "https://example.com/mcp"} value={endpoint} onChange={e => setEndpoint(e.target.value)} />
      </Label>
      <div className="space-y-2">
        <Label className={labelStyle}>Headers（可选，每行 key=VALUE）
          <Textarea className="min-h-20 font-mono text-xs" dir="ltr" spellCheck={false} autoComplete="off" value={headers} onChange={e => { setHeaders(e.target.value); setClearHeaders(false); }} placeholder={oauth ? "X-Workspace=demo" : "Authorization=Bearer …\nX-Workspace=demo"} />
        </Label>
        {!!savedHeaders.length && <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="break-all">{clearHeaders || endpoint.trim() !== server?.endpoint_url ? "保存后清除旧请求头" : `已保存 ${savedHeaders.join("、")}。留空保留，填写后整体替换。`}</span>
          {!headers && <Button type="button" size="xs" variant="ghost" onClick={() => setClearHeaders(!clearHeaders)}>{clearHeaders ? "撤销" : "清除"}</Button>}
        </div>}
      </div>
      <Label className={labelStyle}>鉴权方式
        <select className={selectStyle} value={oauth ? "oauth2.1" : "none"} onChange={e => setOAuth(e.target.value === "oauth2.1")}>
          <option value="none">None（仅使用上方 Headers）</option>
          <option value="oauth2.1">OAuth 2.1</option>
        </select>
      </Label>
      {oauth && <div className="grid gap-4 sm:grid-cols-2">
        <Label className={labelStyle}>Scope（可选）<Input dir="ltr" maxLength={500} placeholder="使用服务器声明的 scope" value={scope} onChange={e => setScope(e.target.value)} /></Label>
        <Label className={labelStyle}>Client ID（可选）<Input dir="ltr" maxLength={200} placeholder="自动动态注册" value={clientId} onChange={e => setClientId(e.target.value)} /></Label>
      </div>}
    </>}
    {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    <div className="flex justify-end gap-2 border-t pt-4">
      <Button type="button" variant="outline" onClick={close}>取消</Button>
      <Button type="submit" disabled={save.isPending}>{save.isPending ? "连接中…" : stdio ? "保存并运行扫描" : oauth ? "保存并连接" : "保存并扫描工具"}</Button>
    </div>
  </form>;
  if (server) return form;
  return <Tabs value={market ? "market" : "manual"} onValueChange={value => setMarket(value === "market")}>
    <TabsList><TabsTrigger value="manual">手动添加</TabsTrigger><TabsTrigger value="market">MCP 市场</TabsTrigger></TabsList>
    <TabsContent value="manual" className="pt-4">{form}</TabsContent>
    <TabsContent value="market" className="pt-4"><McpMarketPanel onSelect={selectMarket} /></TabsContent>
  </Tabs>;
}

export function McpOAuthButton({ server, onChanged }: { server: MCPServer; onChanged: () => void }) {
  const connect = useMutation({ mutationFn: () => connectMcpOAuth(server.id), onSuccess: onChanged,
    onError: error => toast.error(error.message) });
  if (server.auth_mode !== "oauth2.1") return null;
  if (server.oauth_pending && connect.data) return <Button size="xs" asChild>
    <a href={connect.data.authorization_url} target="_blank" rel="noopener noreferrer">前往 OAuth 授权<ExternalLink className="size-3" /></a>
  </Button>;
  return <Button size="xs" variant="outline" disabled={connect.isPending} onClick={() => connect.mutate()}>
    {server.auth_configured ? "重新授权" : "连接 OAuth"}
  </Button>;
}
