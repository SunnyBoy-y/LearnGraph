import { Fragment, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { downloadFile } from "@/api/files";
import { useAuth } from "@/features/auth/auth-context-value";
import { workspaceQueryKey } from "@/lib/query-keys";
import { TextWithCitations } from "@/components/chat/message-part-renderer";
import type { BoardNotes } from "@/types/practice";
import { PracticeDrawing } from "./practice-drawing";
import type { Answer, Question } from "./practice-state";

function Illustration({ id, overlay }: { id: string; overlay?:BoardNotes["overlay"] }) {
  const { workspaceId } = useAuth();
  const image = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-illustration", id),
    queryFn: ({ signal }) => downloadFile(id, { signal }),
    staleTime: 60000,
    gcTime: 60000,
  });
  const [src, setSrc] = useState("");
  useEffect(() => {
    if (!image.data) return;
    const url = URL.createObjectURL(image.data);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [image.data]);
  if (image.isError) return <span role="alert">配图暂不可用</span>;
  return src ? (
    <div className="pr-image-layer">
      <img className="pr-illustration" src={src} alt="题目配图" />
      {!!overlay?.length && <PracticeDrawing image diagram={{axes:false, bounds:[0,0,100,100], strokes:[], description:"学伴插图批注"}} overlay={overlay}/>}
    </div>
  ) : (
    <span data-image-pending>加载配图…</span>
  );
}

function MarkedText({ text, notes }: { text: string; notes?: BoardNotes }) {
  const ranges = (notes?.highlights ?? [])
    .map((mark, i) => ({ ...mark, i, start: text.indexOf(mark.quote) }))
    .filter((mark) => mark.start >= 0)
    .sort((a, b) => a.start - b.start);
  let pos = 0;
  return (
    <>
      {ranges.map((mark) => {
        if (mark.start < pos) return null;
        const before = text.slice(pos, mark.start);
        pos = mark.start + mark.quote.length;
        return (
          <Fragment key={mark.i}>
            {before}
            <mark data-quote={mark.i} title={mark.note} className={`pr-${mark.color}`}>
              {mark.quote}
            </mark>
          </Fragment>
        );
      })}
      {text.slice(pos)}
    </>
  );
}

export function PracticeText({ text, notes }: { text: string; notes?: BoardNotes }) {
  return (
    <div className="pr-text">
      {text.split(/(```[\s\S]*?```|\$\$[^$]+\$\$|\$[^$\n]+\$)/g).map((chunk, i) => {
        if (chunk.startsWith("```"))
          return (
            <pre key={i}>
              <code>
                <MarkedText text={chunk.slice(3, -3).replace(/^[\w+-]*\n/, "")} notes={notes} />
              </code>
            </pre>
          );
        if (i % 2) {
          const index = notes?.highlights.findIndex((h) => chunk.includes(h.quote)) ?? -1;
          const mark = notes?.highlights[index];
          return (
            <span
              key={i}
              data-quote={mark ? index : undefined}
              className={`pr-formula ${mark ? `pr-${mark.color}` : ""}`}
              title={mark?.note}
            >
              <TextWithCitations safeDocument content={chunk} />
            </span>
          );
        }
        return <MarkedText key={i} text={chunk} notes={notes} />;
      })}
    </div>
  );
}

export function PracticeQuestion({
  question: q,
  answer,
  onChange,
  notes,
  print,
  disabled,
  number,
}: {
  question: Question;
  answer?: Answer;
  onChange?: (a: Answer) => void;
  notes?: BoardNotes;
  print?: boolean;
  disabled?: boolean;
  number?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const diagram = notes?.diagram ?? q.presentation?.diagram;
  const multiple = q.question_type === "multiple_choice";
  const selected = Array.isArray(answer) ? answer : [];
  const options = q.question_type === "true_false" && !q.options.length ? ["正确", "错误"] : q.options;
  const input = q.question_type === "short_answer";
  const Field = input ? "textarea" : "input";
  return (
    <div ref={ref} className={`pr-question ${diagram ? "has-figure" : ""}`}>
      <div className="pr-stem">
        {number != null && <strong>{number}.</strong>}
        <PracticeText text={q.prompt} notes={notes} />
      </div>
      {diagram && <PracticeDrawing diagram={diagram} overlay={notes?.overlay} />}
      {q.presentation?.illustration_file_id && (
        <Illustration key={q.presentation.illustration_file_id} id={q.presentation.illustration_file_id} overlay={diagram ? undefined : notes?.overlay}/>
      )}
      {!!notes?.highlights.length && (
        <div className="pr-notes">
          {notes.highlights.map((h, i) => (
            <button
              key={i}
              className={`pr-${h.color}`}
              onClick={() =>
                ref.current?.querySelector(`[data-quote="${i}"]`)?.scrollIntoView({ block: "center" })
              }
            >
              <b>{h.quote}</b> {h.note}
            </button>
          ))}
        </div>
      )}
      {options.length ? (
        <div className="pr-options" role="group" aria-label={multiple ? "多选题选项" : "选项"}>
          {options.map((option, i) => {
            const checked = multiple ? selected.includes(option) : answer === option;
            const letter = String.fromCharCode(65 + i);
            return (
              <button
                key={i}
                type="button"
                aria-pressed={checked}
                disabled={!onChange || disabled}
                onClick={() =>
                  onChange?.(
                    multiple
                      ? checked
                        ? selected.filter((s) => s !== option)
                        : [...selected, option]
                      : checked
                        ? ""
                        : option,
                  )
                }
              >
                <span className={multiple ? "is-multiple" : ""}>{letter}</span>
                <PracticeText text={option} notes={notes} />
              </button>
            );
          })}
        </div>
      ) : print ? (
        <div className={input ? "pr-space" : "pr-blank"} />
      ) : (
        <Field
          className="pr-written"
          aria-label={input ? "解答过程" : "填空答案"}
          maxLength={4000}
          disabled={!onChange || disabled}
          placeholder={input ? "写下你的解题过程…" : "填写答案"}
          value={typeof answer === "string" ? answer : ""}
          onChange={(event) => onChange?.(event.target.value)}
        />
      )}
    </div>
  );
}
