import { useState } from "react";
import { createPortal } from "react-dom";
import { Printer } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { revealPracticeItem } from "@/api/practice";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { PracticeSessionItem, PracticeSessionSummary } from "@/types/practice";
import { PracticeQuestion, PracticeText } from "./practice-question";
import { paperScore, points } from "./practice-state";
import { questionTypeLabel } from "@/features/learning/exercise-labels";

export function PaperHeading({
  title,
  items,
  instructions,
}: {
  title: string;
  items: PracticeSessionItem[];
  instructions?: string;
}) {
  return (
    <header className="pr-heading">
      <h1>{title || "综合练习"}</h1>
      <p className="pr-identity">班级 __________　姓名 __________　学号 __________　得分 ______</p>
      <strong>注意事项：</strong>
      <p>
        本卷共 {items.length} 道题，满分 {paperScore(items).total} 分。
      </p>
      {instructions ? (
        <p>{instructions}</p>
      ) : (
        items.some((item) => item.question_type === "multiple_choice") && <p>多选题须选出所有正确选项。</p>
      )}
    </header>
  );
}

export function SectionTitle({ items, index }: { items: PracticeSessionItem[]; index: number }) {
  const item = items[index];
  if (items[index - 1]?.question_type === item.question_type) return null;
  const section = items
    .slice(0, index + 1)
    .filter((q, i) => q.question_type !== items[i - 1]?.question_type).length;
  const next = items.findIndex((q, i) => i > index && q.question_type !== item.question_type);
  const group = items.slice(index, next === -1 ? undefined : next);
  return (
    <h2 className="pr-section">
      {Array.from("一二三四五六七八九十")[section - 1] ?? section}、{questionTypeLabel(item.question_type)}题{" "}
      <span>
        （共 {group.length} 题，{paperScore(group).total} 分）
      </span>
    </h2>
  );
}

export function PracticePrint({
  session,
  items,
}: {
  session: PracticeSessionSummary;
  items: PracticeSessionItem[];
}) {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState("exam");
  const [include, setInclude] = useState(false);
  const [imageError, setImageError] = useState(false);
  const layout =
    style === "agent" ? items.find((q) => q.presentation?.layout)?.presentation?.layout : undefined;
  const keys = useMutation({
    mutationFn: async () => {
      const answers = [];
      for (const q of items) answers.push(await revealPracticeItem(session.id, q.exercise_id));
      return answers;
    },
  });
  const canReveal = items.every((q) => q.attempts > 0);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Printer /> 导出
      </Button>
      <DialogContent>
        <DialogTitle>导出试卷</DialogTitle>
        <label className="pr-row">
          版式
          <select className="pr-select" value={style} onChange={(e) => setStyle(e.target.value)}>
            <option value="exam">标准试卷 · A4</option>
            <option value="simple">简洁练习</option>
            {items.some((q) => q.presentation?.layout) && <option value="agent">学伴设计</option>}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            disabled={!canReveal || keys.isPending}
            checked={include}
            onChange={(e) => {
              setInclude(e.target.checked);
              if (e.target.checked && !keys.data) keys.mutate();
            }}
          />{" "}
          附参考答案与解析{!canReveal && "（全部作答后可用）"}
        </label>
        {include && keys.isError && <p role="alert">{keys.error.message}</p>}
        <Button
          disabled={include && !keys.data}
          onClick={async () => {
            await document.fonts.ready;
            const images = document.querySelectorAll<HTMLImageElement>(".pr-print img");
            if (document.querySelector(".pr-print [data-image-pending],.pr-print [role=alert]")) {
              setImageError(true);
              return;
            }
            try {
              await Promise.all(Array.from(images, (image) => image.decode()));
            } catch {
              setImageError(true);
              return;
            }
            setImageError(false);
            window.print();
          }}
        >
          <Printer />
          {keys.isPending ? "正在准备解析…" : "打印 / 另存为 PDF"}
        </Button>
        {imageError && <p role="alert">试卷有配图尚未加载成功，请稍后重试。</p>}
      </DialogContent>
      {open &&
        createPortal(
          <div
            className={`pr-print pr-ink-page ${style === "simple" ? "simple" : ""}`}
            style={{
              fontFamily:
                layout?.font === "kai"
                  ? "KaiTi, STKaiti, serif"
                  : layout?.font === "sans"
                    ? "sans-serif"
                    : undefined,
              lineHeight: layout?.leading,
              color: layout?.accent,
            }}
          >
            <PaperHeading title={session.title} items={items} instructions={layout?.instructions} />
            <div style={{ columnCount: layout?.columns }}>
              {items.map((item, i) => (
                <div key={item.exercise_id} className="pr-print-item">
                  <SectionTitle items={items} index={i} />
                  <PracticeQuestion
                    question={{ ...item, prompt: `（${points(item)} 分）${item.prompt}` }}
                    number={i + 1}
                    print
                  />
                </div>
              ))}
            </div>
            {include && keys.data && (
              <section className="pr-keys">
                <h2>参考答案与解析</h2>
                {keys.data.map((answer, i) => (
                  <div key={answer.exercise_id}>
                    <PracticeText text={`${i + 1}. ${answer.answer_display}\n${answer.explanation}`} />
                  </div>
                ))}
              </section>
            )}
          </div>,
          document.body,
        )}
    </Dialog>
  );
}
