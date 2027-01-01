import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { Component, lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ComponentType,
  CSSProperties,
  ReactNode,
} from "react";
import {
  ArrowRight,
  Sparkles,
} from "lucide-react";
import type { TrustedComponentAction } from "./trusted-component-renderer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { committedNumericPreview, parseUISnapshot } from "@/lib/stream-ui";
import type { UISnapshot } from "@/lib/stream-ui";
import {
  DataModelStore,
  DataModelStoreContext,
  extractBindingPaths,
  normalizeBindingPath,
  useBoundText,
  useBoundValue,
  useDataModelPaths,
  useDataModelStore,
} from "@/lib/data-model-store";
import { evaluateChecks } from "@/genui/catalog-functions";
import type { MessagePart } from "@/types/sessions";
import {
  StreamUIStateScope,
  useStreamUIState,
  streamUIViewState,
} from "@/lib/stream-ui-local-state";
import { GraphCanvas } from "./graph-canvas";
import { AnswerIcon } from "./answer-icon";
import { presentation } from "@/genui/presentation-simplifier";
import { dataOriginLabel } from "@/genui/data-origin";
import { ChartLegend, ChartTheme, ChartTooltip, VisualizationFrame } from "./visualization-frame";
import type { ContentAction } from "./inline-content";
import { ImageBlock, type ImageFollowUp } from "./image-block";
import "./stream-ui.css";
import "@/genui/layout-tokens.css";

type ViewProps = {
  snapshot: UISnapshot;
  siblingParts?: MessagePart[];
  failed?: boolean;
  settled?: boolean;
  onExplain?: (nodeId?: string) => void;
  onBlockExplain?: (blockId: string, payload: Record<string, unknown>) => void;
  toolsOpen?: boolean;
  expanded?: boolean;
  onImageFollowUp?: ImageFollowUp;
  canSaveImages?: boolean;
};
const format = (value: unknown) =>
  value == null
    ? "—"
    : typeof value === "number"
      ? value.toLocaleString()
      : String(value);

