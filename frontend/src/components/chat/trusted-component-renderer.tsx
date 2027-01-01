import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  ImageIcon,
  Network,
  Save,
  Send,
  ShieldCheck,
  Undo2,
  X,
} from "lucide-react";
import { z } from "zod";
import { useParams } from 'react-router-dom';
import { DraftCard } from '@/features/graph/draft-review';

import {
  OptionGroup,
  type OptionGroupSubmission,
  type PersistedOptionGroupState,
} from "@/components/chat/option-group";
import { StatePill } from "@/components/shared/page-elements";
import { ExpandableContent } from "@/components/shared/expandable-content";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { SandboxArtifact } from "@/components/chat/sandbox-artifact";
import { DateScheduleCalendar } from "@/components/chat/date-schedule-calendar";
import { StepperCard, type StepperProps } from "@/components/chat/stepper-renderer";
import { CodeTrainer } from "@/components/chat/code-trainer";
import { WeatherCard } from "@/features/chat/weather-card";
import { trainerComponentSchema } from "@/lib/code-trainer";
import {
  readQuestionChoiceState,
  writeQuestionChoiceState,
} from "@/lib/question-choice-state";
import { usePartUIStatePersistence } from "@/lib/part-ui-state";
import { StreamUIStateScope } from "@/lib/stream-ui-local-state";

const optionSchema = z.object({
  id: z.string().min(1).max(160),
  label: z.string().min(1).max(500),
  description: z.string().max(2_000).nullish(),
  is_correct: z.boolean().optional(),
});

const answerKeyProps = {
  correct_option_ids: z.array(z.string().min(1).max(80)).max(100).optional(),
  correct_answers: z.array(z.string().min(1).max(2_000)).max(20).optional(),
  explanation: z.string().max(5_000).nullish(),
  feedback_correct: z.string().max(2_000).nullish(),
  feedback_incorrect: z.string().max(2_000).nullish(),
};

const optionComponentSchema = z.object({
  component_type: z.enum(["option_group", "single_choice", "multiple_choice"]),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    description: z.string().max(2_000).nullish(),
    options: z.array(optionSchema).max(20).default([]),
    allow_custom: z.boolean().default(true),
    allow_skip: z.boolean().default(true),
    submit_label: z.string().min(1).max(80).nullish(),
    ...answerKeyProps,
  }),
  allowed_events: z.array(z.string()).max(10).default(["submit"]),
});

const textComponentSchema = z.object({
  component_type: z.enum(["fill_blank", "short_answer_table"]),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    description: z.string().max(2_000).nullish(),
    placeholder: z.string().max(500).nullish(),
    multiline: z.boolean().default(false),
    submit_label: z.string().min(1).max(80).nullish(),
    ...answerKeyProps,
  }),
  allowed_events: z.array(z.string()).max(10).default(["submit"]),
});

const imageComponentSchema = z.object({
  component_type: z.literal("image_frame"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    alt: z.string().max(500),
    src: z.union([z.string().url(), z.literal(""), z.null()]).optional(),
    status: z.enum([
      "queued",
      "running",
      "completed",
      "failed",
      "cancelled",
      "placeholder",
      "ready",
    ]),
    aspect_ratio: z.string().max(32).nullish(),
  }),
  allowed_events: z.array(z.string()).max(10).default([]),
});

const actionSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(80),
  event: z.string().min(1).max(80).optional(),
});

const weatherComponentSchema = z.object({
  component_type: z.literal("weather_card"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500).nullish(),
    location: z.string().min(1).max(240),
    condition: z.string().min(1).max(240),
    temperature_c: z.number().min(-100).max(100),
    high_c: z.number().min(-100).max(100).nullish(),
    low_c: z.number().min(-100).max(100).nullish(),
    summary: z.string().max(2_000).nullish(),
    unit: z.enum(["C", "F"]).default("C"),
    actions: z.array(actionSchema).max(5).default([]),
  }),
  allowed_events: z.array(z.string()).max(10).default([]),
});

const metricItemSchema = z.object({
  id: z.string().min(1).max(80).optional(),
  label: z.string().min(1).max(120),
  value: z.union([z.string().max(120), z.number()]),
  hint: z.string().max(240).nullish(),
});

const metricComponentSchema = z.object({
  component_type: z.literal("metric_card"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    description: z.string().max(2_000).nullish(),
    metrics: z.array(metricItemSchema).min(1).max(12),
    actions: z.array(actionSchema).max(5).default([]),
  }),
  allowed_events: z.array(z.string()).max(10).default([]),
});

const stepperSlotSchema = z.union([z.string().max(120), z.number()]).nullable();
const stepperStepSchema = z.object({
  caption: z.string().min(1).max(500),
  highlight: z.array(z.number().int().nonnegative()).max(64).optional(),
  slot_values: z.array(stepperSlotSchema).max(64).optional(),
  annotations: z.array(z.string().max(120)).max(64).optional(),
  note: z.string().max(500).optional(),
});
const stepperComponentSchema = z.object({
  component_type: z.literal("stepper"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    description: z.string().max(2_000).nullish(),
    controls: z.enum(["manual", "auto"]).optional().default("manual"),
    interval_ms: z.number().int().min(300).max(60_000).optional().default(1_000),
    slot_labels: z.array(z.string().max(20)).max(64).optional(),
    slots: z.array(stepperSlotSchema).max(64).optional(),
    steps: z.array(stepperStepSchema).min(1).max(120),
  }),
  allowed_events: z.array(z.string()).max(10).default([]),
});

const graphNodeSchema = z.object({
  id: z.string().min(1).max(160),
  ref: z.string().min(1).max(160),
  node_id: z.string().max(160).nullable(),
  label: z.string().min(1).max(500),
  description: z.string().max(4_000).default(""),
  node_type: z.enum(["root", "concept", "principle", "method", "application", "practice", "lab", "assessment", "open"]),
  change: z.enum(["add", "update"]),
  rationale: z.string().max(2_000),
});

const graphEdgeSchema = z.object({
  source_ref: z.string().min(1).max(160),
  target_ref: z.string().min(1).max(160),
  relation: z.enum(["contains", "prerequisite", "related", "contrast", "application", "analogy"]),
  rationale: z.string().max(2_000),
});

