import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
// Keep Recharts' circular ESM dependency out of the static chat bundle.
import { useEffect, useState } from "react";
import { useReducedMotionPreference } from "@/lib/motion-preferences";
import { dataOriginLabel } from "@/genui/data-origin";
import { ChartLegend, ChartTheme, ChartTooltip, VisualizationFrame } from "./visualization-frame";

export type PartData = Record<string, unknown> | undefined;
type RechartsModule = typeof import("recharts");
const format = (value: number) => value.toLocaleString();

function Sources({ data }: { data: PartData }) {
  useUiLocale();
  const sources = Array.isArray(data?.sources) ? data.sources.filter((value): value is Record<string, unknown> => value != null && typeof value === "object" && !Array.isArray(value)) : [];
  const note = typeof data?.source_note === "string" ? data.source_note : "";
  const origin = dataOriginLabel(data?.data_kind, "chart");
  const period = typeof data?.time_range === "string" ? data.time_range : "";
  const unit = typeof data?.unit === "string" && data.unit ? `${translateUi("单位", "Unit")}：${data.unit}` : "";
  return <>
    {[origin, note, period, unit].filter(Boolean).join(" · ")}
    {!!sources.length && <details><summary>{translateUi("数据来源", "Data source")}</summary><ul>{sources.map((source, index) => {
      const title = typeof source.title === "string" ? source.title : `来源 ${index + 1}`;
      const url = typeof source.url === "string" && /^https?:\/\//i.test(source.url) ? source.url : "";
      return <li key={index}>{url ? <a href={url} rel="noopener noreferrer" target="_blank">{title}</a> : title}{typeof source.note === "string" && ` · ${source.note}`}</li>;
    })}</ul></details>}
  </>;
}

