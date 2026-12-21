import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, RotateCcw, Sparkles, XCircle } from "lucide-react";
import { type TrustedComponentAction } from "@/components/chat/trusted-component-renderer";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";
import { readQuestionChoiceState, writeQuestionChoiceState } from "@/lib/question-choice-state";
import { usePartUIStatePersistence } from "@/lib/part-ui-state";
import { type PartData } from "./message-part-data";
import { EmptyPart } from "./message-part-fields";

type QuizOption = { id: string; label: string; isCorrect?: boolean };

function quizOptions(value: unknown): QuizOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    if (typeof item === "string") return [{ id: String(index), label: item }];
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    if (typeof record.label !== "string") return [];
    return [
      {
        id: typeof record.id === "string" ? record.id : String(index),
        label: record.label,
        isCorrect: record.is_correct === true,
      },
    ];
  });
}

function formatQuizOptionLabel(label: string, index: number): string {
  if (/^[A-Z][.、)）]\s*/.test(label.trim())) return label;
  return `${String.fromCharCode(65 + index)}. ${label}`;
}

export function QuizPart({
  data,
  interactive = true,
  onAction,
  partId,
}: {
  data: PartData;
  interactive?: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
  partId: string;
}) {
  useUiLocale();
  const persistence = usePartUIStatePersistence();
  const options = useMemo(() => quizOptions(data?.options), [data?.options]);
  const storageKey = partId ? `quiz:${partId}` : "";
  const backendUiState = useMemo(() => {
    const raw = data?.ui_state;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const savedAnswer =
      typeof record.answer === "string" &&
      options.some((option) => option.id === record.answer)
        ? record.answer
        : "";
    return {
      answer: savedAnswer,
      submitted: Boolean(record.submitted && savedAnswer),
    };
  }, [data?.ui_state, options]);
  const backendStateKey = useMemo(
    () => (backendUiState ? JSON.stringify(backendUiState) : ""),
    [backendUiState],
  );
  const initial = useMemo(() => {
    if (backendUiState) return backendUiState;
    const saved = storageKey
      ? readQuestionChoiceState<{ answer?: string; submitted?: boolean }>(storageKey)
      : null;
    const savedAnswer =
      typeof saved?.answer === "string" &&
      options.some((option) => option.id === saved.answer)
        ? saved.answer
        : "";
    return {
      answer: savedAnswer,
      submitted: Boolean(saved?.submitted && savedAnswer),
    };
    // Hydrate on mount / storage key change only; external backend updates sync below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, storageKey]);

  const [answer, setAnswer] = useState(initial.answer);
  const [submitted, setSubmitted] = useState(initial.submitted);
  const lastPersistedKeyRef = useRef("");
  const lastBackendKeyRef = useRef(backendStateKey);
  useEffect(() => {
    if (backendStateKey === lastBackendKeyRef.current) return;
    lastBackendKeyRef.current = backendStateKey;
    if (!backendUiState) return;
    const canonical = JSON.stringify(backendUiState);
    if (canonical === lastPersistedKeyRef.current) return;
    lastPersistedKeyRef.current = canonical;
    setAnswer(backendUiState.answer);
    setSubmitted(backendUiState.submitted);
  }, [backendStateKey, backendUiState]);
  const prompt = typeof data?.prompt === "string" ? data.prompt.trim() : "";

  const correctIds = useMemo(() => {
    const fromProp = Array.isArray(data?.correct_option_ids)
      ? data.correct_option_ids.filter((item): item is string => typeof item === "string")
      : [];
    if (fromProp.length) return fromProp;
    return options.filter((option) => option.isCorrect).map((option) => option.id);
  }, [data?.correct_option_ids, options]);

  const explanation =
    typeof data?.explanation === "string" && data.explanation.trim()
      ? data.explanation.trim()
      : "";

  if (!prompt || !options.length) {
    return <EmptyPart>{translateUi("习题数据不完整，已停止渲染交互项。", "Exercise data is incomplete. Interactive items were not rendered.")}</EmptyPart>;
  }

  const hasAnswerKey = correctIds.length > 0;
  const isCorrect =
    submitted && hasAnswerKey ? correctIds.includes(answer) : null;
  const correctLabels = correctIds
    .map((id) => {
      const idx = options.findIndex((option) => option.id === id);
      return idx >= 0 ? formatQuizOptionLabel(options[idx].label, idx) : id;
    })
    .filter(Boolean);
  const selectedOption = options.find((option) => option.id === answer);

  const persistQuizState = (
    nextState: { answer: string; submitted: boolean },
    options?: { immediate?: boolean },
  ) => {
    if (!interactive) return;
    lastPersistedKeyRef.current = JSON.stringify(nextState);
    if (storageKey) {
      writeQuestionChoiceState(storageKey, nextState);
    }
    if (partId) {
      persistence?.persistPartUIState(partId, nextState, options);
    }
  };

  const handleSelect = (nextAnswer: string) => {
    if (!interactive) return;
    setAnswer(nextAnswer);
    persistQuizState({ answer: nextAnswer, submitted: false });
  };

  return (
    <section className="message-quiz" aria-label={translateUi("即时验收题", "Quick assessment")}>
      <div className="message-quiz__heading">
        <Sparkles className="size-4" />
        <strong>{translateUi("即时验收题", "Quick assessment")}</strong>
      </div>
      <p>{prompt}</p>
      <RadioGroup
        className="message-quiz__options"
        disabled={!interactive || submitted}
        onValueChange={handleSelect}
        value={answer}
      >
        {options.map((option, index) => {
          const isSelected = answer === option.id;
          const optionCorrect =
            submitted && hasAnswerKey && correctIds.includes(option.id);
          const optionWrong =
            submitted && hasAnswerKey && isSelected && !correctIds.includes(option.id);
          return (
            <Label
              className={cn(
                "message-quiz__option",
                isSelected && "is-selected",
                optionCorrect && "is-correct",
                optionWrong && "is-wrong",
              )}
              htmlFor={`quiz-${partId}-${option.id}`}
              key={option.id}
            >
              <RadioGroupItem
                disabled={!interactive || submitted}
                id={`quiz-${partId}-${option.id}`}
                value={option.id}
              />
              <span>{formatQuizOptionLabel(option.label, index)}</span>
              {optionCorrect ? (
                <CheckCircle2
                  aria-hidden="true"
                  className="option-group__status-icon is-correct size-4"
                />
              ) : optionWrong ? (
                <XCircle
                  aria-hidden="true"
                  className="option-group__status-icon is-wrong size-4"
                />
              ) : null}
            </Label>
          );
        })}
      </RadioGroup>

      {submitted ? (
        <>
          <div
            className={cn(
              "question-set-pager__verdict-banner",
              isCorrect === true && "is-correct",
              isCorrect === false && "is-wrong",
              isCorrect == null && "is-submitted",
            )}
            role="status"
          >
            <div className="question-set-pager__verdict-row">
              {isCorrect === true ? (
                <>
                  <CheckCircle2
                    aria-hidden="true"
                    className="question-set-pager__verdict-icon is-correct size-5"
                  />
                  <strong>{translateUi("回答正确", "Correct answer")}</strong>
                </>
              ) : isCorrect === false ? (
                <>
                  <XCircle
                    aria-hidden="true"
                    className="question-set-pager__verdict-icon is-wrong size-5"
                  />
                  <strong>
                    {translateUi("回答错误", "Incorrect answer")}
                    {correctLabels.length
                      ? `，正确答案是 ${correctLabels.join("、")}`
                      : ""}
                  </strong>
                </>
              ) : (
                <>
                  <CheckCircle2
                    aria-hidden="true"
                    className="question-set-pager__verdict-icon is-submitted size-5"
                  />
                  <strong>
                    {translateUi("已提交选择：", "Submitted choice: ")}{selectedOption?.label ?? answer}
                  </strong>
                </>
              )}
            </div>
            {explanation ? (
              <p className="question-set-pager__explanation">{explanation}</p>
            ) : null}
          </div>
          <div className="message-quiz__actions message-quiz__actions--submitted">
            <Button
              disabled={!interactive}
              onClick={() => {
                if (!interactive) return;
                setSubmitted(false);
                persistQuizState({ answer, submitted: false }, { immediate: true });
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <RotateCcw className="size-3.5" />
              {translateUi("重新作答", "Try again")}
            </Button>
          </div>
        </>
      ) : (
        <div className="message-quiz__actions">
          <Button
            className="message-quiz__submit-pill"
            disabled={!interactive || !answer || !onAction}
            onClick={() => {
              if (!interactive || !selectedOption) return;
              setSubmitted(true);
              persistQuizState({ answer, submitted: true }, { immediate: true });
              void onAction?.({
                componentId: partId,
                componentType: "quiz",
                event: "submit",
                payload: { answer_id: answer, answer: selectedOption.label },
              });
            }}
            size="sm"
            type="button"
          >
            {translateUi("提交答案", "Submit answer")}
          </Button>
        </div>
      )}
    </section>
  );
}