const graphProposalSchema = z.object({
  component_type: z.literal("graph_update_proposal"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.literal("1.0"),
  props: z.object({
    proposal_id: z.string().min(1).max(160),
    session_id: z.string().min(1).max(160).optional(),
    review: z.object({ version: z.number().int().positive().optional() }).optional(),
    mode: z.enum(["create", "update"]),
    graph_id: z.string().max(160).nullable().optional(),
    goal_id: z.string().max(160),
    base_revision: z.number().int().nonnegative().nullable().optional(),
    confirmed_revision: z.number().int().nonnegative().nullable().optional(),
    title: z.string().min(1).max(500),
    summary: z.string().max(4_000),
    nodes: z.array(graphNodeSchema).max(160),
    edges: z.array(graphEdgeSchema).max(360),
    material_count: z.number().int().nonnegative().optional(),
    confirmation_required: z.boolean(),
    status: z.enum(["proposed", "confirmed", "rejected", "undone"]),
    confirmed_node_ids: z.record(z.string(), z.string()).optional(),
    rejection_reason: z.string().max(2_000).optional(),
    can_undo: z.boolean().optional(),
  }),
  allowed_events: z.array(z.enum(["confirm", "reject", "undo", "redo"])).max(4),
});

const goalDraftFieldSchema = z.object({
  title: z.string().min(1).max(240),
  intent: z.string().max(240).optional(),
  time_limit: z.string().max(120).optional(),
  desired_outcome: z.string().max(4_000).optional(),
});

const goalDraftEditorSchema = z.object({
  component_type: z.literal("goal_draft_editor"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    description: z.string().max(2_000).nullish(),
    goal_id: z.string().max(160).optional(),
    goal_status: z.string().max(40).optional(),
    focus: z.enum(["title", "time", "outcome", "all"]).optional(),
    submit_label: z.string().max(80).nullish(),
    draft: goalDraftFieldSchema,
  }),
  allowed_events: z.array(z.string()).max(10).default(["submit"]),
});

const questionBatchItemSchema = z.object({
  key: z.string().min(1).max(80),
  prompt: z.string().min(1).max(500),
  input_type: z
    .enum([
      "single_choice",
      "multiple_choice",
      "fill_blank",
      "short_answer_table",
      "date",
    ])
    .default("single_choice"),
  placeholder: z.string().max(500).optional(),
  options: z.array(optionSchema).max(8).default([]),
  allow_custom: z.boolean().default(true),
  allow_skip: z.boolean().default(true),
  required: z.boolean().default(false),
});

const questionBatchSchema = z.object({
  component_type: z.literal("question_batch"),
  component_id: z.string().min(1).max(160).optional(),
  schema_version: z.string().min(1).max(32),
  props: z.object({
    title: z.string().min(1).max(500),
    description: z.string().max(2_000).nullish(),
    submit_label: z.string().max(80).nullish(),
    questions: z.array(questionBatchItemSchema).min(2).max(8),
  }),
  allowed_events: z.array(z.string()).max(10).default(["submit"]),
});

const trustedComponentSchema = z.union([
  optionComponentSchema,
  textComponentSchema,
  imageComponentSchema,
  weatherComponentSchema,
  metricComponentSchema,
  graphProposalSchema,
  goalDraftEditorSchema,
  questionBatchSchema,
  stepperComponentSchema,
  trainerComponentSchema,
]);

export type TrustedComponentAction = {
  componentId: string;
  componentType: string;
  event: string;
  payload: Record<string, unknown>;
};

function UnsupportedComponent({
  data,
  reason,
}: {
  data: Record<string, unknown>;
  reason: string;
}) {
  useUiLocale();
  return (
    <section className="message-component message-component--invalid" role="status">
      <div className="message-component__heading">
        <AlertTriangle className="size-4" />
        <div>
          <strong>{translateUi("组件已安全降级", "Component displayed in fallback mode")}</strong>
          <span>{reason}</span>
        </div>
      </div>
      <ExpandableContent label={translateUi("组件详情", "Component details")} lineLimit={18}>
        <pre>{JSON.stringify(data, null, 2)}</pre>
      </ExpandableContent>
    </section>
  );
}

