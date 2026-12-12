import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState, type ReactNode } from "react";
import { FullscreenPreview } from "./fullscreen-preview";
import { InlineContent, type ContentAction } from "./inline-content";
import "./visualization-frame.css";

export const ChartTheme = {
  series: (index: number) => `var(--viz-series-${index % 6 + 1})`,
  grid: "var(--viz-grid)",
  axis: { fill: "var(--muted-foreground)", fontSize: 12 },
};

type LegendItem = { id: string; label: string; color: string; value?: ReactNode; hidden?: boolean };
export function ChartLegend({ items }: { items: LegendItem[] }) {
  useUiLocale();
  return <ul className="chart-legend" aria-label={translateUi("图例", "Legend")}>{items.map(({ id, label, color, value, hidden }) => (
    <li key={id} data-hidden={hidden || undefined}><i aria-hidden="true" style={{ background: color }} /><span>{label}</span>{value != null && <strong>{value}</strong>}</li>
  ))}</ul>;
}

export function ChartTooltip({ label, items, announce = false }: { label?: ReactNode; items: LegendItem[]; announce?: boolean }) {
  return <div className="chart-tooltip" role={announce ? "status" : undefined}>
    {label != null && <strong>{label}</strong>}
    {items.map(item => <div key={item.id}><i aria-hidden="true" style={{ background: item.color }} /><span>{item.label}</span><b>{item.value}</b></div>)}
  </div>;
}

export function VisualizationFrame({ title, description, icon, status, caption, actions, more, expandable = false, children }: {
  title: string;
  description?: string;
  icon?: ReactNode;
  status?: ReactNode;
  caption?: ReactNode;
  actions?: ContentAction[];
  more?: ContentAction[];
  expandable?: boolean;
  children: ReactNode | ((expanded: boolean) => ReactNode);
}) {
  const [expanded, setExpanded] = useState(false);
  const content = <>
    {(!expanded || status || description) && <div className="visualization-frame__heading" data-actions={expandable || !!(actions?.length || more?.length) || undefined}>
      {!expanded && <h3 className="visualization-frame__title">{icon}{title}</h3>}
      {status}
      {description && <p className="visualization-frame__description">{description}</p>}
    </div>}
    {typeof children === "function" ? children(expanded) : children}
    {caption && <div className="visualization-frame__caption">{caption}</div>}
  </>;
  return expandable ? (
    <div className="visualization-frame">
      <FullscreenPreview label={title} className="visualization-frame__workspace" hidePause inline={{ actions, more, contentType: "visualization" }} onExpandedChange={setExpanded}>{content}</FullscreenPreview>
    </div>
  ) : <InlineContent as="div" title={title} className="visualization-frame" actions={actions} more={more}>{content}</InlineContent>;
}
