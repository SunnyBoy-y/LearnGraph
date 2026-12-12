import { tx as translateUi } from '@/lib/i18n'
import { memo, type ReactNode } from "react";
import { Circle, CircleCheck, CircleAlert, LoaderCircle } from "lucide-react";
import { AnswerIcon } from "@/components/chat/answer-icon";
import type { DocumentNode } from "@/lib/stream-ui";
import { useBoundText } from "@/lib/data-model-store";
import "./rail-list.css";
const STATUSES = {
  pending: {Icon: Circle, label: "待处理"}, active: {Icon: LoaderCircle, get label() { return translateUi("进行中", "In progress") }},
  completed: {Icon: CircleCheck, get label() { return translateUi("已完成", "Completed") }}, error: {Icon: CircleAlert, label: "未完成"},
};

const RailItem = memo(function RailItem({item, index, variant, renderText, interrupted}: {
  item: DocumentNode; index: number; variant: string; renderText: (text: string) => ReactNode; interrupted: boolean;
}) {
  const status = item.item_status ?? "pending";
  const StatusIcon = STATUSES[status].Icon;
  const label = useBoundText(item.label);
  const text = useBoundText(item.text);
  const caption = useBoundText(item.caption);
  return <li role="listitem" className="genui-rail-list__item" data-item-id={item.id} data-state={item.state} aria-busy={!interrupted && (item.state === "streaming" || item.state === "pending")}>
    <span className="genui-rail-list__marker" data-status={variant === "status_list" ? status : undefined}>
      {variant === "step_list" ? <span className="genui-rail-list__number" aria-hidden="true">{index + 1}</span> :
        variant === "status_list" ? <span role="img" aria-label={STATUSES[status].label}><StatusIcon size={20} strokeWidth={1.8} aria-hidden="true" /></span> :
          <AnswerIcon name={item.icon ?? "circle-dot"} size="small" />}
    </span>
    <div className="genui-rail-list__copy">
      {label && <h3 className="genui-rail-list__title">{variant !== "feature_list" && item.icon && <AnswerIcon name={item.icon} />}{label}</h3>}
      {text && <div className="genui-rail-list__description">{renderText(text)}</div>}
      {caption && <div className="genui-rail-list__detail">{renderText(caption)}</div>}
      {item.state === "pending" && !text && !interrupted && <p className="genui-rail-list__placeholder" role="status">正在补充内容…</p>}
      {interrupted && ["streaming", "pending"].includes(item.state) && <p className="genui-rail-list__placeholder" role="status">生成已中断，保留已接收内容。</p>}
      {item.state === "error" && <p className="genui-rail-list__placeholder" role="status">此条目生成中断，保留已接收内容。</p>}
    </div>
  </li>;
});

/** Shared editorial rail, without card shells, arbitrary CSS or icon URLs. */
export function RailList({node, items, renderText, interrupted = false}: {
  node: DocumentNode; items: DocumentNode[]; renderText: (text: string) => ReactNode; interrupted?: boolean;
}) {
  const List = node.type === "step_list" ? "ol" : "ul";
  const boundLabel = useBoundText(node.label);
  const boundText = useBoundText(node.text);
  const name = boundLabel || {feature_list: "要点", step_list: "操作步骤", status_list: "状态进度"}[node.type as "feature_list" | "step_list" | "status_list"];
  return <section className="genui-rail-list" data-variant={node.type} data-interrupted={interrupted} aria-label={name}>
    {boundLabel ? <h3 className="genui-rail-list__heading">{node.icon && <AnswerIcon name={node.icon} />}{boundLabel}</h3> : node.icon && <AnswerIcon name={node.icon} size="small" />}
    {boundText && <div className="genui-rail-list__intro">{renderText(boundText)}</div>}
    {items.length ? <List role="list" className="genui-rail-list__items" aria-label={name}>
      {items.map((item, index) => <RailItem key={item.id} item={item} index={index} variant={node.type} renderText={renderText} interrupted={interrupted} />)}
    </List> : <p className="genui-rail-list__placeholder" role="status">{interrupted || node.state === "completed" ? "暂无可显示的条目" : "正在整理条目…"}</p>}
  </section>;
}
