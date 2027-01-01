import { useState, type ReactNode } from "react";
import { Grid2X2, X } from "lucide-react";
import { questionTypeLabel } from "@/features/learning/exercise-labels";
import type { PracticeItemState } from "@/types/practice";

type CardState = PracticeItemState | "pending";
export interface CardItem {
  id: string;
  type?: string;
  state: CardState;
  flagged?: boolean;
}
const labels: Record<CardState, string> = {
  unanswered: "未答",
  pending: "待批改",
  correct: "正确",
  incorrect: "错误",
  partial: "部分正确",
};

export function AnswerCard({
  items,
  jump,
  children,
}: {
  items: CardItem[];
  jump: (id: string) => void;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const types = [...new Set(items.map((q) => q.type))];
  const count = items.filter((item) => item.state !== "unanswered").length;
  const progress = `已答 ${count} / ${items.length}`;
  return (
    <>
      <button className="pr-sheet-toggle" onClick={() => setOpen(true)}>
        <Grid2X2 size={16} /> 答题卡 <span>{progress}</span>
      </button>
      {open && (
        <button aria-label="收起答题卡" className="pr-sheet-backdrop" onClick={() => setOpen(false)} />
      )}
      <section aria-label="答题卡" className={`pr-card ${open ? "is-open" : ""}`}>
        <header className="pr-row">
          <strong>答题卡</strong>
          <small>{progress}</small>
          <button className="pr-small-only" aria-label="关闭答题卡" onClick={() => setOpen(false)}>
            <X size={18} />
          </button>
        </header>
        {types.map((type) => (
          <div key={type ?? "all"}>
            {type && <small>{questionTypeLabel(type)}题</small>}
            <div className="pr-numbers">
              {items.map(
                (q, i) =>
                  q.type === type && (
                    <button
                      key={q.id}
                      type="button"
                      data-state={q.state}
                      data-flag={q.flagged}
                      aria-label={`第 ${i + 1} 题，${labels[q.state]}${q.flagged ? "，存疑" : ""}`}
                      onClick={() => {
                        setOpen(false);
                        jump(q.id);
                      }}
                    >
                      {i + 1}
                    </button>
                  ),
              )}
            </div>
          </div>
        ))}
        <div className="pr-legend">
          {(Object.keys(labels) as CardState[]).map((s) => {
            const n = items.filter((q) => q.state === s).length;
            return (
              n > 0 && (
                <span key={s} data-state={s}>
                  {labels[s]} {n}
                </span>
              )
            );
          })}
          {items.some((q) => q.flagged) && <span data-flag="true">存疑</span>}
        </div>
        {children}
      </section>
    </>
  );
}
