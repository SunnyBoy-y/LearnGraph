import { z } from "zod";
import { parseIllustrationSvg } from "./safe-illustration";
import { isDataBinding, parseDataPath, readDataPath } from "./data-model-store";
import { railIconSchema, railTypes } from "@/genui/rail-list-schema";

const RESERVED_DATA_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isValidDataModel(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  let nodes = 0;
  const walk = (value: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > 1000 || depth > 8) return false;
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value) && Math.abs(value) <= 1e15;
    if (typeof value === "string") return value.length <= 16000;
    if (Array.isArray(value)) {
      if (value.length > 500) return false;
      return value.every((item) => walk(item, depth + 1));
    }
    if (typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 200) return false;
      return entries.every(
        ([k, v]) => k.length > 0 && k.length <= 100 && !RESERVED_DATA_KEYS.has(k) && walk(v, depth + 1),
      );
    }
    return false;
  };
  return walk(data, 0);
}

const id = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .refine(
    (value) => !["__proto__", "prototype", "constructor"].includes(value),
  );
const scalar = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const sourceKey = z.string().min(1).max(100).refine(value => !["__proto__", "prototype", "constructor"].includes(value));
const column = z
  .object({ key: id, label: z.string().min(1).max(100) })
  .strict();
const row = z
  .object({
    id,
    label: z.string().max(240).default(""),
    values: z
      .record(id, scalar)
      .refine((value) => Object.keys(value).length <= 12),
  })
  .strict();
const node = z
  .object({
    id,
    label: z.string().min(1).max(120),
    description: z.string().max(2000).default(""),
    group: z.string().max(80).default(""),
  })
  .strict();
const edge = z
  .object({
    id,
    source: id,
    target: id,
    label: z.string().max(120).default(""),
  })
  .strict();
const item = z
  .object({
    id,
    label: z.string().min(1).max(120),
    icon: railIconSchema.nullish(),
    value: scalar.default(null),
    description: z.string().max(2000).default(""),
    date: z.string().max(80).default(""),
  })
  .strict();

const publicMediaURL = z.string().max(2000).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && !/[[\]:]/.test(url.hostname) &&
      !/^\d+(?:\.\d+)*$/.test(url.hostname) &&
      !/(^|\.)(localhost|local|internal|test|invalid)$/.test(url.hostname) &&
      url.hostname.includes(".") && !/\.svg(?:$|[?#])/i.test(url.pathname);
  } catch { return false; }
});
export const imageBlockLayoutSchema = z.enum([
  "gallery",
  "bento",
  "image_text",
  "comparison",
  "figure",
  "thumbnail",
]);
export type ImageBlockLayout = z.infer<typeof imageBlockLayoutSchema>;

export const imageBlockAspectRatioSchema = z.enum(["16:9", "4:3", "1:1", "auto"]);
export type ImageBlockAspectRatio = z.infer<typeof imageBlockAspectRatioSchema>;

const resourceStateSchema = z.enum(["pending", "ready", "unavailable"]);
const resourceReasonSchema = z.enum([
  "",
  "ready",
  "no_results",
  "search_failed",
  "download_failed",
  "timeout",
  "disabled",
  "provider_unavailable",
  "capacity",
  "storage_failed",
]);

export const mediaItemSchema = z
  .object({
    url: publicMediaURL,
    image_id: id.nullish(),
    file_id: id.nullish(),
    thumbnail_url: z.union([publicMediaURL, z.literal("")]).default(""),
    source_url: z.union([publicMediaURL, z.literal("")]).default(""),
    title: z.string().max(500).default(""),
    caption: z.string().max(500).default(""),
    attribution: z.string().max(500).default(""),
    provider: z.string().max(80).default(""),
    license: z.string().max(200).default(""),
    query: z.string().max(200).default(""),
    width: z.number().int().positive().max(100000).nullish(),
    height: z.number().int().positive().max(100000).nullish(),
    status: z.enum(["pending", "ready", "failed", "unavailable"]).default("ready"),
  })
  .strict();
export type MediaItem = z.infer<typeof mediaItemSchema>;