export function ChartPart({ data }: { data: PartData }) {
  useUiLocale();
  const reducedMotion = useReducedMotionPreference();
  const [recharts, setRecharts] = useState<RechartsModule | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const title = typeof data?.title === "string" ? data.title : translateUi("数据图表", "Data chart");
  const description = typeof data?.summary === "string" ? data.summary : undefined;
  const hasCaption = (Array.isArray(data?.sources) && data.sources.length > 0) || !!data?.source_note || !!data?.time_range || !!data?.unit || data?.data_kind !== "provided";
  useEffect(() => {
    let cancelled = false;
    import("recharts").then(module => { if (!cancelled) setRecharts(module); }, () => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const chartType = data?.chart_type;
  const labels = Array.isArray(data?.labels) && data.labels.every(label => typeof label === "string") ? data.labels as string[] : [];
  const series = Array.isArray(data?.series) ? data.series.flatMap((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const { name, values, color } = item as Record<string, unknown>;
    if (typeof name !== "string" || !Array.isArray(values) || values.length !== labels.length || !values.every(v => typeof v === "number" && Number.isFinite(v))) return [];
    return [{ key: `series_${index}`, name, values: values as number[], color: typeof color === "string" ? color : ChartTheme.series(index) }];
  }) : [];
  const structured = (chartType === "line" || chartType === "bar" || chartType === "pie") && labels.length > 0 && series.length > 0;
  const points = Array.isArray(data?.points) ? data.points.filter((item): item is Record<string, number | string> => !!item && typeof item === "object" && !Array.isArray(item)) : [];
  const xKey = typeof data?.x_key === "string" ? data.x_key : "";
  const yKey = typeof data?.y_key === "string" ? data.y_key : "";
  const legacy = points.length > 0 && !!xKey && !!yKey && points.every(point => typeof point[yKey] === "number" && Number.isFinite(point[yKey]) && xKey in point);

  function renderChart() {
    if (!structured && !legacy) return <div className="message-part-empty" role="status">{translateUi("图表数据不完整，未生成虚构趋势。", "Chart data is incomplete. No trend has been fabricated.")}</div>;
    if (!recharts) return <div className="visualization-frame__plot message-part-empty" role="status">{loadFailed ? translateUi("图表组件暂时无法加载", "The chart could not be loaded") : translateUi("图表组件加载中…", "Loading chart…")}</div>;
    const { Area, AreaChart, Bar, BarChart, Cell, CartesianGrid, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } = recharts;
    const grid = <CartesianGrid stroke={ChartTheme.grid} strokeDasharray="3 3" vertical={false} />;
    const axis = { axisLine: false, tickLine: false, tick: ChartTheme.axis } as const;
    const tooltip = <Tooltip cursor={chartType === "bar" ? false : { stroke: ChartTheme.grid, strokeDasharray: "3 3" }} content={({ active, label, payload }) => active && payload?.length ? <ChartTooltip label={label} items={payload.map((entry, index) => ({ id: String(index), label: String(entry.name ?? ""), value: typeof entry.value === "number" ? format(entry.value) : String(entry.value ?? ""), color: entry.color ?? ChartTheme.series(index) }))} /> : null} />;
    const plot = (child: React.ReactElement) => <div className="visualization-frame__plot"><ResponsiveContainer height="100%" width="100%">{child}</ResponsiveContainer></div>;
    if (!structured) return plot(<AreaChart data={points} margin={{ top: 10, right: 14, bottom: 0, left: 0 }}>{grid}<XAxis {...axis} dataKey={xKey} minTickGap={12} /><YAxis {...axis} width={44} />{tooltip}<Area dataKey={yKey} type="monotone" stroke={ChartTheme.series(0)} strokeWidth={2} fill={ChartTheme.series(0)} fillOpacity={.16} isAnimationActive={!reducedMotion} /></AreaChart>);
    const rows = labels.map((label, index) => ({ label, ...Object.fromEntries(series.map(item => [item.key, item.values[index]])) }));
    if (chartType === "pie") {
      const color = (index: number) => index === 0 ? series[0].color : ChartTheme.series(index);
      const total = series[0].values.reduce((sum, value) => sum + value, 0);
      const showLegend = data?.show_legend !== false;
      const donut = data?.pie_style !== "pie";
      const share = (index: number) => total > 0 && series[0].values.every(value => value >= 0) ? `${Number((series[0].values[index] / total * 100).toFixed(1))}%` : format(series[0].values[index]);
      return <div className="visualization-frame__pie" data-legend={showLegend}>
        {plot(<PieChart>{tooltip}<Pie data={rows} nameKey="label" dataKey={series[0].key} isAnimationActive={!reducedMotion} innerRadius={donut ? "52%" : 0} outerRadius="83%" stroke="var(--background)" strokeWidth={2}
          labelLine={false} label={!showLegend && data?.show_values === true ? ({ index }) => share(Number(index)) : false}>
          {rows.map((_, index) => <Cell key={index} fill={color(index)} />)}
        </Pie></PieChart>)}
        {showLegend && <ChartLegend items={labels.map((label, index) => ({ id: String(index), label, color: color(index), value: share(index) }))} />}
      </div>;
    }
    const axes = <>{grid}<XAxis {...axis} dataKey="label" minTickGap={12} /><YAxis {...axis} width={44} />{tooltip}</>;
    const margin = { top: 10, right: 14, bottom: 0, left: 0 };
    return <>
      {plot(chartType === "bar" ? <BarChart data={rows} margin={margin}>{axes}{series.map(item => <Bar key={item.key} dataKey={item.key} name={item.name} fill={item.color} radius={[4, 4, 0, 0]} maxBarSize={64} isAnimationActive={!reducedMotion} />)}</BarChart> :
        <LineChart data={rows} margin={margin}>{axes}{series.map(item => <Line key={item.key} dataKey={item.key} name={item.name} stroke={item.color} strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 5 }} type="monotone" isAnimationActive={!reducedMotion} />)}</LineChart>)}
      {data?.show_legend !== false && series.length > 1 && <ChartLegend items={series.map(item => ({ id: item.key, label: item.name, color: item.color }))} />}
    </>;
  }
  return <VisualizationFrame title={title} description={description} caption={hasCaption ? <Sources data={data} /> : undefined}>{renderChart()}</VisualizationFrame>;
}