function ChartView({ snapshot: s, toolsOpen }: ViewProps) {
  useUiLocale();
  const store = useDataModelStore();
  const bindingPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const row of s.rows) {
      for (const p of extractBindingPaths(row.label)) paths.add(p);
      for (const v of Object.values(row.values)) {
        for (const p of extractBindingPaths(v)) paths.add(p);
      }
    }
    return Array.from(paths);
  }, [s.rows]);
  const dataStamp = useDataModelPaths(bindingPaths);
  const [mode, setMode] = useStreamUIState<"line" | "bar" | null>("mode", null);
  const [hidden, setHidden] = useStreamUIState<string[]>("hidden", []);
  const [hovered, setHovered] = useStreamUIState<string | null>(
    "hovered",
    null,
  );
  const [focused, setFocused] = useState<string | null>(null);
  const [limit, setLimit] = useStreamUIState("limit", 500);
  const staticChart = s.props.interaction === "static";
  const columns = s.props.columns.filter(
    (column) => staticChart || !hidden.includes(column.key),
  );
  const resolvedRows = useMemo(() => {
    void dataStamp;
    if (!store || !bindingPaths.length) return s.rows;
    return s.rows.map((row) => ({
      ...row,
      label: store.resolveText(row.label),
      values: Object.fromEntries(
        Object.entries(row.values).map(([k, v]) => [
          k,
          store.resolveValue(v) as (typeof row.values)[string],
        ]),
      ),
    }));
  }, [s.rows, store, bindingPaths.length, dataStamp]);
  const rows = staticChart ? resolvedRows : resolvedRows.slice(-limit);
  const values = rows.flatMap((row) =>
    columns.flatMap((column) =>
      typeof row.values[column.key] === "number"
        ? [row.values[column.key] as number]
        : [],
    ),
  );
  const min = Math.min(0, ...values);
  const rawMax = Math.max(0, ...values);
  const max = rawMax > min ? rawMax : min + 1;
  const plotRef = useRef<HTMLDivElement>(null);
  const [plotWidth, setPlotWidth] = useState(700);
  const hasRows = rows.length > 0;
  useLayoutEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const measure = () => { if (plot.clientWidth > 0) setPlotWidth(plot.clientWidth); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(plot);
    return () => observer.disconnect();
  }, [hasRows]);
  const left = 44, right = Math.max(64, plotWidth - 10), plotSpan = right - left;
  const slot = plotSpan / Math.max(1, rows.length);
  const x = (index: number) => left + (index + 0.5) * slot;
  const labelEvery = Math.max(1, Math.ceil(52 / slot));
  const y = (value: number) => 236 - ((value - min) / (max - min)) * 202;
  const formatTick = (value: number) => {
    const span = Math.abs(max - min);
    if (span < 10 && value !== 0) {
      return Intl.NumberFormat("zh", { maximumFractionDigits: 3 }).format(value);
    }
    return Intl.NumberFormat("zh", { notation: "compact" }).format(value);
  };
  const active = rows.find((row) => row.id === (focused ?? hovered));
  const chartType = staticChart ? s.props.chart_type : mode ?? s.props.chart_type;
  const first = rows[0], last = rows.at(-1), single = columns.length === 1 ? columns[0] : null;
  const start = single && first?.values[single.key], end = single && last?.values[single.key];
  const change = !!s.props.time_range.trim() && chartType === "line" && rows.length > 1 && typeof start === "number" && typeof end === "number" && start > 0 ? (end - start) / start * 100 : null;
  const insight = chartType === "line" && single && typeof end === "number" ? `${last!.label} · ${single.label} ${format(end)}${s.props.unit}` : "";
  return (
    <>
      {(s.props.time_range || s.props.unit || insight) && <div className="stream-ui__chart-context">
        {insight && <span>{insight}{change != null && <small> · {change === 0 ? `与${first.label}持平` : `${change > 0 ? "+" : ""}${Number(change.toFixed(1))}% 较${first.label}`}</small>}</span>}
        <span>{[s.props.time_range, s.props.unit && `单位：${s.props.unit}`].filter(Boolean).join(" · ")}</span>
      </div>}
      {!staticChart && toolsOpen && <>
      <div className="stream-ui__toolbar">
        <div className="stream-ui__segmented" aria-label={translateUi("图表类型", "Chart type")}>
          {(["line", "bar"] as const).map((type) => (
            <Button
              size="xs"
              variant="ghost"
              key={type}
              type="button"
              aria-pressed={chartType === type}
              onClick={() => setMode(type)}
            >
              {type === "line" ? "折线" : "柱状"}
            </Button>
          ))}
        </div>
        <div className="stream-ui__control">
          <span>{translateUi("显示范围", "Display range")}</span>
          <Select
            value={String(limit)}
            onValueChange={(value) => setLimit(Number(value))}
          >
            <SelectTrigger aria-label={translateUi("显示范围", "Display range")} size="sm">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value="500">{translateUi("全部", "All")}</SelectItem>
              <SelectItem value="10">{translateUi("最近 10 项", "Latest 10 items")}</SelectItem>
              <SelectItem value="5">{translateUi("最近 5 项", "Latest 5 items")}</SelectItem>
              <SelectItem value="3">{translateUi("最近 3 项", "Latest 3 items")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="stream-ui__legend">
        {s.props.columns.map((column, index) => (
          <Button
            size="xs"
            variant="ghost"
            type="button"
            key={column.key}
            aria-pressed={!hidden.includes(column.key)}
            onClick={() =>
              setHidden((current) =>
                current.includes(column.key)
                  ? current.filter((key) => key !== column.key)
                  : [...current, column.key],
              )
            }
          >
            <i style={{ background: ChartTheme.series(index) }} />
            {column.label}
          </Button>
        ))}
      </div>
      </>}
      {s.props.columns.length > 1 && <ChartLegend items={s.props.columns.map((column, index) => ({ id: column.key, label: column.label, color: ChartTheme.series(index), hidden: !staticChart && hidden.includes(column.key) }))} />}
      {!rows.length ? (
        <Empty settled={s.state === "completed"} />
      ) : (
        <div className="visualization-frame__plot stream-ui__plot" ref={plotRef}>
          <svg
            className="stream-ui__chart"
            viewBox={`0 0 ${plotWidth} 280`}
            preserveAspectRatio="none"
            role="group"
            aria-label={s.props.title}
          >
            {[0, 1, 2].map((tick) => {
              const value = min + ((max - min) * tick) / 2;
              return (
                <g key={tick}>
                  <line
                    x1={left}
                    x2={right}
                    y1={y(value)}
                    y2={y(value)}
                    className="stream-ui__grid"
                  />
                  <text x={left - 6} y={y(value) + 4} textAnchor="end">
                    {formatTick(value)}
                  </text>
                </g>
              );
            })}
            {active && chartType === "line" && <line className="stream-ui__guide" x1={x(rows.indexOf(active))} x2={x(rows.indexOf(active))} y1={34} y2={236} />}
            {columns.map((column) => {
              const color = ChartTheme.series(s.props.columns.findIndex((item) => item.key === column.key));
              // Missing values break the line rather than inventing zeroes.
              let penDown = false;
              const path = rows
                .map((row, index) => {
                  const value = row.values[column.key];
                  if (typeof value !== "number") {
                    penDown = false;
                    return "";
                  }
                  const point = `${penDown ? "L" : "M"}${x(index)},${y(value)}`;
                  penDown = true;
                  return point;
                })
                .join(" ");
              return (
                <g key={column.key} style={{ color }}>
                  {chartType === "line" && (
                    <path
                      d={path}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={3}
                    />
                  )}
                  {rows.map((row, index) => {
                    const value = row.values[column.key];
                    if (typeof value !== "number") return null;
                    const width = Math.min(
                      36,
                      slot / Math.max(1, columns.length),
                    );
                    const isolated =
                      typeof rows[index - 1]?.values[column.key] !== "number" &&
                      typeof rows[index + 1]?.values[column.key] !== "number";
                    return chartType === "line" ? (
                      <circle
                        key={row.id}
                        cx={x(index)}
                        cy={y(value)}
                        r={
                          index === rows.length - 1 ||
                          row.id === (focused ?? hovered)
                            ? 5
                            : isolated
                              ? 4
                              : 0
                        }
                        fill="currentColor"
                        stroke="var(--background)"
                        strokeWidth={2}
                      >
                        <title>
                          {row.label}: {column.label} {format(value)}
                        </title>
                      </circle>
                    ) : (
                      <rect
                        key={row.id}
                        x={
                          x(index) +
                          (columns.indexOf(column) - columns.length / 2) * width
                        }
                        y={Math.min(y(0), y(value))}
                        width={width * 0.85}
                        height={Math.max(1, Math.abs(y(value) - y(0)))}
                        rx={2}
                        fill="currentColor"
                      >
                        <title>
                          {row.label}: {column.label} {format(value)}
                        </title>
                      </rect>
                    );
                  })}
                </g>
              );
            })}
            {columns.length === 1 && rows.length > 0 && typeof rows.at(-1)!.values[columns[0].key] === "number" && <text className="stream-ui__endpoint" x={x(rows.length - 1)} y={y(rows.at(-1)!.values[columns[0].key] as number) - 14} textAnchor="middle">{format(rows.at(-1)!.values[columns[0].key])}</text>}
            {rows.map((row, index) => (
              <g
                key={row.id}
                className="stream-ui__data-point"
                onPointerEnter={() => setHovered(row.id)}
                onPointerLeave={() => setHovered(null)}
                onBlur={() => setFocused(null)}
                onFocus={() => setFocused(row.id)}
                onClick={() => setHovered(row.id)}
                role="img"
                tabIndex={0}
                aria-label={`${row.label}: ${columns.map((c) => `${c.label} ${format(row.values[c.key])}`).join(", ")}`}
              >
                <rect
                  x={left + index * slot}
                  y={28}
                  width={slot}
                  height={212}
                  fill="transparent"
                />
                {index % labelEvery === 0 && (
                  <text x={x(index)} y={263} textAnchor="middle">
                    {row.label.length > 8 ? `${row.label.slice(0, 7)}…` : row.label}
                  </text>
                )}
              </g>
            ))}
          </svg>
          {active && <div className="stream-ui__tooltip-anchor" data-side={x(rows.indexOf(active)) < plotWidth / 2 ? "right" : "left"} style={{ insetInlineStart: `${x(rows.indexOf(active)) / plotWidth * 100}%` }}>
            <ChartTooltip announce label={active.label} items={columns.map(column => ({ id: column.key, color: ChartTheme.series(s.props.columns.indexOf(column)), label: column.label, value: `${format(active.values[column.key])}${s.props.unit}` }))} />
          </div>}
        </div>
      )}
    </>
  );
}

