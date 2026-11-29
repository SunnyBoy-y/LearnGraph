import { useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient, ApiError } from "@/api/client";
import { fileStreamUrl, getFile } from "@/api/files";
import { Button } from "@/components/ui/button";

type Value = string | number | boolean | string[] | null;
type Action = "submit" | "approve" | "edit" | "reject";
type Field = { key: string; kind: string; label: string; required?: boolean; default?: Value; minimum?: number; maximum?: number; max_length?: number; options?: { value: string; label: string }[] };
type Result = { status: string; revision?: number; result?: { action: Action; note: string; values: Record<string, Value> }; resumed?: boolean; used?: number; total?: number; summary?: string; unit?: "percent"; stage?: string };
type Media = { file_id: string; kind: "image" | "audio" | "video" };
const control = "w-full min-w-0 rounded-md border border-input bg-background px-2.5 py-1.5 text-sm";
const labels = { submit: "提交", approve: "确认", edit: "提交修改", reject: "驳回" };
const states: Record<string, string> = { queued: "排队中", running: "执行中", pausing: "暂停中", clearing: "清除中", paused: "已暂停", blocked: "等待处理", completed: "已完成", succeeded: "已完成", failed: "执行失败", cancelled: "已取消", budget_exhausted: "已达到轮次上限", unavailable: "任务已不可用" };
const active = new Set(["queued", "running", "pausing", "clearing", "paused", "blocked"]);
const text = (value: unknown) => typeof value === "string" ? value : "";
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function FieldControl({ field, value, set }: { field: Field; value: Value; set: (value: Value) => void }) {
  const id = useId();
  const title = <>{field.label}{field.required ? " *" : ""}</>;
  const options = field.options ?? [];
  if (field.kind === "multiselect" || field.kind === "radio") return <fieldset className="space-y-1">
    <legend className="font-medium">{title}</legend>
    {options.map(option => <label key={option.value} className="flex items-center gap-2">
      <input name={id} type={field.kind === "radio" ? "radio" : "checkbox"} required={field.kind === "radio" && field.required}
        checked={field.kind === "radio" ? value === option.value : Array.isArray(value) && value.includes(option.value)}
        onChange={event => set(field.kind === "radio" ? option.value : event.target.checked ? [...(Array.isArray(value) ? value : []), option.value] : (Array.isArray(value) ? value : []).filter(v => v !== option.value))} />{option.label}
    </label>)}
  </fieldset>;
  if (field.kind === "switch" || field.kind === "checkbox") return <label className="flex items-center gap-2 font-medium"><input type="checkbox" role={field.kind === "switch" ? "switch" : undefined} checked={value === true} required={field.kind === "checkbox" && field.required} onChange={event => set(event.target.checked)} />{title}</label>;
  const stringValue = typeof value === "string" || typeof value === "number" ? value : "";
  const slider = field.kind === "slider";
  return <div className="space-y-1">
    <label htmlFor={id} className="font-medium">{title}</label>
    {field.kind === "select" ? <select id={id} className={control} value={stringValue} required={field.required} onChange={event => set(event.target.value || null)}><option value="">请选择</option>{options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
      : field.kind === "textarea" ? <textarea id={id} className={control} value={stringValue} maxLength={field.max_length} required={field.required} onChange={event => set(event.target.value)} />
      : <><input id={id} className={slider ? "w-full accent-primary" : control} type={slider ? "range" : field.kind} min={field.minimum} max={field.maximum} step={slider || field.kind === "number" ? "any" : undefined}
          maxLength={field.max_length} required={field.required} value={stringValue} onChange={event => set(slider || field.kind === "number" ? event.target.value === "" ? null : event.target.valueAsNumber : event.target.value)} />{slider && <output htmlFor={id}>{stringValue}</output>}</>}
  </div>;
}

export function InteractiveCard({ partId, workspaceId, resource }: { partId: string; workspaceId: string; resource: Record<string, unknown> }) {
  const fields = (Array.isArray(resource.fields) ? resource.fields : []) as Field[];
  const review = resource.kind === "review";
  const progress = resource.kind === "progress";
  const key = ["native-card", workspaceId, partId];
  const path = `/sessions/widgets/${encodeURIComponent(partId)}`;
  const client = useQueryClient();
  const editingId = useId();
  const query = useQuery({ queryKey: key, queryFn: ({signal}) => apiClient.get<Result>(path, {signal}),
    refetchInterval: ({state}) => progress && state.data && active.has(state.data.status) || state.data?.status === "waiting" ? 2000 : false,
    retry: false });
  const [values, setValues] = useState<Record<string, Value>>(() => Object.fromEntries(fields.map(field => [field.key, field.default ?? (field.kind === "slider" ? field.minimum ?? null : ["checkbox", "switch"].includes(field.kind) ? false : null)])));
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<"edit" | "reject" | null>(null);
  const retry = useRef({ signature: "", id: "" });
  const mutation = useMutation({ mutationFn: ({action, revision}: {action: Action; revision: number}) => {
    const body = { action, revision, values: action === "reject" ? {} : values, note: action === "edit" || action === "reject" ? note : "" };
    const signature = JSON.stringify(body);
    if (retry.current.signature !== signature) {
      const id = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
      retry.current = { signature, id };
    }
    return apiClient.post<Result>(`${path}/action`, { ...body, request_id: retry.current.id });
  }, onSuccess: data => client.setQueryData(key, data), onError: error => {
    if (error instanceof ApiError && error.status === 409) void client.invalidateQueries({ queryKey: key });
  } });
  const data = query.data;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (data?.revision && !mutation.isPending) mutation.mutate({action: mode ?? (review ? "approve" : "submit"), revision: data.revision});
  };
  return <div className="space-y-2 px-3 pb-3 text-sm">
    <h4 className="font-medium break-words">{text(resource.title)}</h4>
    {text(resource.description) && <p className="whitespace-pre-wrap break-words text-muted-foreground">{text(resource.description)}</p>}
    {query.isError ? <div role="alert">无法加载卡片状态。 <Button type="button" size="sm" variant="ghost" onClick={() => void query.refetch()}>重试</Button></div>
      : !data ? <p role="status" className="text-muted-foreground">正在加载…</p>
      : progress ? <div role="status" className="space-y-1"><p>{states[data.status] ?? data.status}{data.total ? data.unit === "percent" ? ` · ${data.used}%` : ` · ${data.used}/${data.total} 轮` : ""}</p>{data.total ? <progress className="w-full accent-primary" aria-label={data.unit === "percent" ? "任务完成百分比" : "已用轮次"} value={data.used} max={data.total} /> : null}{data.summary && <p className="whitespace-pre-wrap break-words text-muted-foreground">{data.summary}</p>}</div>
      : data.result ? <div role="status" className="space-y-1 border-t pt-2"><p>已{labels[data.result.action]}{data.resumed ? " · 后续任务已入队" : ""}</p>
        {fields.map(field => { const value = data.result?.values[field.key]; return value == null ? null : <p key={field.key} className="break-words">{field.label}：{Array.isArray(value) ? value.map(v => field.options?.find(o => o.value === v)?.label ?? v).join("、") : typeof value === "boolean" ? value ? "是" : "否" : field.options?.find(o => o.value === value)?.label ?? value}</p>; })}
        {data.result.note && <p className="whitespace-pre-wrap break-words">{data.result.note}</p>}</div>
      : data.status === "waiting" ? <p role="status">正在保存任务检查点…</p>
      : data.status !== "pending" ? <p>此卡片现在不可操作。</p>
      : <form onSubmit={submit} noValidate={mode === "reject"} className="space-y-3 border-t pt-3">
        {review && <div className="flex flex-wrap gap-2">{mode ? <Button type="button" size="sm" variant="ghost" onClick={() => { setMode(null); setNote(""); setValues(Object.fromEntries(fields.map(field => [field.key, field.default ?? null]))); }}>返回审核</Button> : <><Button type="button" size="sm" variant="outline" onClick={() => setMode("edit")}>修改</Button><Button type="button" size="sm" variant="outline" onClick={() => setMode("reject")}>驳回</Button></>}</div>}
        {(!review || mode === "edit") && fields.map(field => <FieldControl key={field.key} field={field} value={values[field.key]} set={value => setValues(previous => ({...previous, [field.key]: value}))} />)}
        {review && !mode && fields.map(field => values[field.key] == null ? null : <p key={field.key} className="break-words">{field.label}：{Array.isArray(values[field.key]) ? (values[field.key] as string[]).map(value => field.options?.find(o => o.value === value)?.label ?? value).join("、") : typeof values[field.key] === "boolean" ? values[field.key] ? "是" : "否" : field.options?.find(o => o.value === values[field.key])?.label ?? values[field.key]}</p>)}
        {mode && <div className="space-y-1"><label htmlFor={editingId}>{mode === "edit" ? "修改说明" : "驳回理由（可选）"}</label><textarea id={editingId} className={control} maxLength={1600} required={mode === "edit" && fields.length === 0} value={note} onChange={event => setNote(event.target.value)} /></div>}
        <Button type="submit" size="sm" disabled={mutation.isPending}>{mutation.isPending ? "正在提交…" : labels[mode ?? (review ? "approve" : "submit")]}</Button>
      </form>}
    {mutation.isError && !data?.result && <p role="alert" className="text-destructive">{mutation.error instanceof ApiError ? mutation.error.message : "提交失败，请重试。"}</p>}
  </div>;
}