export function TrustedComponentRenderer({
  data,
  fallbackId,
  interactive = true,
  onAction,
}: {
  data: Record<string, unknown>;
  fallbackId: string;
  /** When false, action buttons render but stay disabled (e.g. mid-stream). */
  interactive?: boolean;
  onAction?: (action: TrustedComponentAction) => void | Promise<void>;
}) {
  useUiLocale();
  const { sessionId: routeSession } = useParams();
  const persistence = usePartUIStatePersistence();
  const parsed = useMemo(() => trustedComponentSchema.safeParse(data), [data]);
  const [editingProposal, setEditingProposal] = useState('');
  const textStorageKey = fallbackId ? `text:${fallbackId}` : "";
  const batchStorageKey = fallbackId ? `batch:${fallbackId}` : "";
  const rawUiState =
    data.ui_state && typeof data.ui_state === "object" && !Array.isArray(data.ui_state)
      ? (data.ui_state as Record<string, unknown>)
      : null;
  const backendUiStateKey = useMemo(
    () => (rawUiState ? JSON.stringify(rawUiState) : ""),
    [rawUiState],
  );

  const initialText = useMemo(() => {
    if (rawUiState && typeof rawUiState.value === "string") {
      return rawUiState.value;
    }
    return textStorageKey
      ? readQuestionChoiceState<{ value: string }>(textStorageKey)?.value ?? ""
      : "";
    // Hydrate on mount / storage key change only; backend updates sync below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textStorageKey]);
  const initialBatch = useMemo(() => {
    const saved = rawUiState
      ? (rawUiState as {
          activeQuestionIndex?: number;
          batchAnswers?: Record<string, { labels: string[]; values: string[]; text?: string }>;
          batchDrafts?: Record<string, string[]>;
          batchSubmitted?: boolean;
        })
      : batchStorageKey
        ? readQuestionChoiceState<{
            activeQuestionIndex?: number;
            batchAnswers?: Record<string, { labels: string[]; values: string[]; text?: string }>;
            batchDrafts?: Record<string, string[]>;
            batchSubmitted?: boolean;
          }>(batchStorageKey)
        : null;
    return {
      hasSaved: Boolean(saved),
      activeQuestionIndex:
        typeof saved?.activeQuestionIndex === "number" ? saved.activeQuestionIndex : 0,
      batchAnswers: saved?.batchAnswers ?? {},
      batchDrafts: saved?.batchDrafts ?? {},
      batchSubmitted: Boolean(saved?.batchSubmitted),
    };
    // Hydrate on mount / storage key change only; backend updates sync below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchStorageKey]);

  const [textValue, setTextValue] = useState(initialText);
  const [goalDraftValue, setGoalDraftValue] = useState<{
    title: string;
    intent: string;
    time_limit: string;
    desired_outcome: string;
  }>({ title: "", intent: "", time_limit: "", desired_outcome: "" });
  const [batchAnswers, setBatchAnswers] = useState<
    Record<string, { labels: string[]; values: string[]; text?: string }>
  >(initialBatch.batchAnswers);
  const [batchDrafts, setBatchDrafts] = useState<Record<string, string[]>>(
    initialBatch.batchDrafts,
  );
  const [batchSubmitted, setBatchSubmitted] = useState(initialBatch.batchSubmitted);
  /** Tabbed-paging index for the aggregated question card (question_batch). */
  const [activeQuestionIndex, setActiveQuestionIndex] = useState(
    initialBatch.activeQuestionIndex,
  );
  const batchDirtyRef = useRef(initialBatch.hasSaved);
  const lastPersistedKeyRef = useRef("");
  const lastBackendKeyRef = useRef(backendUiStateKey);

  useEffect(() => {
    if (backendUiStateKey === lastBackendKeyRef.current) return;
    lastBackendKeyRef.current = backendUiStateKey;
    if (!rawUiState) return;
    if (backendUiStateKey === lastPersistedKeyRef.current) return;
    if (typeof rawUiState.value === "string") {
      lastPersistedKeyRef.current = backendUiStateKey;
      setTextValue(rawUiState.value);
    }
    if (
      typeof rawUiState.activeQuestionIndex === "number" ||
      rawUiState.batchAnswers !== undefined ||
      rawUiState.batchDrafts !== undefined
    ) {
      const saved = rawUiState as {
        activeQuestionIndex?: number;
        batchAnswers?: Record<string, { labels: string[]; values: string[]; text?: string }>;
        batchDrafts?: Record<string, string[]>;
        batchSubmitted?: boolean;
      };
      lastPersistedKeyRef.current = backendUiStateKey;
      batchDirtyRef.current = true;
      setActiveQuestionIndex(
        typeof saved.activeQuestionIndex === "number" ? saved.activeQuestionIndex : 0,
      );
      setBatchAnswers(saved.batchAnswers ?? {});
      setBatchDrafts(saved.batchDrafts ?? {});
      setBatchSubmitted(Boolean(saved.batchSubmitted));
    }
  }, [backendUiStateKey, rawUiState]);

  useEffect(() => {
    if (!batchDirtyRef.current) return;
    const payload = {
      activeQuestionIndex,
      batchAnswers,
      batchDrafts,
      batchSubmitted,
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastPersistedKeyRef.current) return;
    lastPersistedKeyRef.current = serialized;
    if (batchStorageKey) {
      writeQuestionChoiceState(batchStorageKey, payload);
    }
    if (fallbackId) {
      persistence?.persistPartUIState(fallbackId, payload, {
        immediate: batchSubmitted,
      });
    }
  }, [
    activeQuestionIndex,
    batchAnswers,
    batchDrafts,
    batchStorageKey,
    batchSubmitted,
    fallbackId,
    persistence,
  ]);

  // Third-party components are delivered with delivery_mode="sandbox_artifact".
  // They never match the built-in declarative schema below; delegate them to
  // SandboxArtifact, which renders the server-owned inert preview inside the
  // opaque-origin iframe and surfaces the P2-A trusted-renderer decision. This
  // is the safe downgrade path — third-party code still never enters the main
  // DOM and the iframe boundary (no allow-same-origin, connect-src 'none') is
  // never relaxed.
  const sandboxArtifact =
    data.delivery_mode === "sandbox_artifact" &&
    typeof data.sandbox_artifact === "object" &&
    data.sandbox_artifact !== null &&
    !Array.isArray(data.sandbox_artifact)
      ? (data.sandbox_artifact as Record<string, unknown>)
      : null;
  if (sandboxArtifact) {
    const props =
      typeof data.props === "object" && data.props !== null
        ? (data.props as Record<string, unknown>)
        : undefined;
    const title = typeof props?.title === "string" ? props.title : undefined;
    return (
      <SandboxArtifact
        data={title ? { ...sandboxArtifact, title } : sandboxArtifact}
      />
    );
  }

  if (!parsed.success) {
    const componentType =
      typeof data.component_type === "string" ? data.component_type : translateUi("未声明类型", "Unspecified type");
    return (
      <UnsupportedComponent
        data={data}
        reason={`未注册或数据未通过 Schema：${componentType}`}
      />
    );
  }

  const component = parsed.data;
  const componentId = component.component_id ?? fallbackId;

  if (component.component_type === "code_trainer") {
    return <StreamUIStateScope.Provider key={fallbackId} value={`code-trainer:${fallbackId}`}>
      <CodeTrainer props={component.props} interactive={interactive} onAsk={onAction && component.allowed_events.includes("submit") ? prompt => onAction({ componentId, componentType: "code_trainer", event: "submit", payload: { prompt } }) : undefined} />
    </StreamUIStateScope.Provider>;
  }

  function emit(event: string, payload: Record<string, unknown>) {
    return onAction?.({
      componentId,
      componentType: component.component_type,
      event,
      payload,
    });
  }

  if (
    component.component_type === "option_group" ||
    component.component_type === "single_choice" ||
    component.component_type === "multiple_choice"
  ) {
    const mode =
      component.component_type === "multiple_choice" ? "multiple" : "single";
    const initialOptionState: PersistedOptionGroupState | null =
      rawUiState &&
      (Array.isArray(rawUiState.values) || typeof rawUiState.customValue === "string")
        ? {
            values: Array.isArray(rawUiState.values)
              ? rawUiState.values.filter((item): item is string => typeof item === "string")
              : [],
            customValue:
              typeof rawUiState.customValue === "string" ? rawUiState.customValue : "",
            submitted: Boolean(rawUiState.submitted),
          }
        : null;
    return (
      <OptionGroup
        allowCustom={component.props.allow_custom}
        allowSkip={component.props.allow_skip}
        description={component.props.description ?? undefined}
        disabled={!interactive}
        initialState={initialOptionState}
        mode={mode}
        onStateChange={(nextState) => {
          if (fallbackId) {
            persistence?.persistPartUIState(fallbackId, nextState, {
              immediate: Boolean(nextState.submitted),
            });
          }
        }}
        onSubmit={(submission: OptionGroupSubmission) =>
          emit("submit", { ...submission })
        }
        options={component.props.options.map((option) => ({
          ...option,
          description: option.description ?? undefined,
        }))}
        storageKey={fallbackId ? `component:${fallbackId}` : undefined}
        submitLabel={component.props.submit_label ?? undefined}
        title={component.props.title}
      />
    );
  }

  if (
    component.component_type === "fill_blank" ||
    component.component_type === "short_answer_table"
  ) {
    const multiline =
      component.component_type === "short_answer_table" || component.props.multiline;
    const handleTextChange = (next: string) => {
      setTextValue(next);
      const payload = { value: next };
      lastPersistedKeyRef.current = JSON.stringify(payload);
      if (textStorageKey) {
        writeQuestionChoiceState(textStorageKey, payload);
      }
      if (fallbackId) {
        persistence?.persistPartUIState(fallbackId, payload);
      }
    };
    return (
      <section className="message-component" aria-label={component.props.title}>
        <div className="message-component__heading">
          <ShieldCheck className="size-4" />
          <div>
            <strong>{component.props.title}</strong>
            {component.props.description ? <span>{component.props.description}</span> : null}
          </div>
          <Badge variant="secondary">Schema {component.schema_version}</Badge>
        </div>
        {multiline ? (
          <Textarea
            aria-label={component.props.title}
            disabled={!interactive}
            onChange={(event) => handleTextChange(event.currentTarget.value)}
            placeholder={component.props.placeholder ?? undefined}
            value={textValue}
          />
        ) : (
          <Input
            aria-label={component.props.title}
            disabled={!interactive}
            onChange={(event) => handleTextChange(event.currentTarget.value)}
            placeholder={component.props.placeholder ?? undefined}
            value={textValue}
          />
        )}
        <div className="message-component__actions">
          <Button
            disabled={!interactive || !textValue.trim() || !component.allowed_events.includes("submit")}
            onClick={() => emit("submit", { value: textValue.trim() })}
            size="sm"
          >
            {component.props.submit_label ?? "提交"}
          </Button>
        </div>
      </section>
    );
  }

  if (component.component_type === "image_frame") {
    const src = component.props.src ?? undefined;
    const ready =
      Boolean(src) &&
      (component.props.status === "completed" ||
        component.props.status === "ready");
    return (
      <figure
        className="message-component message-image-frame"
        style={{ aspectRatio: component.props.aspect_ratio ?? "16 / 9" }}
      >
        {ready ? (
          <img alt={component.props.alt} src={src} />
        ) : (
          <div className="message-image-frame__state">
            <ImageIcon className="size-6" />
            <strong>{component.props.title}</strong>
            <span>{component.props.status}</span>
          </div>
        )}
      </figure>
    );
  }

  if (component.component_type === "weather_card") {
    const title = component.props.title ?? `${component.props.location} 天气`;
    return (
      <WeatherCard
        ariaLabel={title}
        data={component.props}
        interactive={interactive}
        actions={
          component.props.actions.length
            ? component.props.actions.map((action) => {
                const eventName = action.event ?? action.id;
                return (
                  <Button
                    disabled={!interactive || !component.allowed_events.includes(eventName)}
                    key={action.id}
                    onClick={() =>
                      emit(eventName, {
                        action_id: action.id,
                        location: component.props.location,
                        temperature_c: component.props.temperature_c,
                        condition: component.props.condition,
                      })
                    }
                    size="sm"
                  >
                    {action.label}
                  </Button>
                );
              })
            : null
        }
      />
    );
  }

  if (component.component_type === "metric_card") {
    return (
      <section
        aria-label={component.props.title}
        className="message-component metric-card"
      >
        <div className="message-component__heading">
          <div>
            <strong>{component.props.title}</strong>
            {component.props.description ? (
              <span>{component.props.description}</span>
            ) : null}
          </div>
        </div>
        <ul
          className="metric-card__grid"
          style={{ "--metric-columns": Math.min(component.props.metrics.length, 3) } as CSSProperties}
        >
          {component.props.metrics.map((metric, index) => (
            <li
              className="metric-card__item"
              key={metric.id ?? `${metric.label}-${index}`}
            >
              <span className="metric-card__label">{metric.label}</span>
              <strong className="metric-card__value">
                <span>{metric.value}</span>
              </strong>
              {metric.hint ? (
                <small className="metric-card__hint">{metric.hint}</small>
              ) : null}
            </li>
          ))}
        </ul>
        {component.props.actions.length ? (
          <div className="message-component__actions">
            {component.props.actions.map((action) => {
              const eventName = action.event ?? action.id;
              return (
                <Button
                  disabled={!interactive || !component.allowed_events.includes(eventName)}
                  key={action.id}
                  onClick={() =>
                    emit(eventName, {
                      action_id: action.id,
                      metrics: component.props.metrics,
                    })
                  }
                  size="sm"
                >
                  {action.label}
                </Button>
              );
            })}
          </div>
        ) : null}
      </section>
    );
  }

  if (component.component_type === "stepper") {
    return <StepperCard {...(component.props as StepperProps)} />;
  }

  if (component.component_type === "question_batch") {
    const batch = component.props;
    // Time-keyword heuristic: open text questions that ask about a date/time
    // render the calendar too, so the model never needs to know the exact
    // input_type to give the user a calendar picker.
    const TIME_KEYWORD_RE =
      /什么时候|日期|哪天|周几|星期|几号|deadline|截止|开始时间|结束时间|安排|时段|几点|时间|每天|每周/;
    const isAnswered = (question: z.infer<typeof questionBatchItemSchema>) => {
      const answer = batchAnswers[question.key];
      if (!answer) return false;
      if (
        question.input_type === "fill_blank" ||
        question.input_type === "short_answer_table" ||
        question.input_type === "date"
      )
        return Boolean(answer.text?.trim());
      return answer.values.length > 0;
    };
    // 已处理 = 已作答或已跳过（与极速问卷一致：跳过也算处理完一页）。
    const processedCount = batch.questions.filter(
      (question) => Boolean(batchAnswers[question.key]),
    ).length;
    const missingRequired = batch.questions.filter(
      (question) => question.required && !isAnswered(question),
    );
    const canSubmit =
      interactive &&
      missingRequired.length === 0 &&
      processedCount === batch.questions.length &&
      component.allowed_events.includes("submit");
    const typeLabel = (inputType: string) =>
      inputType === "single_choice"
        ? "单选"
        : inputType === "multiple_choice"
          ? "可多选"
          : inputType === "fill_blank"
            ? "填空"
            : inputType === "date"
              ? translateUi("日期", "Date")
              : translateUi("简答", "Short answer");
    const setText = (
      questionKey: string,
      text: string,
      labels: string[] = [],
    ) => {
      batchDirtyRef.current = true;
      setBatchSubmitted(false);
      setBatchAnswers((current) => ({
        ...current,
        [questionKey]: {
          ...current[questionKey],
          text,
          values: [],
          labels,
        },
      }));
    };
    const activeIndex = Math.min(
      activeQuestionIndex,
      Math.max(batch.questions.length - 1, 0),
    );
    const question = batch.questions[activeIndex];
    if (!question) return null;
    const currentAnswer = batchAnswers[question.key];
    const remaining = batch.questions.length - processedCount;
    const isChoice =
      question.input_type === "single_choice" ||
      question.input_type === "multiple_choice";
    const isDate =
      question.input_type === "date" ||
      (question.input_type !== "single_choice" &&
        question.input_type !== "multiple_choice" &&
        TIME_KEYWORD_RE.test(question.prompt));
    const isLast = activeIndex === batch.questions.length - 1;
    const openAnswered = isAnswered(question);

    function recordAndAdvance(
      key: string,
      answer: { labels: string[]; values: string[]; text?: string },
    ) {
      batchDirtyRef.current = true;
      setBatchSubmitted(false);
      setBatchAnswers((current) => ({ ...current, [key]: answer }));
      setBatchDrafts((current) => ({ ...current, [key]: answer.values }));
      if (!isLast) setActiveQuestionIndex(activeIndex + 1);
    }

    return (
      <section
        aria-label={batch.title}
        className="goal-flow-questionnaire goal-quiz question-batch"
      >
        <div className="goal-quiz-head">
          <div>
            <strong>
              {activeIndex + 1} / {batch.questions.length}
            </strong>
            <span className="goal-quiz-sub">
              {batch.description ??
                translateUi("回答会影响图谱边界与顺序；也可跳过，系统会记下透明假设。", "Answers affect graph scope and order. You may skip; assumptions will be recorded explicitly.")}
            </span>
          </div>
          <div className="goal-quiz-head__tools">
            <Badge variant="outline">{translateUi("智能体生成", "Agent generated")}</Badge>
            <StatePill label={translateUi("聚合问答", "Combined questions")} status="reviewing" />
          </div>
        </div>
        {processedCount > 0 ? (
          <div className="goal-quiz-stash" aria-label={translateUi("已答进度", "Answer progress")}>
            <span className="goal-quiz-stash-tag">{translateUi("已处理", "Processed ")} {processedCount} {translateUi("题", " question")}</span>
            <span className="goal-quiz-stash-text">
              {batch.questions
                .filter((item) => batchAnswers[item.key])
                .map((item) => {
                  const answer = batchAnswers[item.key];
                  const value =
                    answer?.text?.trim() ?? answer?.labels.join("、") ?? "";
                  return (value || translateUi("已跳过", "Skipped")).slice(0, 28);
                })
                .join(" · ")}
            </span>
          </div>
        ) : null}
        <div className="goal-quiz-card background-question">
          {isChoice ? (
            <OptionGroup
              allowCustom={question.allow_custom ?? true}
              allowSkip={question.allow_skip ?? true}
              description={undefined}
              disabled={!interactive}
              key={question.key}
              mode={
                question.input_type === "multiple_choice" ? "multiple" : "single"
              }
              onChange={(submission) => {
                batchDirtyRef.current = true;
                setBatchSubmitted(false);
                setBatchDrafts((current) => ({
                  ...current,
                  [question.key]: submission.values,
                }));
              }}
              onSubmit={(submission) =>
                recordAndAdvance(question.key, {
                  labels: submission.labels,
                  values: submission.values,
                })
              }
              options={question.options.map((option) => ({
                id: option.id,
                label: option.label,
                description: option.description ?? undefined,
              }))}
              submitLabel={
                !isLast
                  ? remaining > 1
                    ? `确认 · 还差 ${remaining - (currentAnswer ? 0 : 1)} 题`
                    : translateUi("确认并继续", "Confirm and continue")
                  : translateUi("确认本题", "Confirm answer")
              }
              title={question.prompt}
              value={currentAnswer?.values ?? batchDrafts[question.key] ?? undefined}
            />
          ) : (
            <div className="goal-quiz-card__open">
              <div className="goal-quiz-card__prompt">
                <strong>{question.prompt}</strong>
                <span className="question-batch__type">
                  {typeLabel(isDate ? "date" : question.input_type)}
                </span>
                {question.required ? (
                  <span className="question-batch__required">{translateUi("必答", "Required")}</span>
                ) : null}
              </div>
              {isDate ? (
                <div className="question-batch__date">
                  <DateScheduleCalendar
                    disabled={!interactive}
                    onChange={(dateKey, label) =>
                      setText(question.key, dateKey, [label])
                    }
                    value={currentAnswer?.text}
                  />
                  <Input
                    aria-label={`${question.prompt} 手动输入日期`}
                    className="option-group__custom"
                    disabled={!interactive}
                    onChange={(event) =>
                      setText(question.key, event.target.value)
                    }
                    placeholder={translateUi("或手动输入，如 2026-09-01", "Or enter a date, such as 2026-09-01")}
                    value={currentAnswer?.text ?? ""}
                  />
                </div>
              ) : (
                <div className="question-batch__open">
                  {question.input_type === "short_answer_table" ? (
                    <Textarea
                      aria-label={question.prompt}
                      disabled={!interactive}
                      onChange={(event) =>
                        setText(question.key, event.target.value)
                      }
                      placeholder={question.placeholder ?? translateUi("请输入…", "Enter…")}
                      value={currentAnswer?.text ?? ""}
                    />
                  ) : (
                    <Input
                      aria-label={question.prompt}
                      className="option-group__custom"
                      disabled={!interactive}
                      onChange={(event) =>
                        setText(question.key, event.target.value)
                      }
                      placeholder={question.placeholder ?? translateUi("请输入…", "Enter…")}
                      value={currentAnswer?.text ?? ""}
                    />
                  )}
                </div>
              )}
              <div className="goal-quiz-card__actions">
                {question.allow_skip !== false ? (
                  <Button
                    disabled={!interactive}
                    onClick={() =>
                      recordAndAdvance(question.key, { labels: [], values: [] })
                    }
                    size="sm"
                    variant="ghost"
                  >
                    {translateUi("跳过", "Skip")}
                  </Button>
                ) : null}
                <Button
                  disabled={!interactive || !openAnswered}
                  onClick={() =>
                    recordAndAdvance(
                      question.key,
                      currentAnswer ?? { labels: [], values: [] },
                    )
                  }
                  size="sm"
                >
                  {isLast ? translateUi("确认本题", "Confirm answer") : translateUi("确认并继续", "Confirm and continue")}
                  <ArrowRight className="size-4" />
                </Button>
              </div>
            </div>
          )}
        </div>
        <div className="goal-flow-questionnaire__footer goal-quiz-actions">
          <Button
            aria-label={translateUi("上一个澄清问题", "Previous clarification")}
            disabled={activeIndex === 0 || !interactive}
            onClick={() => {
              batchDirtyRef.current = true;
              setActiveQuestionIndex(activeIndex - 1);
            }}
            size="icon-sm"
            variant="ghost"
          >
            <ChevronLeft className="size-4" />
          </Button>
          <span>
            {processedCount}/{batch.questions.length} {translateUi("已处理", "Processed ")}
          </span>
          <Button
            aria-label={translateUi("下一个澄清问题", "Next clarification")}
            disabled={isLast || !interactive}
            onClick={() => {
              batchDirtyRef.current = true;
              setActiveQuestionIndex(activeIndex + 1);
            }}
            size="icon-sm"
            variant="ghost"
          >
            <ChevronRight className="size-4" />
          </Button>
          <Button
            disabled={!canSubmit}
            onClick={() => {
              batchDirtyRef.current = true;
              setBatchSubmitted(true);
              emit("submit", {
                answers: batch.questions.map((item) => {
                  const answer = batchAnswers[item.key];
                  const value =
                    answer?.text?.trim() ?? answer?.values.join("、") ?? "";
                  const label = answer?.labels.join("、") ?? "";
                  return {
                    key: item.key,
                    prompt: item.prompt,
                    value,
                    labels: label,
                    skipped: !value && !label,
                  };
                }),
              });
            }}
            size="sm"
          >
            {batchSubmitted ? (
              <CheckCircle2 className="size-3.5" />
            ) : (
              <Send className="size-3.5" />
            )}
            {batchSubmitted ? translateUi("已提交（可重新提交）", "Submitted (you can resubmit)") : batch.submit_label ?? translateUi("一次提交全部答案", "Submit all answers")}
          </Button>
        </div>
      </section>
    );
  }

  if (component.component_type === "goal_draft_editor") {
    const editor = component.props;
    const draftValue =
      goalDraftValue.title || goalDraftValue.intent || goalDraftValue.time_limit || goalDraftValue.desired_outcome
        ? goalDraftValue
        : {
            title: editor.draft.title,
            intent: editor.draft.intent ?? "",
            time_limit: editor.draft.time_limit ?? "",
            desired_outcome: editor.draft.desired_outcome ?? "",
          };
    const updateField = (field: "title" | "intent" | "time_limit" | "desired_outcome", value: string) =>
      setGoalDraftValue((current) => ({ ...current, [field]: value }));
    const canSubmit = interactive && draftValue.title.trim().length > 0;
    // 与极速模式的「确认学习目标」面板保持同款渲染与确认风格。
    return (
      <section
        aria-label={editor.title}
        className="goal-flow-review topic-preview-panel goal-draft-editor"
      >
        <div className="topic-preview-head">
          <div>
            <strong>{translateUi("确认学习目标", "Confirm learning goal")}</strong>
            <span className="topic-preview-sub">
              {editor.description ??
                translateUi("看一下、改一下措辞，提交后智能体会据此确认目标草稿。", "Review and edit the wording. The agent will use your submission to confirm the goal draft.")}
            </span>
          </div>
          <div className="goal-graph-review-tools">
            <StatePill
              label={editor.goal_status ? undefined : translateUi("草稿", "Draft")}
              status={editor.goal_status ?? "reviewing"}
            />
          </div>
        </div>
        <div className="goal-flow-review__form">
          <label>
            <span>{translateUi("目标名称", "Goal name")}</span>
            <Input
              aria-label={translateUi("目标名称", "Goal name")}
              disabled={!interactive}
              onChange={(event) => updateField("title", event.target.value)}
              value={draftValue.title}
            />
          </label>
          <label>
            <span>{translateUi("学习意图", "Learning intent")}</span>
            <Input
              aria-label={translateUi("学习意图", "Learning intent")}
              disabled={!interactive}
              onChange={(event) => updateField("intent", event.target.value)}
              value={draftValue.intent}
            />
          </label>
          <label className="goal-flow-review__wide">
            <span>{translateUi("期望结果", "Expected outcome")}</span>
            <Textarea
              aria-label={translateUi("期望结果", "Expected outcome")}
              disabled={!interactive}
              onChange={(event) =>
                updateField("desired_outcome", event.target.value)
              }
              placeholder={translateUi("希望通过什么方式验收学习成果？", "How should your learning outcome be assessed?")}
              value={draftValue.desired_outcome}
            />
          </label>
          <label>
            <span>{translateUi("时间约束", "Time constraints")}</span>
            <Input
              aria-label={translateUi("时间约束", "Time constraints")}
              disabled={!interactive}
              onChange={(event) => updateField("time_limit", event.target.value)}
              placeholder={translateUi("例如：每天 2 小时，共 3 周", "For example: 2 hours daily for 3 weeks")}
              value={draftValue.time_limit}
            />
          </label>
        </div>
        <div className="topic-preview-actions goal-flow-review__actions">
          <Button
            disabled={!canSubmit || !component.allowed_events.includes("submit")}
            onClick={() =>
              emit("submit", {
                draft: {
                  title: draftValue.title.trim(),
                  intent: draftValue.intent.trim(),
                  time_limit: draftValue.time_limit.trim(),
                  desired_outcome: draftValue.desired_outcome.trim(),
                },
              })
            }
            size="sm"
          >
            <Save className="size-3.5" />
            {editor.submit_label ?? translateUi("确认提交", "Confirm submission")}
          </Button>
        </div>
        <p className="goal-draft-editor__hint">
          {translateUi("修改会以结构化消息发回给智能体，由智能体确认目标草稿后再生成图谱。", "Edits are sent to the agent as a structured message. The agent confirms the goal draft before generating a graph.")}
        </p>
      </section>
    );
  }

  if (component.component_type !== "graph_update_proposal") {
    return (
      <UnsupportedComponent
        data={data}
        reason={translateUi("组件类型没有匹配到已注册渲染器", "No registered renderer matches this component type")}
      />
    );
  }
  const graphComponent = graphProposalSchema.parse(data);
  const proposal = graphComponent.props;
  const isCreate = proposal.mode === "create";
  const editableDraft = interactive && onAction && proposal.session_id && proposal.review?.version;
  const session = proposal.session_id || (routeSession !== 'new' ? routeSession : undefined);
  const managedUpdate = !isCreate && interactive && onAction && (proposal.status !== 'proposed' || proposal.confirmation_required);
  if (session && (managedUpdate || (isCreate && editableDraft && proposal.status === 'proposed' &&
    (editableDraft > 1 || editingProposal === proposal.proposal_id)))) {
    return <DraftCard session={session} id={proposal.proposal_id} allowed={graphComponent.allowed_events}
      onDecision={(decision, version, revision) => emit(decision, { proposal_id: proposal.proposal_id, version,
        ...(revision != null ? { revision } : {}) })} />;
  }
  const canDecide =
    interactive &&
    proposal.status === "proposed" &&
    proposal.confirmation_required;
  const canUndo =
    interactive &&
    proposal.status === "confirmed" &&
    (proposal.can_undo !== false) &&
    graphComponent.allowed_events.includes("undo");
  const statusLabel =
    proposal.status === "confirmed"
      ? isCreate
        ? translateUi("已通过审核", "Approved")
        : "已采纳"
      : proposal.status === "rejected"
        ? translateUi("已拒绝", "Denied")
        : proposal.status === "undone"
          ? "已撤销"
          : "待审核";
  const statusVariant =
    proposal.status === "confirmed"
      ? "default"
      : proposal.status === "rejected" || proposal.status === "undone"
        ? "secondary"
        : "outline";
  const statusKey =
    proposal.status === "confirmed"
      ? "approved"
      : proposal.status === "rejected"
        ? "failed"
        : proposal.status === "undone"
          ? "cancelled"
          : "reviewing";
  const confirmLabel = isCreate
    ? `确认生成 (${proposal.nodes.length})`
    : translateUi("确认写入图谱", "Apply to graph");

  // 增量更新（update）提案：保持原有紧凑布局。
  if (!isCreate) {
    return (
      <section
        className={
          interactive
            ? "graph-proposal"
            : "graph-proposal graph-proposal--locked"
        }
        aria-label={`图谱变更提案：${proposal.title}`}
        aria-disabled={!interactive || undefined}
      >
        <div className="graph-proposal__heading">
          <span>
            <Network className="size-4" />
          </span>
          <div>
            <p>{translateUi("图谱变更提案", "Graph change proposal")}</p>
            <strong>{proposal.title}</strong>
          </div>
          <Badge variant={statusVariant}>{statusLabel}</Badge>
        </div>
        <p className="graph-proposal__summary">{proposal.summary}</p>
        <div className="graph-proposal__stats">
          <span><strong>{proposal.nodes.length}</strong> {translateUi("个节点", " nodes")}</span>
          <span><strong>{proposal.edges.length}</strong> {translateUi("条关系", " relationships")}</span>
          {proposal.material_count ? <span><strong>{proposal.material_count}</strong> {translateUi("处资料引用", " source references")}</span> : null}
        </div>
        {proposal.nodes.length ? (
          <ul className="graph-proposal__nodes">
            {proposal.nodes.slice(0, 8).map((node) => (
              <li key={node.id}>
                <span data-change={node.change}>{node.change}</span>
                <div>
                  <strong>{node.label}</strong>
                  {node.description ? <small>{node.description}</small> : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
        {proposal.nodes.length > 8 ? (
          <p className="graph-proposal__more">{translateUi("另有", "Plus ")} {proposal.nodes.length - 8} {translateUi("个节点，确认前可在图谱工作台完整查看。", " nodes. Review the full graph in the workspace before confirming.")}</p>
        ) : null}
        {!interactive && proposal.status === "proposed" ? (
          <div className="graph-proposal__resolved graph-proposal__resolved--pending">
            <GitBranch className="size-3.5" />
            {translateUi("回答生成中，完成后可审核此提案", "Wait for the response to finish before reviewing this proposal")}
          </div>
        ) : canDecide ? (
          <div className="graph-proposal__actions">
            <Button
              disabled={!graphComponent.allowed_events.includes("reject")}
              onClick={() => emit("reject", { proposal_id: proposal.proposal_id })}
              size="sm"
              variant="ghost"
            >
              <X className="size-3.5" />{translateUi("拒绝", "Deny")}
            </Button>
            <Button
              disabled={!graphComponent.allowed_events.includes("confirm")}
              onClick={() => emit("confirm", { proposal_id: proposal.proposal_id })}
              size="sm"
            >
              <CheckCircle2 className="size-3.5" />{confirmLabel}
            </Button>
          </div>
        ) : proposal.status === "confirmed" ? (
          <div className="graph-proposal__resolved graph-proposal__resolved--confirmed">
            <div className="graph-proposal__resolved-copy">
              <CheckCircle2 className="size-3.5" />
              <span>
                {translateUi("已写入图谱", "Applied to graph")}
                {proposal.confirmed_revision != null
                  ? ` 修订 v${proposal.confirmed_revision}`
                  : ""}
              </span>
            </div>
            {canUndo ? (
              <Button
                onClick={() => emit("undo", { proposal_id: proposal.proposal_id })}
                size="sm"
                variant="ghost"
              >
                <Undo2 className="size-3.5" />{translateUi("撤销", "Undo")}
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="graph-proposal__resolved">
            <GitBranch className="size-3.5" />
            {proposal.status === "rejected"
              ? proposal.rejection_reason
                ? `已拒绝：${proposal.rejection_reason}`
                : translateUi("该提案已拒绝，正式图谱未被修改", "Proposal rejected. The published graph is unchanged")
              : proposal.status === "undone"
                ? translateUi("该提案写入已撤销，图谱已恢复", "Proposal changes reverted. The graph was restored")
                : translateUi("该提案已结束", "Proposal closed")}
          </div>
        )}
      </section>
    );
  }

  // create 模式：与极速模式「审核初始图谱」1:1 复刻，确认即通过审核并发布。
  const nodeByRef = new Map<string, (typeof proposal.nodes)[number]>();
  for (const node of proposal.nodes) {
    nodeByRef.set(node.ref, node);
    nodeByRef.set(node.id, node);
    if (node.node_id) nodeByRef.set(node.node_id, node);
  }
  return (
    <section
      className="goal-flow-graph-review topic-preview-panel graph-proposal is-create-panel"
      aria-label={`审核初始图谱：${proposal.title}`}
      aria-disabled={!interactive || undefined}
    >
      <div className="topic-preview-head">
        <div>
          <strong>{translateUi("审核初始图谱", "Review initial graph")}</strong>
          <span className="topic-preview-sub">
            {proposal.summary ||
              translateUi("未修改的节点视为已接受。确认即通过审核，图谱将发布并绑定到学习会话。", "Unchanged nodes are treated as accepted. Confirming publishes the graph and links it to the learning conversation.")}
          </span>
        </div>
        <div className="goal-graph-review-tools">
          <Badge variant={statusVariant}>{statusLabel}</Badge>
          <StatePill label={translateUi("新建", "New")} status={statusKey} />
        </div>
      </div>
      <p className="goal-flow-graph-review__summary">
        {proposal.nodes.length} {translateUi("个节点 ·", " nodes · ")} {proposal.edges.length} {translateUi("条关系", " relationships")}
        {proposal.material_count ? ` · ${proposal.material_count} 处资料引用` : ""} {translateUi("· 确认即通过审核并发布", "· Confirm to approve and publish")}
      </p>
      <div className="goal-flow-node-grid topic-preview-list">
        {proposal.nodes.map((node) => (
          <article
            className="goal-flow-node topic-preview-card is-accepted"
            key={node.id}
          >
            <div className="goal-flow-node__head">
              <Badge
                variant={node.node_type === "root" ? "default" : "secondary"}
              >
                {node.node_type === "root" ? "根节点" : node.node_type}
              </Badge>
              <span
                className="graph-proposal__change"
                data-change={node.change}
              >
                {node.change === "add" ? translateUi("新增", "Add") : "更新"}
              </span>
            </div>
            <div className="goal-flow-node__content topic-preview-card-body">
              <h3>{node.label}</h3>
              <p>{node.description}</p>
            </div>
          </article>
        ))}
      </div>
      {proposal.edges.length ? (
        <div className="goal-flow-edge-review" aria-label={translateUi("候选图谱关系", "Candidate graph relationships")}>
          <div className="goal-flow-edge-review__head">
            <strong>{translateUi("节点关系", "Node relationships")}</strong>
            <span>{proposal.edges.length} {translateUi("条", " items")}</span>
          </div>
          <ul>
            {proposal.edges.map((edge, index) => (
              <li
                key={`${edge.source_ref}-${edge.target_ref}-${index}`}
              >
                <span>
                  {nodeByRef.get(edge.source_ref)?.label ?? edge.source_ref}
                </span>
                <ArrowRight aria-hidden="true" className="size-3.5" />
                <span>
                  {nodeByRef.get(edge.target_ref)?.label ?? edge.target_ref}
                </span>
                <Badge variant="outline">{edge.relation}</Badge>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!interactive && proposal.status === "proposed" ? (
        <div className="graph-proposal__resolved graph-proposal__resolved--pending">
          <GitBranch className="size-3.5" />
          {translateUi("回答生成中，完成后可审核此图谱", "Wait for the response to finish before reviewing this graph")}
        </div>
      ) : canDecide ? (
        <div className="topic-preview-actions goal-flow-review__actions">
          {editableDraft && <Button size="sm" variant="outline" onClick={() => setEditingProposal(proposal.proposal_id)}>逐项改稿</Button>}
          <Button
            disabled={!graphComponent.allowed_events.includes("reject")}
            onClick={() => emit("reject", { proposal_id: proposal.proposal_id, ...(editableDraft ? {version: editableDraft} : {}) })}
            size="sm"
            variant="ghost"
          >
            <X className="size-3.5" />{translateUi("拒绝", "Deny")}
          </Button>
          <Button
            disabled={!graphComponent.allowed_events.includes("confirm")}
            onClick={() => emit("confirm", { proposal_id: proposal.proposal_id, ...(editableDraft ? {version: editableDraft} : {}) })}
            size="sm"
          >
            <CheckCircle2 className="size-3.5" />
            {confirmLabel}
          </Button>
        </div>
      ) : proposal.status === "confirmed" ? (
        <div className="graph-proposal__resolved graph-proposal__resolved--confirmed">
          <div className="graph-proposal__resolved-copy">
            <CheckCircle2 className="size-3.5" />
            <span>
              {translateUi("已通过审核并发布", "Approved and published")}
              {proposal.confirmed_revision != null
                ? ` 修订 v${proposal.confirmed_revision}`
                : ""}
            </span>
          </div>
          {canUndo ? (
            <Button
              onClick={() => emit("undo", { proposal_id: proposal.proposal_id })}
              size="sm"
              variant="ghost"
            >
              <Undo2 className="size-3.5" />{translateUi("撤销", "Undo")}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="graph-proposal__resolved">
          <GitBranch className="size-3.5" />
          {proposal.status === "rejected"
            ? proposal.rejection_reason
              ? `已拒绝：${proposal.rejection_reason}`
              : translateUi("该提案已拒绝，图谱未被发布", "Proposal rejected. The graph was not published")
            : proposal.status === "undone"
              ? translateUi("该提案发布已撤销，图谱已移除", "Publication reverted. The graph was removed")
              : translateUi("该提案已结束", "Proposal closed")}
        </div>
      )}
    </section>
  );
}