function GraphView({ snapshot: rawSnapshot, onExplain, expanded }: ViewProps) {
  useUiLocale();
  const store = useDataModelStore();
  const bindingPaths = useMemo(() => {
    const paths = new Set<string>();
    for (const n of rawSnapshot.nodes) {
      for (const p of extractBindingPaths(n.label)) paths.add(p);
      for (const p of extractBindingPaths(n.description)) paths.add(p);
    }
    for (const e of rawSnapshot.edges) {
      for (const p of extractBindingPaths(e.label)) paths.add(p);
    }
    return Array.from(paths);
  }, [rawSnapshot.nodes, rawSnapshot.edges]);
  const dataStamp = useDataModelPaths(bindingPaths);
  const s = useMemo(() => {
    void dataStamp;
    if (!store || !bindingPaths.length) return rawSnapshot;
    return {
      ...rawSnapshot,
      nodes: rawSnapshot.nodes.map((n) => ({
        ...n,
        label: store.resolveText(n.label),
        description: store.resolveText(n.description),
      })),
      edges: rawSnapshot.edges.map((e) => ({
        ...e,
        label: store.resolveText(e.label),
      })),
    };
  }, [rawSnapshot, store, bindingPaths.length, dataStamp]);
  const [selected, setSelected] = useStreamUIState<string | null>(
    "selected",
    null,
  );
  const selectedNode = s.nodes.find((node) => node.id === selected);
  const [customized, setCustomized] = useStreamUIState("canvas_customized", false);
  const chain = !expanded && !customized && presentation(s).chain;
  return (
    <>
      {chain ? <div className="stream-ui__linear">
        <ol aria-label={s.props.title}>{chain.map((node, index) => <li key={node.id}>
          {index > 0 && <ArrowRight className="stream-ui__flow-arrow" size={18} aria-hidden="true" />}
          <button type="button" aria-pressed={node.id === selected}
            onClick={() => setSelected(node.id === selected ? null : node.id)}>{node.label}</button>
        </li>)}</ol>
      </div> : <GraphCanvas snapshot={s} selected={selected} onSelect={setSelected} expanded={expanded} setCustomized={setCustomized} />}
      {selectedNode && (
        <aside className="stream-ui__detail">
          <strong>{selectedNode.label}</strong>
          <p>{selectedNode.description || selectedNode.group}</p>
          <p>
            {s.edges
              .filter(
                (edge) => edge.source === selected || edge.target === selected,
              )
              .map(
                (edge) =>
                  `${s.nodes.find((n) => n.id === edge.source)?.label} → ${edge.label || "关联"} → ${s.nodes.find((n) => n.id === edge.target)?.label}`,
              )
              .join("；")}
          </p>
          {onExplain && <Button
            size="sm"
            type="button"
            onClick={() => onExplain(selectedNode.id)}
          >
            <Sparkles aria-hidden="true" />{translateUi("让 AI 解释此节点", "Ask AI to explain this node")}
          </Button>}
        </aside>
      )}
    </>
  );
}