function MediaItem({ item, workspaceId }: { item: Media; workspaceId: string }) {
  const media = useQuery({ queryKey: ["native-card-media", workspaceId, item.file_id], queryFn: async ({signal}) => {
    const [file, url] = await Promise.all([getFile(item.file_id, {signal}), fileStreamUrl(item.file_id, {signal})]);
    if (!file.mime_type.startsWith(`${item.kind}/`)) throw new Error("Unexpected media type");
    return { name: file.original_name, url };
  }, retry: false, gcTime: 0 });
  const [failed, setFailed] = useState(false);
  if (media.isError || failed) return <p role="alert">媒体不可用。 <Button type="button" size="sm" variant="ghost" onClick={() => { setFailed(false); void media.refetch(); }}>重试</Button></p>;
  if (!media.data) return <p role="status">正在载入媒体…</p>;
  const { name, url } = media.data;
  return <figure className="space-y-1 border-t pt-2">
    <figcaption className="break-words text-muted-foreground">{name}</figcaption>
    {item.kind === "image" ? <img className="max-h-[28rem] max-w-full rounded-md object-contain" loading="lazy" src={url} alt={name} onError={() => setFailed(true)} />
      : item.kind === "audio" ? <audio className="w-full" controls preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} />
      : <video className="max-h-[28rem] max-w-full rounded-md" controls playsInline preload="metadata" src={url} aria-label={name} onError={() => setFailed(true)} />}
  </figure>;
}

export function MediaCard({ resource, workspaceId }: { resource: Record<string, unknown>; workspaceId: string }) {
  const items = (Array.isArray(resource.items) ? resource.items : []) as Media[];
  return <div className="space-y-2 px-3 pb-3 text-sm"><h4 className="font-medium break-words">{text(resource.title)}</h4>{text(resource.description) && <p className="whitespace-pre-wrap break-words">{text(resource.description)}</p>}{items.map(item => <MediaItem key={item.file_id} item={item} workspaceId={workspaceId} />)}</div>;
}