export const imageBlockItemSchema = z
  .object({
    id,
    image_id: id.nullish(),
    query: z.string().max(500).default(""),
    query_alternatives: z.array(z.string().min(1).max(150)).max(2).default([]),
    title: z.string().max(240).default(""),
    description: z.string().max(1000).default(""),
    tag: z.string().max(120).default(""),
    alt: z.string().max(500).default(""),
    caption: z.string().max(1000).default(""),
    media: mediaItemSchema.nullish(),
    resource_state: resourceStateSchema.default("pending"),
    resource_reason: resourceReasonSchema.default(""),
  })
  .strict();
export type ImageBlockItem = z.infer<typeof imageBlockItemSchema>;

export const documentNodeSchema = z.object({
  id, parent_id: id.nullish(),
  state: z.enum(["pending", "streaming", "completed", "error"]).default("completed"),
  revision: z.number().int().nonnegative().default(0),
  type: z.enum(["paragraph", "heading", "caption", "list", "quote", "code", "math", "table", "divider",
    "image", "image_group", "gallery", "image_block", "figure", "svg", "chart", "diagram", "graph", "timeline",
    "metric", "simulation", "interactive", "section", "stack", "row", "column", "columns", "grid", "card", "media_text", "tabs", "accordion",
    "feature_list", "step_list", "status_list", "rail_item", "icon"]),
  text: z.string().max(16000).default(""), label: z.string().max(240).default(""),
  level: z.number().int().min(2).max(6).default(3), columns: z.number().int().min(1).max(3).default(2),
  align: z.enum(["start", "center", "end"]).default("start"), width: z.enum(["reading", "full"]).default("reading"),
  weight: z.number().int().min(1).max(6).default(1),
  image_variant: z.enum(["default", "hero", "thumbnail", "compact", "wide"]).default("default"),
  image_layout: imageBlockLayoutSchema.nullish(),
  aspect_ratio: imageBlockAspectRatioSchema.default("auto"),
  fit: z.enum(["contain", "cover", "scale-down"]).default("contain"),
  max_images: z.number().int().min(1).max(12).nullish(),
  language: z.string().max(40).regex(/^[a-zA-Z0-9_+#.-]*$/).default(""),
  query: z.string().max(500).default(""), alt: z.string().max(500).default(""), caption: z.string().max(1000).default(""),
  svg: z.string().max(24000).default("").refine(value => !value || parseIllustrationSvg(value) !== null, "Unsafe SVG"),
  display_mode: z.enum(["inline", "artifact"]).default("inline"),
  query_alternatives: z.array(z.string().min(1).max(150)).max(2).default([]),
  fallback_svg: z.string().max(24000).default("").refine(value => !value || parseIllustrationSvg(value) !== null, "Unsafe illustration SVG"),
  engine: z.enum(["chase", "quadratic", "sort_steps"]).default("chase"),
  inline: z.boolean().default(false),
  values: z.array(z.number().finite().min(-1000).max(1000)).max(30).default([]),
  visual: z.record(z.string(), z.unknown()).nullish(),
  icon: railIconSchema.nullish(),
  item_status: z.enum(["pending", "active", "completed", "error"]).nullish(),
  image_items: z.array(imageBlockItemSchema).max(12).default([]),
  media: z.array(mediaItemSchema).max(12).default([]),
  resource_state: resourceStateSchema.default("pending"),
  resource_reason: resourceReasonSchema.default(""),
}).strict().superRefine((node, ctx) => {
  if (node.type === "icon" && node.icon == null) ctx.addIssue({code: "custom", message: "Standalone icon nodes require an icon"});
  if (node.type !== "rail_item" && node.item_status != null) ctx.addIssue({code: "custom", message: "item_status belongs to rail items"});
  if (node.svg && node.type !== "svg") ctx.addIssue({code: "custom", message: "svg belongs to svg nodes"});
  if (node.display_mode !== "inline" && node.type !== "svg") ctx.addIssue({code: "custom", message: "display_mode belongs to svg nodes"});
  if (node.image_layout != null && node.type !== "image_block") ctx.addIssue({code: "custom", message: "image_layout belongs to image_block nodes"});
  if (node.image_items.length > 0 && node.type !== "image_block") ctx.addIssue({code: "custom", message: "image_items belongs to image_block nodes"});
  if (node.image_variant !== "default" && !["image", "image_group", "gallery", "image_block", "figure"].includes(node.type)) {
    ctx.addIssue({code: "custom", message: "image_variant belongs to image or figure nodes"});
  }
  if (node.fit !== "contain" && !["image", "image_group", "gallery", "image_block", "figure"].includes(node.type)) {
    ctx.addIssue({code: "custom", message: "fit belongs to image or figure nodes"});
  }
});
export type DocumentNode = z.infer<typeof documentNodeSchema>;
const layoutTypes = new Set(["section", "stack", "row", "column", "columns", "grid", "card", "media_text", "tabs", "accordion", "figure", ...railTypes]);

const checkRuleSchema = z.object({
  id,
  fn: z.enum([
    "required", "non_empty", "min_length", "max_length",
    "min_value", "max_value", "range", "one_of",
    "gt", "gte", "lt", "lte", "eq", "ne", "is_finite_number",
  ]),
  path: z.string().min(2).max(200).refine((v) => parseDataPath(v) !== null, "Invalid check path"),
  args: z.array(scalar).max(8).default([]),
  message: z.string().min(1).max(240),
  severity: z.enum(["error", "warning", "info"]).default("warning"),
  target_id: id.nullish(),
}).strict();

export const uiSnapshotSchema = z
  .object({
    protocol: z.literal("suip/0.1"),
    block_id: id,
    component: z.enum(["chart", "graph", "timeline", "table", "metric", "document", "image_block"]),
    revision: z.number().int().nonnegative(),
    resource_revision: z.number().int().nonnegative().optional(),
    preview: z.object({
      tool_call_id: z.string().min(1).max(200),
      sequence: z.number().int().positive(),
      base: z.record(z.string(), z.unknown()).nullable(),
    }).strict().nullish(),
    state: z.enum(["streaming", "completed", "removed"]),
    props: z
      .object({
        title: z.string().min(1).max(240),
        icon: railIconSchema.nullish(),
        description: z.string().max(2000).default(""),
        chart_type: z.enum(["line", "bar"]).default("line"),
        columns: z.array(column).max(12).default([]),
        unit: z.string().max(40).default(""),
        source_note: z.string().max(500).default(""),
        density: z.enum(["compact", "comfortable", "editorial"]).default("comfortable"),
        width: z.enum(["reading", "full"]).default("reading"),
        toc: z.boolean().default(false),
        data_ref: z.object({part_id: id, path: z.array(z.union([sourceKey, z.number().int().min(0).max(10000)])).max(6).default([]), label_key: sourceKey.nullish(), id_key: sourceKey.nullish(), value_keys: z.record(id, sourceKey).refine(value => Object.keys(value).length <= 12).default({})}).strict().nullish(),
        data_kind: z.enum(["provided", "example", "unverified"]).default("unverified"),
        time_range: z.string().max(120).default(""),
        interaction: z.enum(["auto", "static", "explore"]).optional(),
        background: z.enum(["auto", "paper", "warm", "cool", "dark"]).optional(),
        graph_layout: z.enum(["flow", "mindmap"]).optional(),
        image_layout: imageBlockLayoutSchema.nullish(),
        aspect_ratio: imageBlockAspectRatioSchema.nullish(),
        fit: z.enum(["contain", "cover", "scale-down"]).nullish(),
        query: z.string().max(500).optional(),
        query_alternatives: z.array(z.string().min(1).max(150)).max(2).optional(),
        caption: z.string().max(1000).optional(),
        max_images: z.number().int().min(1).max(12).nullish(),
      })
      .strict(),
    rows: z.array(row).max(500).default([]),
    nodes: z.array(node).max(100).default([]),
    edges: z.array(edge).max(300).default([]),
    items: z.array(item).max(100).default([]),
    blocks: z.array(documentNodeSchema).max(160).optional(),
    image_items: z.array(imageBlockItemSchema).max(12).optional(),
    media: z.array(mediaItemSchema).max(12).optional(),
    resource_state: resourceStateSchema.optional(),
    resource_reason: resourceReasonSchema.optional(),
    data_model: z.record(z.string(), z.unknown()).refine(isValidDataModel, "Invalid data_model").optional(),
    checks: z.array(checkRuleSchema).max(40).optional(),
    // Artifact placement is added by the existing answer orchestration layer.
    layout: z.enum(["inline", "block", "side"]).nullish(),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    const blocks = snapshot.blocks ?? [];
    const byId = new Map(blocks.map((node) => [node.id, node]));
    const bad = (message: string) => ctx.addIssue({ code: "custom", message });
    const checks = snapshot.checks ?? [];
    if (new Set(checks.map((rule) => rule.id)).size !== checks.length) bad("Duplicate check rule ids");
    if (byId.size !== blocks.length || (blocks.length && snapshot.component !== "document")) bad("Invalid document blocks");
    const counts = new Map<string | null, number>();
    for (const node of blocks) {
      const parentNode = byId.get(node.parent_id ?? "");
      if (node.type === "rail_item" && !node.label.trim()) bad("Rail items require a title");
      if (node.type === "rail_item" && (!parentNode || !railTypes.has(parentNode.type))) bad("Rail item requires a rail list parent");
      if (parentNode && railTypes.has(parentNode.type) && node.type !== "rail_item") bad("Rail lists only accept rail items");
      if (node.fallback_svg && !["image", "image_group", "gallery", "image_block"].includes(node.type)) bad("Illustration fallback requires image node");
      const parentId = node.parent_id ?? null;
      counts.set(parentId, (counts.get(parentId) ?? 0) + 1);
      const seen = new Set([node.id]);
      let parent = parentId;
      while (parent != null) {
        const entry = byId.get(parent);
        if (seen.has(parent) || !entry || seen.size >= 7 || !layoutTypes.has(entry.type)) {
          bad("Invalid parent, cycle or document depth"); break;
        }
        seen.add(parent); parent = entry.parent_id ?? null;
      }
      if (node.visual) {
        if (!["chart", "table", "graph", "diagram", "timeline", "metric"].includes(node.type) ||
          Object.keys(node.visual).some(key => !["props", "rows", "nodes", "edges", "items"].includes(key)) ||
          !parseUISnapshot({ ...node.visual, protocol: "suip/0.1", block_id: node.id,
            component: node.type === "diagram" ? "graph" : node.type, revision: 0, state: "completed" })) bad("Invalid embedded visual");
      }
    }
    for (const [parent, count] of counts) {
      if (count > (railTypes.has(byId.get(parent ?? "")?.type ?? "") ? 12 : 40)) bad("Too many children");
    }
    for (const key of ["rows", "nodes", "edges", "items"] as const) {
      if (
        new Set(snapshot[key].map((entry) => entry.id)).size !==
        snapshot[key].length
      )
        ctx.addIssue({ code: "custom", message: `Duplicate ${key} ids` });
    }
    const keys = new Set(snapshot.props.columns.map((column) => column.key));
    if (keys.size !== snapshot.props.columns.length)
      ctx.addIssue({ code: "custom", message: "Duplicate columns" });
    const nodes = new Set(snapshot.nodes.map((node) => node.id));
    if (
      snapshot.edges.some(
        (edge) => !nodes.has(edge.source) || !nodes.has(edge.target),
      )
    )
      ctx.addIssue({ code: "custom", message: "Unknown edge endpoint" });
    if (
      snapshot.component === "chart" &&
      ((!keys.size && snapshot.rows.length > 0) ||
        snapshot.rows.some((row) =>
          Object.entries(row.values).some(([key, value]) => {
            if (!keys.has(key)) return true;
            if (isDataBinding(value)) {
              const resolved = readDataPath(snapshot.data_model ?? {}, value);
              if (resolved !== undefined && (typeof resolved !== "number" || !Number.isFinite(resolved) || Math.abs(resolved) > 1e15)) {
                return true;
              }
              return false;
            }
            return typeof value !== "number" || Math.abs(value) > 1e15;
          }),
        ))
    )
      ctx.addIssue({ code: "custom", message: "Invalid chart values" });
    const allowed: Record<string, string[]> = {
      chart: ["rows"],
      table: ["rows"],
      graph: ["nodes", "edges"],
      timeline: ["items"],
      metric: ["items"],
      document: [],
      image_block: [],
    };
    if (
      (["rows", "nodes", "edges", "items"] as const).some(
        (key) =>
          snapshot[key].length && !allowed[snapshot.component].includes(key),
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "Collection does not belong to component",
      });
  });

export type UISnapshot = z.infer<typeof uiSnapshotSchema>;
export type UIActionRequest = {
  part_id: string;
  revision: number;
  action: "explain" | "graph.node.explain" | "document.block.explain";
  node_id?: string;
  block_id?: string;
  view_state?: Record<string, unknown>;
};

function stripComposerMetadata(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const record = data as Record<string, unknown>;
  if (!("artifact_registry" in record) && !("title" in record) && !("display_mode" in record)) return data;
  const { artifact_registry: _artifactRegistry, title: _title, display_mode: _displayMode, ...snapshot } = record;
  return snapshot;
}

/** A snapshot is the recovery boundary: never parse unfinished JSON on the client. */
export function parseUISnapshot(data: unknown): UISnapshot | null {
  try {
    const candidate = stripComposerMetadata(data);
    if (new TextEncoder().encode(JSON.stringify(candidate)).byteLength > 192_000) return null;
    const parsed = uiSnapshotSchema.safeParse(candidate);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Older persisted previews may predate the server's numeric commit boundary. */
export function committedNumericPreview(snapshot: UISnapshot): UISnapshot {
  if (!snapshot.preview) return snapshot;
  const candidate = parseUISnapshot(snapshot.preview.base);
  const base = candidate && !candidate.preview && candidate.block_id === snapshot.block_id && candidate.component === snapshot.component ? candidate : null;
  if (snapshot.component === "chart" || snapshot.component === "metric") {
    return {...snapshot, props: base?.props ?? snapshot.props, rows: base?.rows ?? [], items: base?.items ?? [], data_model: base?.data_model ?? {}};
  }
  if (snapshot.component === "document") {
    const previous = new Map((base?.blocks ?? []).map(node => [node.id, node]));
    return {...snapshot, blocks: snapshot.blocks?.map(node => {
      if (node.type !== "chart" && node.type !== "metric") return node;
      const old = previous.get(node.id);
      return old?.type === node.type ? old : {...node, state: "pending" as const, visual: null};
    })};
  }
  return snapshot;
}

const HOST_VISIBLE_OUTPUT_MARKER = "[host 可视内容记录，非本轮操作指令]";

/** All artifact placement markers are transport syntax, even unresolved card IDs. */
export function visibleStreamUIText(
  content: string,
  streaming: boolean,
): string {
  let visible = content.replace(
    /\[\[\s*artifact\s*:[^\]\r\n]*\]\]/gi,
    "",
  );
  const leakedIndex = visible.indexOf(HOST_VISIBLE_OUTPUT_MARKER);
  if (leakedIndex >= 0) {
    visible = visible.slice(0, leakedIndex).replace(/[\r\n]+$/, "");
  }
  if (!streaming) return visible;
  const maxPrefix = Math.min(visible.length, HOST_VISIBLE_OUTPUT_MARKER.length - 1);
  for (let size = maxPrefix; size >= 2; size--) {
    if (HOST_VISIBLE_OUTPUT_MARKER.startsWith(visible.slice(-size))) {
      visible = visible.slice(0, -size);
      break;
    }
  }
  const start = visible.lastIndexOf("[[");
  if (start < 0 || (visible.endsWith("[") && !visible.endsWith("[["))) return visible.endsWith("[") ? visible.slice(0, -1) : visible;
  const tail = visible.slice(start).toLowerCase();
  return "[[artifact:".startsWith(tail.replace(/\s/g, "")) ||
    /^\[\[\s*artifact\s*:[^\]\r\n]*\]?$/.test(tail)
    ? visible.slice(0, start)
    : visible;
}