const TableCellView = memo(function TableCellView({ value }: { value: unknown }) {
  const bound = useBoundValue(value);
  return <td>{format(bound)}</td>;
});

const TableRowView = memo(function TableRowView({
  row,
  columns,
}: {
  row: UISnapshot["rows"][number];
  columns: UISnapshot["props"]["columns"];
}) {
  const label = useBoundText(row.label);
  return (
    <tr>
      <th scope="row">{label}</th>
      {columns.map((column) => (
        <TableCellView key={column.key} value={row.values[column.key]} />
      ))}
    </tr>
  );
});

function TableView({ snapshot: s, toolsOpen }: ViewProps) {
  useUiLocale();
  const store = useDataModelStore();
  const [query, setQuery] = useStreamUIState("query", "");
  const [sort, setSort] = useStreamUIState<{
    key: string;
    descending: boolean;
  } | null>("sort", null);
  const explore = !!toolsOpen;
  const bindingPaths = useMemo(() => {
    if (!explore) return [];
    const paths = new Set<string>();
    for (const r of s.rows) {
      for (const p of extractBindingPaths(r.label)) paths.add(p);
      for (const v of Object.values(r.values)) {
        for (const p of extractBindingPaths(v)) paths.add(p);
      }
    }
    return Array.from(paths);
  }, [explore, s.rows]);
  useDataModelPaths(bindingPaths);
  const resolveVal = (v: unknown) => (store ? store.resolveValue(v) : v);
  const resolveLbl = (v: string) => (store ? store.resolveText(v) : v);
  const rows = s.rows
    .filter((row) => !explore ||
      `${resolveLbl(row.label)} ${Object.values(row.values).map(resolveVal).join(" ")}`
        .toLowerCase()
        .includes(query.toLowerCase()),
    )
    .toSorted((a, b) => {
      if (!explore || !sort) return 0;
      const left = resolveVal(a.values[sort.key]),
        right = resolveVal(b.values[sort.key]);
      const result =
        typeof left === "number" && typeof right === "number"
          ? left - right
          : format(left).localeCompare(format(right), "zh");
      return sort.descending ? -result : result;
    });
  return (
    <>
      {explore && <div className="stream-ui__toolbar">
        <Input
          className="stream-ui__search"
          aria-label={translateUi("筛选表格", "Filter table")}
          maxLength={500}
          placeholder={translateUi("筛选数据…", "Filter data…")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <span>{rows.length} {translateUi("项", " items")}</span>
      </div>}
      <div className="stream-ui__table-scroll" tabIndex={0} role="region" aria-label={s.props.title}>
        <table className="visualization-table">
          <thead>
            <tr>
              <th scope="col">{translateUi("项目", "Project")}</th>
              {s.props.columns.map((column) => (
                <th
                  scope="col"
                  key={column.key}
                  aria-sort={
                    explore && sort?.key === column.key
                      ? sort.descending
                        ? "descending"
                        : "ascending"
                      : "none"
                  }
                >
                  {explore ? <Button
                    size="xs"
                    variant="ghost"
                    type="button"
                    onClick={() =>
                      setSort({
                        key: column.key,
                        descending:
                          sort?.key === column.key && !sort.descending,
                      })
                    }
                  >
                    {column.label}{" "}
                    {sort?.key === column.key
                      ? sort.descending
                        ? "↓"
                        : "↑"
                      : "↕"}
                  </Button> : column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <TableRowView key={row.id} row={row} columns={s.props.columns} />
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        explore && query.trim() && s.rows.length > 0 ? (
          <div className="stream-ui__empty" role="status">
            {translateUi("未找到匹配「", "No results matching “")}{query.trim()}{translateUi("」的数据", "”")}
          </div>
        ) : (
          <Empty settled={s.state === "completed"} />
        )
      )}
    </>
  );
}

const TimelineItemView = memo(function TimelineItemView({
  item,
}: {
  item: UISnapshot["items"][number];
}) {
  const date = useBoundText(item.date);
  const label = useBoundText(item.label);
  const description = useBoundText(item.description);
  const value = useBoundValue(item.value);
  return (
    <li>
      {date && <time>{date}</time>}
      <div>
        <strong>
          {item.icon && <AnswerIcon name={item.icon} />}
          {label}
        </strong>
        {description && <p>{description}</p>}
        {value != null && <small>{format(value)}</small>}
      </div>
    </li>
  );
});

function TimelineView({ snapshot: s }: ViewProps) {
  useUiLocale();
  return s.items.length ? <ol className="stream-ui__events" aria-label={translateUi("阶段安排", "Stage plan")}>
    {s.items.map(item => <TimelineItemView key={item.id} item={item} />)}
  </ol> : <Empty settled={s.state === "completed"} />;
}

const MetricItemView = memo(function MetricItemView({
  item,
  unitFallback,
  emphasis,
}: {
  item: UISnapshot["items"][number];
  unitFallback: string;
  emphasis: "primary" | "secondary" | "context";
}) {
  const label = useBoundText(item.label);
  const rawValue = useBoundValue(item.value);
  const description = useBoundText(item.description);
  // Models may include a unit in a string-valued metric. Keep that unit
  // subordinate without changing the saved value or action context.
  const split = typeof rawValue === "string" ? rawValue.match(/^([约≈]?\s*[+−-]?\d[\d,]*(?:\.\d+)?)\s*(人(?:\/月)?|个月|月|天|年|次|个|元|万元|%|GB|MB|KB|ms|s|小时|分钟|秒)$/u) : null;
  const value = split ? split[1] + (split[2] === "%" ? "%" : "") : format(rawValue);
  const unit = split ? split[2] === "%" ? "" : split[2] : unitFallback;
  return (
    <li className="metric-card__item" data-emphasis={emphasis}>
      <span className="metric-card__label">{item.icon && <AnswerIcon name={item.icon} />}{label}</span>
      <strong className="metric-card__value">
        <span>{value}</span>
        {unit && <small>{unit}</small>}
      </strong>
      {description && (
        <small className="metric-card__hint">{description}</small>
      )}
    </li>
  );
});

function MetricView({ snapshot: s }: ViewProps) {
  return s.items.length ? (
    <ul
      className="metric-card__grid stream-ui__metrics"
      style={
        { "--metric-columns": Math.min(s.items.length, 3) } as CSSProperties
      }
    >
      {s.items.map((item, index) => (
        <MetricItemView
          key={item.id}
          item={item}
          unitFallback={s.props.unit}
          emphasis={index === 0 ? "primary" : index === 1 ? "secondary" : "context"}
        />
      ))}
    </ul>
  ) : (
    <Empty settled={s.state === "completed"} />
  );
}
function Empty({settled = false}: {settled?: boolean}) {
  useUiLocale();
  return (
    <div className="stream-ui__empty" role="status">
      {settled ? translateUi("暂无可显示的数据", "No data to display") : translateUi("等待数据填充…", "Waiting for data…")}
    </div>
  );
}

function ImageBlockView({ snapshot, settled, failed, onImageFollowUp, canSaveImages }: ViewProps) {
  return <ImageBlock blockId={snapshot.block_id} layout={snapshot.props.image_layout ?? undefined}
    ratio={snapshot.props.aspect_ratio ?? undefined} fit={snapshot.props.fit} title={snapshot.props.title}
    description={snapshot.props.description} caption={snapshot.props.caption} maxImages={snapshot.props.max_images}
    items={snapshot.image_items} media={snapshot.media} state={snapshot.resource_state} reason={snapshot.resource_reason}
    settled={settled || failed} onFollowUp={onImageFollowUp} canSave={canSaveImages} />;
}

/** Only this registry can instantiate components; model data cannot execute code. */
const UI_REGISTRY: Record<UISnapshot["component"], ComponentType<ViewProps>> = {
  chart: ChartView,
  graph: GraphView,
  table: TableView,
  timeline: TimelineView,
  metric: MetricView,
  document: lazy(() => import("./rich-document")),
  image_block: ImageBlockView,
};
class UIErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p role="alert">{translateUi("图表暂时无法显示，请刷新消息重试。", "The chart is unavailable. Refresh the message to retry.")}</p>
    ) : (
      this.props.children
    );
  }
}

function ValidatedUI({
  snapshot,
  siblingParts,
  partId,
  interactive,
  failed,
  onAction,
  embedded = false,
  settled = false,
}: {
  snapshot: UISnapshot;
  siblingParts?: MessagePart[];
  partId: string;
  interactive: boolean;
  failed: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  embedded?: boolean;
  settled?: boolean;
}) {
  useUiLocale();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const store = useDataModelStore();
  const checkPaths = useMemo(
    () =>
      (snapshot.checks ?? [])
        .map((rule) => normalizeBindingPath(rule.path))
        .filter((p): p is string => Boolean(p)),
    [snapshot.checks],
  );
  const checkStamp = useDataModelPaths(checkPaths);
  const failedChecks = useMemo(() => {
    void checkStamp;
    if (!snapshot.checks?.length) return [];
    const dataModel = store ? store.getDataModel() : snapshot.data_model ?? {};
    return evaluateChecks(snapshot.checks, dataModel).filter((result) => !result.passed);
  }, [snapshot.checks, snapshot.data_model, store, checkStamp]);
  const boundTitle = useBoundText(snapshot.props.title);
  const boundDescription = useBoundText(snapshot.props.description);
  const View = UI_REGISTRY[snapshot.component];
  const isDocument = snapshot.component === "document";
  const isInlineMedia = snapshot.component === "image_block";
  const isGraph = snapshot.component === "graph";
  const [toolsOpen, setToolsOpen] = useStreamUIState("tools_open", false);
  const toolLabel = snapshot.component === "chart" && snapshot.props.interaction !== "static" ? translateUi("探索图表", "Explore chart") : snapshot.component === "table" && presentation(snapshot).tableExplore ? translateUi("筛选和排序", "Filter & sort") : "";
  const origin = dataOriginLabel(snapshot.props.data_kind, snapshot.component);
  const caption = [origin, snapshot.props.source_note, snapshot.component !== "chart" ? snapshot.props.time_range : ""].filter(Boolean).join(" · ");

  const canExplain =
    interactive &&
    !failed &&
    snapshot.state === "completed" &&
    !!onAction &&
    !busy;
  async function explain(
    nodeId?: string,
    blockId?: string,
    viewState?: Record<string, unknown>,
    embeddedUserMessage?: string,
  ) {
    if (!canExplain) return;
    setBusy(true);
    setError("");
    try {
      const targetNode = nodeId ? snapshot.nodes.find((item) => item.id === nodeId) : undefined;
      const resolvedTitle = boundTitle || snapshot.props.title;
      const resolvedNodeLabel = targetNode
        ? (store ? store.resolveText(targetNode.label) : targetNode.label) || nodeId
        : nodeId;
      const userMessage =
        embeddedUserMessage ||
        (nodeId
          ? `请解释图表「${resolvedTitle}」中的节点「${resolvedNodeLabel}」及其关联。`
          : `请解释图表「${resolvedTitle}」，分析其中的主要信息。`);
      await onAction?.({
        componentId: partId,
        componentType: "stream_ui",
        event: blockId ? "document.block.explain" : nodeId ? "graph.node.explain" : "explain",
        payload: {
          revision: snapshot.revision,
          userMessage,
          ...(nodeId ? { node_id: nodeId } : {}),
          ...(blockId ? {block_id: blockId} : {}),
          ...(viewState ? {view_state: viewState} : ["chart", "table"].includes(snapshot.component) ? {view_state: streamUIViewState(`${partId}:${snapshot.component}`)} : {}),
        },
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : translateUi("交互提交失败，请重试", "Submission failed. Please retry"));
    } finally {
      setBusy(false);
    }
  }
  const explainAction: ContentAction[] = onAction && (canExplain || busy) ? [{ id: "explain", label: busy ? translateUi("正在提交…", "Submitting…") : translateUi("让 AI 解释", "Ask AI to explain"), icon: <Sparkles aria-hidden="true" />, disabled: busy, onSelect: () => void explain() }] : [];
  const tools: ContentAction[] = toolLabel ? [{ id: "explore", label: toolsOpen ? translateUi("收起探索工具", "Collapse exploration tools") : toolLabel, onSelect: () => setToolsOpen(!toolsOpen) }] : [];
  const renderView = (expanded = false) => <Suspense fallback={<div className="answer-preview-placeholder answer-preview-placeholder--document" role="status">{translateUi("正在加载内容…", "Loading content…")}</div>}><View
        toolsOpen={toolsOpen}
        expanded={expanded}
        snapshot={snapshot}
        siblingParts={siblingParts}
        failed={failed}
        settled={settled}
        canSaveImages={Boolean(onAction) && (interactive || snapshot.state === "streaming")}
        onImageFollowUp={interactive && onAction ? (fileId, title) => onAction({
          componentId: partId, componentType: "stream_ui", event: "image.follow_up", payload: { fileId, title },
        }) : undefined}
        onExplain={
          canExplain
            ? (nodeId) => {
                void explain(nodeId);
              }
            : undefined
        }
        onBlockExplain={canExplain ? (blockId, payload) => { void explain(
          typeof payload.node_id === "string" ? payload.node_id : undefined,
          blockId,
          payload.view_state && typeof payload.view_state === "object" ? payload.view_state as Record<string, unknown> : undefined,
          typeof payload.userMessage === "string" ? payload.userMessage : undefined,
        ); } : undefined}
      /></Suspense>;
  return (
    <section
      className={isDocument ? `message-component stream-ui stream-ui--document${embedded ? " stream-ui--embedded" : ""}` : isInlineMedia ? "stream-ui stream-ui--image" : "stream-ui stream-ui--visualization"}
      data-ui-component={snapshot.component}
      data-presentation={presentation(snapshot).form}
      data-density={snapshot.props.density}
      data-width={snapshot.props.width}
      aria-label={boundTitle || snapshot.props.title}
      aria-busy={snapshot.state === "streaming" && !failed}
    >
      {snapshot.preview && (failed || settled) && <p className="stream-ui__status" role="status">{translateUi("内容生成中断，显示已接收部分", "Generation interrupted. Showing received content")}</p>}
      {isDocument || isInlineMedia ? renderView() : <VisualizationFrame
        title={boundTitle || snapshot.props.title}
        description={isGraph ? undefined : boundDescription}
        icon={snapshot.props.icon && <AnswerIcon name={snapshot.props.icon} />}
        status={failed && !snapshot.preview ? <Badge variant="secondary" className="stream-ui__status" role="status">{translateUi("生成中断", "Generation interrupted")}</Badge> : undefined}
        caption={caption}
        expandable={isGraph}
        actions={isGraph ? undefined : explainAction}
        more={isGraph ? explainAction : tools}
      >{renderView}</VisualizationFrame>}
      {failed && isDocument && <p className="rich-doc__caption" role="status">{translateUi("生成已中断，已生成内容仍可操作。", "Generation was interrupted. Existing content remains interactive.")}</p>}
      {failedChecks.length > 0 && (
        <ul className="stream-ui__checks" aria-label={translateUi("数据校验提示", "Data validation notice")}>
          {failedChecks.map((check) => (
            <li
              key={check.id}
              data-severity={check.severity}
              role={check.severity === "error" ? "alert" : "status"}
            >
              {check.message}
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function StreamUI({
  data,
  siblingParts,
  partId,
  interactive = true,
  failed = false,
  onAction,
  embedded = false,
  settled = false,
}: {
  data: unknown;
  siblingParts?: MessagePart[];
  partId: string;
  interactive?: boolean;
  failed?: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  embedded?: boolean;
  settled?: boolean;
}) {
  useUiLocale();
  const parentStore = useDataModelStore();
  const snapshot = useMemo(() => {
    const parsed = parseUISnapshot(data);
    return parsed ? committedNumericPreview(parsed) : null;
  }, [data]);
  const ownStore = useMemo(
    () => new DataModelStore(snapshot?.data_model ?? {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [partId],
  );
  useEffect(() => {
    if (snapshot) {
      ownStore.setDataModel(snapshot.data_model ?? {});
    }
  }, [ownStore, snapshot]);
  if (!snapshot)
    return (
      <p className="stream-ui__invalid" role="alert">
        {translateUi("交互图表数据无效，无法渲染。", "Invalid interactive chart data. Unable to render.")}
      </p>
    );
  if (snapshot.state === "removed") return null;
  const hasOwnDataModel = Object.keys(snapshot.data_model ?? {}).length > 0;
  const activeStore = embedded && parentStore && !hasOwnDataModel ? parentStore : ownStore;
  return (
    <UIErrorBoundary key={partId}>
      <DataModelStoreContext.Provider value={activeStore}>
        <StreamUIStateScope.Provider value={`${partId}:${snapshot.component}`}>
          <ValidatedUI
            snapshot={snapshot}
            siblingParts={siblingParts}
            partId={partId}
            interactive={interactive}
            failed={failed}
            onAction={onAction}
            embedded={embedded}
            settled={settled}
          />
        </StreamUIStateScope.Provider>
      </DataModelStoreContext.Provider>
    </UIErrorBoundary>
  );
}
