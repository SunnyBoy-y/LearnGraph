import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "react-router-dom";
import {
  BookOpenText,
  Brain,
  CalendarDays,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Copy,
  History,
  LoaderCircle,
  Mail,
  MessageSquarePlus,
  Mic,
  Network,
  NotebookPen,
  Quote,
  RefreshCw,
  Repeat,
  RotateCcw,
  Send,
  Settings2,
  Share2,
  Sparkles,
  Target,
  X,
} from "lucide-react";

import {
  applyReflectionStrategy,
  confirmReflectionCandidates,
  createReflectionFollowup,
  dismissReflectionCandidate,
  generateReflection,
  getReflection,
  getReflectionCalendar,
  getReflectionPreferences,
  getReflectionTimeline,
  listReflections,
  listSessions,
  rollbackReflectionStrategy,
  shareReflection,
  updateReflectionNotes,
  updateReflectionPreferences,
} from "@/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DictationBar } from "@/components/chat/dictation-bar";
import { CompactModelPicker } from "@/components/shared/compact-model-picker";
import { useComposerDictation } from "@/hooks/use-composer-dictation";
import { setSessionComposerPrefs } from "@/lib/session-composer-prefs";
import { cn } from "@/lib/utils";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type {
  ReflectionMemoryCategory,
  ReflectionPeriodType,
  ReflectionPerspective,
  ReflectionReportDetail,
  ReflectionShareChannel,
  ReflectionStyle,
} from "@/types/reflections";

import { DiaryBlockStream } from "./diary-blocks";
import "./reflections.css";

const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];
const PERIOD_LABELS: Record<ReflectionPeriodType, string> = {
  get daily() { return translateUi("每日", "Daily") },
  get weekly() { return translateUi("每周", "Weekly") },
  get monthly() { return translateUi("每月", "Monthly") },
};
const REPORT_TITLE_LABELS: Record<ReflectionPeriodType, string> = {
  daily: "我的一天",
  weekly: "我的一周",
  monthly: "我的一个月",
};
const STYLE_LABELS: Record<ReflectionStyle, string> = {
  gentle: "温柔陪伴",
  humorous_friend: "幽默损友",
  sharp: "犀利毒舌",
  professional: "专业复盘",
};
const PERSPECTIVE_LABELS: Record<ReflectionPerspective, string> = {
  you: "你的一天",
  me: "我的一天",
  us: "我们的一天",
};
const MEMORY_CATEGORY_LABELS: Record<ReflectionMemoryCategory, string> = {
  short_term_state: "短期状态",
  factual_memory: "事实记忆",
  long_term_preference: "长期偏好",
  shared_experience: "共同经历",
  agent_experience: "自身经历",
  behavior_strategy: "行为策略",
};

function formatEditorialDate(periodType: ReflectionPeriodType, periodKey: string): string {
  if (periodType === "daily" && /^\d{4}-\d{2}-\d{2}$/.test(periodKey)) {
    const [y, m, d] = periodKey.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const weekdays = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
    return `${y}.${String(m).padStart(2, "0")}.${String(d).padStart(2, "0")}  ${weekdays[dt.getDay()]}`;
  }
  return formatChinesePeriodDate(periodType, periodKey);
}

function formatIsoDate(dateObj: Date): string {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatIsoWeek(dateObj: Date): string {
  const tmp = new Date(Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()));
  const dayNum = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function formatMonthKey(dateObj: Date): string {
  return `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}`;
}

function formatChinesePeriodDate(periodType: ReflectionPeriodType, periodKey: string): string {
  if (periodType === "daily" && /^\d{4}-\d{2}-\d{2}$/.test(periodKey)) {
    const [y, m, d] = periodKey.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const weekdays = [translateUi("星期日", "Sunday"), translateUi("星期一", "Monday"), translateUi("星期二", "Tuesday"), translateUi("星期三", "Wednesday"), translateUi("星期四", "Thursday"), translateUi("星期五", "Friday"), translateUi("星期六", "Saturday")];
    return `${m} 月 ${d} 日 · ${weekdays[dt.getDay()]}`;
  }
  if (periodType === "weekly") {
    return `${periodKey} · 周度回顾`;
  }
  if (periodType === "monthly" && /^\d{4}-\d{2}$/.test(periodKey)) {
    const [y, m] = periodKey.split("-").map(Number);
    return `${y} 年 ${m} 月 · 月度回顾`;
  }
  return periodKey;
}

function getMonthGridOffset(year: number, month: number): number {
  // Monday = 0 .. Sunday = 6
  const firstDay = new Date(year, month - 1, 1).getDay();
  return (firstDay + 6) % 7;
}

export function ReflectionsPage() {
  useUiLocale();
  const { workspaceId = "", reportId: routeReportId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const today = useMemo(() => new Date(), []);
  const [periodType, setPeriodType] = useState<ReflectionPeriodType>("daily");
  const [viewMode, setViewMode] = useState<"report" | "timeline">("report");
  const [calYear, setCalYear] = useState(today.getFullYear());
  const [calMonth, setCalMonth] = useState(today.getMonth() + 1);
  const [selectedDate, setSelectedDate] = useState<string>(formatIsoDate(today));
  const [activeReportId, setActiveReportId] = useState<string | null>(routeReportId ?? null);

  // Interactive modals & inputs
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesDraft, setNotesDraft] = useState("");
  const [followupInput, setFollowupInput] = useState("");
  const [followupModel, setFollowupModel] = useState<{ providerId: string; modelId: string }>({
    providerId: "",
    modelId: "",
  });
  const [selectedCandidateIds, setSelectedCandidateIds] = useState<string[]>([]);
  const [auxExpanded, setAuxExpanded] = useState(false);
  const [auxTab, setAuxTab] = useState<"memory" | "evidence" | "chat">("memory");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [shareChannel, setShareChannel] = useState<ReflectionShareChannel>("wechat");
  const [shareDraft, setShareDraft] = useState("");
  const [strategyBusyId, setStrategyBusyId] = useState<string | null>(null);

  // Settings form state
  const [prefStyle, setPrefStyle] = useState<ReflectionStyle>("humorous_friend");
  const [prefAuto, setPrefAuto] = useState(false);
  const [prefTime, setPrefTime] = useState("22:00");
  const [prefMemoryFeedback, setPrefMemoryFeedback] = useState(true);
  const [prefExcludedIds, setPrefExcludedIds] = useState<string[]>([]);

  const prefsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "reflections-preferences"),
    queryFn: () => getReflectionPreferences(),
    enabled: Boolean(workspaceId),
  });

  const calendarQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "reflections-calendar", calYear, calMonth),
    queryFn: () => getReflectionCalendar({ year: calYear, month: calMonth }),
    enabled: Boolean(workspaceId),
  });

  const reportsListQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "reflections-list", periodType),
    queryFn: () => listReflections({ period_type: periodType, limit: 20 }),
    enabled: Boolean(workspaceId),
  });

  const timelineQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "reflections-timeline"),
    queryFn: () => getReflectionTimeline(30),
    enabled: Boolean(workspaceId) && viewMode === "timeline",
  });

  const sessionsQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "reflections-sessions-for-exclusion"),
    queryFn: () => listSessions(),
    enabled: Boolean(workspaceId) && settingsOpen,
  });

  const reportDetailQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "reflection-detail", activeReportId),
    queryFn: () => getReflection(activeReportId!),
    enabled: Boolean(workspaceId) && Boolean(activeReportId),
  });

  // Sync route param
  useEffect(() => {
    if (routeReportId) {
      setActiveReportId(routeReportId);
      setViewMode("report");
    }
  }, [routeReportId]);

  // Auto-select latest report for current periodType when none selected
  useEffect(() => {
    if (!activeReportId && reportsListQuery.data && reportsListQuery.data.length > 0) {
      setActiveReportId(reportsListQuery.data[0].id);
    }
  }, [activeReportId, reportsListQuery.data]);

  // Sync settings form when loaded
  useEffect(() => {
    if (prefsQuery.data) {
      setPrefStyle(prefsQuery.data.default_style);
      setPrefAuto(prefsQuery.data.auto_enabled);
      setPrefTime(prefsQuery.data.generation_time);
      setPrefMemoryFeedback(prefsQuery.data.memory_feedback_enabled);
      setPrefExcludedIds(prefsQuery.data.excluded_session_ids);
    }
  }, [prefsQuery.data]);

  // Reset candidate selections whenever active report changes (never default-check)
  const activeReport: ReflectionReportDetail | undefined = reportDetailQuery.data;
  useEffect(() => {
    if (activeReport) {
      setSelectedCandidateIds([]);
      setNotesDraft(activeReport.manual_notes_text || "");
      setShareDraft(
        activeReport.share_snippet ||
          `${activeReport.headline}\n\n${activeReport.summary}`,
      );
      setAuxExpanded(false);
    }
  }, [activeReport?.id, activeReport?.revision]);

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "reflections-calendar") });
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "reflections-list") });
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "reflections-timeline") });
    if (activeReportId) {
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "reflection-detail", activeReportId),
      });
    }
  };

  const generateMutation = useMutation({
    mutationFn: (input: {
      period_type: ReflectionPeriodType;
      period_key?: string;
      style?: ReflectionStyle;
      force?: boolean;
      manual_notes?: string;
    }) => generateReflection(input),
    onSuccess: (report) => {
      setActiveReportId(report.id);
      setViewMode("report");
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "reflection-detail", report.id),
        report,
      );
      invalidateAll();
      toast.success(
        report.status === "insufficient_activity"
          ? "该周期暂无足够记录，可补充线下笔记后重新生成"
          : "回顾已生成",
      );
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "生成回顾失败" }),
  });

  const saveNotesMutation = useMutation({
    mutationFn: (input: { reportId: string; manual_notes: string; regenerate: boolean }) =>
      updateReflectionNotes(input.reportId, {
        manual_notes: input.manual_notes,
        regenerate: input.regenerate,
      }),
    onSuccess: (report) => {
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "reflection-detail", report.id),
        report,
      );
      invalidateAll();
      setNotesOpen(false);
      toast.success("已保存补充记录");
    },
    onError: (err: Error) => toast.error(err, { errorSummary: translateUi("保存失败", "Failed to save") }),
  });

  const confirmCandidatesMutation = useMutation({
    mutationFn: (input: { reportId: string; ids: string[] }) =>
      confirmReflectionCandidates(input.reportId, input.ids),
    onSuccess: (res) => {
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "reflection-detail", res.report.id),
        res.report,
      );
      invalidateAll();
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "memory") });
      toast.success(`已将 ${res.confirmed_ids.length} 条记忆写入长期记忆系统`);
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "确认记忆失败" }),
  });

  const dismissCandidateMutation = useMutation({
    mutationFn: (input: { reportId: string; candidateId: string }) =>
      dismissReflectionCandidate(input.reportId, input.candidateId),
    onSuccess: (report) => {
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "reflection-detail", report.id),
        report,
      );
      invalidateAll();
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "忽略失败" }),
  });

  const savePrefsMutation = useMutation({
    mutationFn: () =>
      updateReflectionPreferences({
        default_style: prefStyle,
        auto_enabled: prefAuto,
        generation_time: prefTime,
        memory_feedback_enabled: prefMemoryFeedback,
        excluded_session_ids: prefExcludedIds,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(workspaceQueryKey(workspaceId, "reflections-preferences"), data);
      setSettingsOpen(false);
      toast.success("回顾偏好已更新");
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "保存偏好失败" }),
  });

  const followupMutation = useMutation({
    mutationFn: (input: { reportId: string; prompt: string }) =>
      createReflectionFollowup(input.reportId, input.prompt),
    onSuccess: (res) => {
      setFollowupInput("");
      if (followupModel.providerId || followupModel.modelId) {
        setSessionComposerPrefs(res.session_id, {
          providerId: followupModel.providerId || undefined,
          modelId: followupModel.modelId || undefined,
        });
      }
      navigate(`/w/${workspaceId}/chat/${res.session_id}`);
      window.setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent("learngraph:compose", {
            detail: { content: res.initial_prompt, autoSend: true },
          }),
        );
      }, 180);
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "发起追问对话失败" }),
  });

  const followupDictation = useComposerDictation({
    workspaceId,
    draft: followupInput,
    onDraftChange: setFollowupInput,
    onSendRequest: (finalText) => {
      if (activeReport && !followupMutation.isPending && finalText.trim()) {
        followupMutation.mutate({ reportId: activeReport.id, prompt: finalText.trim() });
      }
    },
    disabled: followupMutation.isPending || !activeReport,
    scopeKey: `reflections-followup:${activeReport?.id ?? "none"}`,
  });

  const shareMutation = useMutation({
    mutationFn: (input: { reportId: string; channel: ReflectionShareChannel; custom_text: string }) =>
      shareReflection(input.reportId, {
        channel: input.channel,
        custom_text: input.custom_text,
      }),
    onSuccess: (res) => {
      if (res.status === "sent") {
        toast.success(res.detail || "已分享日记片段");
        setShareOpen(false);
      } else {
        toast.info(res.detail || "渠道暂未就绪，可直接复制片段发送");
      }
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "分享失败" }),
  });

  const applyStrategyMutation = useMutation({
    mutationFn: (input: { reportId: string; changesetId: string }) => {
      setStrategyBusyId(input.changesetId);
      return applyReflectionStrategy(input.reportId, input.changesetId);
    },
    onSuccess: (res) => {
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "reflection-detail", res.report.id),
        res.report,
      );
      invalidateAll();
      toast.success("已将该行为策略写入 RSI 进化系统（支持随时回滚）");
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "启用策略失败" }),
    onSettled: () => setStrategyBusyId(null),
  });

  const rollbackStrategyMutation = useMutation({
    mutationFn: (input: { reportId: string; changesetId: string }) => {
      setStrategyBusyId(input.changesetId);
      return rollbackReflectionStrategy(input.reportId, input.changesetId);
    },
    onSuccess: (res) => {
      queryClient.setQueryData(
        workspaceQueryKey(workspaceId, "reflection-detail", res.report.id),
        res.report,
      );
      invalidateAll();
      toast.success("已回滚该行为策略");
    },
    onError: (err: Error) => toast.error(err, { errorSummary: "回滚策略失败" }),
    onSettled: () => setStrategyBusyId(null),
  });

  const handlePeriodSwitch = (next: ReflectionPeriodType) => {
    setPeriodType(next);
    setViewMode("report");
    setActiveReportId(null);
  };

  const handleGenerateCurrentPeriod = (force = false) => {
    const key =
      periodType === "daily"
        ? selectedDate
        : periodType === "weekly"
          ? formatIsoWeek(today)
          : formatMonthKey(today);
    generateMutation.mutate({
      period_type: periodType,
      period_key: key,
      style: prefStyle,
      force,
    });
  };

  const handleCalendarDayClick = (dayDate: string, reportId?: string | null) => {
    setSelectedDate(dayDate);
    setPeriodType("daily");
    setViewMode("report");
    setPickerOpen(false);
    if (reportId) {
      setActiveReportId(reportId);
    } else {
      generateMutation.mutate({
        period_type: "daily",
        period_key: dayDate,
        style: prefStyle,
        force: false,
      });
    }
  };

  const handleDateStep = (deltaDays: number) => {
    if (periodType !== "daily") return;
    const [y, m, d] = selectedDate.split("-").map(Number);
    const next = new Date(y, m - 1, d + deltaDays);
    const nextIso = formatIsoDate(next);
    setCalYear(next.getFullYear());
    setCalMonth(next.getMonth() + 1);
    const matched = calendarQuery.data?.days.find((item) => item.date === nextIso);
    handleCalendarDayClick(nextIso, matched?.report_id);
  };

  const handleMonthStep = (delta: number) => {
    const next = new Date(calYear, calMonth - 1 + delta, 1);
    setCalYear(next.getFullYear());
    setCalMonth(next.getMonth() + 1);
  };

  const pendingCandidates = activeReport
    ? activeReport.candidates.filter((c) => c.status === "pending")
    : [];
  const activePreset = prefsQuery.data?.style_presets.find((p) => p.id === prefStyle);
  const monthOffset = getMonthGridOffset(calYear, calMonth);
  const journalDoc = activeReport?.journal_document ?? null;
  const journalBlocks =
    journalDoc?.content_blocks && journalDoc.content_blocks.length > 0
      ? journalDoc.content_blocks
      : (activeReport?.blocks ?? []);
  const isEditorialDiary = journalBlocks.length > 0;
  const journalTheme = journalDoc?.theme || "paper";
  const journalLayout = journalDoc?.layout || "single_column";
  const journalTitle = journalDoc?.title || activeReport?.headline || "";
  const journalSubtitle = journalDoc?.subtitle || "";
  const journalDateLabel =
    journalDoc?.date_label ||
    (activeReport ? formatEditorialDate(activeReport.period_type, activeReport.period_key) : "");
  const journalIssueLabel =
    journalDoc?.issue_label ||
    activeReport?.author_name ||
    (activeReport ? REPORT_TITLE_LABELS[activeReport.period_type] : "");
  const journalReadingNote = journalDoc?.reading_note || activeReport?.author_signature || "";
  const pendingAuxCount =
    pendingCandidates.length +
    (activeReport?.strategy_proposals?.filter((s) => s.status === "validated").length ?? 0);

  return (
    <div
      className={`reflections-shell ${isEditorialDiary && journalLayout === "editorial_split" ? "is-wide-canvas" : ""}`}
    >
      {/* Minimal Top Navigation Bar (Single-Column Reading Flow) */}
      <nav className="reflections-topbar" aria-label="日记导航">
        <div className="reflections-topbar-left">
          <div className="reflections-period-tabs" role="tablist" aria-label="回顾周期">
            {(["daily", "weekly", "monthly"] as ReflectionPeriodType[]).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={viewMode === "report" && periodType === item}
                className={`reflections-period-tab ${viewMode === "report" && periodType === item ? "is-active" : ""}`}
                onClick={() => handlePeriodSwitch(item)}
              >
                {PERIOD_LABELS[item]}
              </button>
            ))}
          </div>

          <div className="reflections-date-stepper">
            {periodType === "daily" && (
              <Button
                size="icon"
                variant="ghost"
                className="h-8 w-8"
                title="前一天"
                aria-label="前一天"
                onClick={() => handleDateStep(-1)}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
            )}
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <button type="button" className="reflections-date-trigger">
                  <CalendarDays className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{activeReport?.period_key || selectedDate}</span>
                  <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="reflections-picker-popover">
                {periodType === "daily" && (
                  <div className="reflections-calendar">
                    <div className="reflections-cal-nav">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        aria-label="上个月"
                        onClick={() => handleMonthStep(-1)}
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </Button>
                      <span className="reflections-cal-month">
                        {calYear} {translateUi("年", " year ")} {calMonth} {translateUi("月", " month ")}
                      </span>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        aria-label="下个月"
                        onClick={() => handleMonthStep(1)}
                      >
                        <ChevronRight className="h-4 w-4" />
                      </Button>
                    </div>
                    <div className="reflections-cal-weekdays">
                      {WEEKDAY_LABELS.map((w) => (
                        <span key={w} className="reflections-cal-weekday">
                          {w}
                        </span>
                      ))}
                    </div>
                    <div className="reflections-cal-grid">
                      {Array.from({ length: monthOffset }).map((_, idx) => (
                        <span key={`pad-${idx}`} />
                      ))}
                      {(calendarQuery.data?.days ?? []).map((day) => {
                        const dayNum = Number(day.date.slice(-2));
                        const isSelected = selectedDate === day.date && periodType === "daily";
                        return (
                          <button
                            key={day.date}
                            type="button"
                            className={`reflections-cal-day ${isSelected ? "is-selected" : ""}`}
                            title={day.headline || day.date}
                            onClick={() => handleCalendarDayClick(day.date, day.report_id)}
                          >
                            <span>{dayNum}</span>
                            {day.has_report && (
                              <span
                                className={`reflections-cal-dot ${day.status === "insufficient_activity" ? "is-muted" : ""}`}
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="reflections-recent">
                  <div className="reflections-recent-heading">
                    <span>近期{PERIOD_LABELS[periodType]}日记</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      disabled={generateMutation.isPending}
                      onClick={() => {
                        setPickerOpen(false);
                        handleGenerateCurrentPeriod(false);
                      }}
                    >
                      <Sparkles className="mr-1 h-3 w-3" />
                      写今天
                    </Button>
                  </div>
                  {(reportsListQuery.data ?? []).slice(0, 6).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`reflections-recent-item ${activeReportId === item.id && viewMode === "report" ? "is-active" : ""}`}
                      onClick={() => {
                        setActiveReportId(item.id);
                        setPeriodType(item.period_type);
                        setViewMode("report");
                        setPickerOpen(false);
                        if (item.period_type === "daily") {
                          setSelectedDate(item.period_key);
                        }
                      }}
                    >
                      <div className="reflections-recent-meta">
                        <span>{item.period_key}</span>
                        {item.pending_candidate_count > 0 && (
                          <span>+{item.pending_candidate_count} {translateUi("待确认", "Awaiting confirmation")}</span>
                        )}
                      </div>
                      <div className="reflections-recent-headline">{item.headline}</div>
                    </button>
                  ))}
                  {reportsListQuery.data && reportsListQuery.data.length === 0 && (
                    <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                      {translateUi("暂无", "None yet")}{PERIOD_LABELS[periodType]}记录
                    </div>
                  )}
                </div>
              </PopoverContent>
            </Popover>
            {periodType === "daily" && (
              <Button
                size="icon"
                variant="ghost"
                className="h-8 w-8"
                title="后一天"
                aria-label="后一天"
                onClick={() => handleDateStep(1)}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        <div className="reflections-topbar-right">
          <Button
            size="icon"
            variant={viewMode === "timeline" ? "secondary" : "ghost"}
            className="h-8 w-8"
            title="成长时间线"
            aria-label="成长时间线"
            onClick={() => setViewMode(viewMode === "timeline" ? "report" : "timeline")}
          >
            <History className="h-4 w-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="h-8 w-8"
            title="回顾偏好与风格设置"
            aria-label="回顾偏好与风格设置"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings2 className="h-4 w-4" />
          </Button>
        </div>
      </nav>

      {/* Centered Single-Column Diary Canvas */}
      <main className="reflections-main">
        {viewMode === "timeline" ? (
          <section className="reflections-report-card">
            <div className="reflections-report-topbar">
              <div className="reflections-report-title-group">
                <History className="h-4 w-4" />
                <span>成长时间线</span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setViewMode("report")}>
                返回报告
              </Button>
            </div>
            <div className="reflections-report-body">
              {timelineQuery.isLoading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                  加载成长时间线…
                </div>
              ) : (timelineQuery.data?.items ?? []).length === 0 ? (
                <div className="text-sm text-muted-foreground">
                  生成第一份回顾后，你的知识节点、决策与成长轨迹会在这里连成时间线。
                </div>
              ) : (
                <div className="reflections-timeline-list">
                  {(timelineQuery.data?.items ?? []).map((item) => (
                    <div
                      key={item.id}
                      className="reflections-timeline-item"
                      onClick={() => {
                        setActiveReportId(item.id);
                        setPeriodType(item.period_type);
                        setViewMode("report");
                      }}
                    >
                      <div className="reflections-recent-meta">
                        <span>
                          {item.date_label} · {PERIOD_LABELS[item.period_type]}回顾
                        </span>
                        {item.confirmed_memories_count > 0 && (
                          <span>已沉淀 {item.confirmed_memories_count} 条记忆</span>
                        )}
                      </div>
                      <div className="reflections-recent-headline">{item.headline}</div>
                      <div className="reflections-takeaway-detail">{item.summary}</div>
                      {item.knowledge_nodes.length > 0 && (
                        <div className="reflections-chip-row">
                          {item.knowledge_nodes.map((node) => (
                            <span key={node} className="reflections-chip">
                              <Network className="h-3 w-3" />
                              {node}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        ) : reportDetailQuery.isLoading || generateMutation.isPending ? (
          <section className="reflections-report-card">
            <div className="reflections-report-body">
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <LoaderCircle className="h-4 w-4 animate-spin" />
                正在聚合真实活动并生成回顾…
              </div>
            </div>
          </section>
        ) : !activeReport ? (
          <section className="reflections-report-card">
            <div className="reflections-report-body items-start">
              <div className="reflections-eyebrow">Reflection Engine · 跨时间回顾</div>
              <h2 className="reflections-headline">
                还没有生成{PERIOD_LABELS[periodType]}回顾
              </h2>
              <p className="reflections-summary">
                AI 会基于你在 LearnGraph 中的真实对话、学习图谱节点与任务进展进行分层归纳——统计由程序聚合，点评支持按风格切换，每条候选记忆都附带原始证据并由你确认后才写入长期记忆。
              </p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => handleGenerateCurrentPeriod(false)}>
                  <Sparkles className="mr-1.5 h-4 w-4" />
                  生成{PERIOD_LABELS[periodType]}回顾
                </Button>
                <Button variant="outline" onClick={() => setSettingsOpen(true)}>
                  <Settings2 className="mr-1.5 h-4 w-4" />
                  调整点评风格
                </Button>
              </div>
            </div>
          </section>
        ) : (
          <article
            className={`reflections-report-card ${isEditorialDiary ? "is-editorial journal-canvas" : ""}`}
            data-journal-theme={isEditorialDiary ? journalTheme : undefined}
            data-journal-layout={isEditorialDiary ? journalLayout : undefined}
          >
            {isEditorialDiary ? (
              /* Editorial Journal Masthead */
              <header className="journal-masthead">
                <div className="journal-masthead-left">
                  <span className="journal-masthead-date">{journalDateLabel}</span>
                  {journalIssueLabel && (
                    <span className="journal-masthead-issue">{journalIssueLabel}</span>
                  )}
                </div>
                <div className="diary-header-actions">
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    title="补充线下记录"
                    aria-label="补充线下记录"
                    onClick={() => setNotesOpen(true)}
                  >
                    <NotebookPen className="h-4 w-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    title="分享日记片段到微信/飞书"
                    aria-label="分享日记片段"
                    onClick={() => setShareOpen(true)}
                  >
                    <Share2 className="h-4 w-4" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    title="重新生成日记"
                    aria-label="重新生成日记"
                    disabled={generateMutation.isPending}
                    onClick={() =>
                      generateMutation.mutate({
                        period_type: activeReport.period_type,
                        period_key: activeReport.period_key,
                        style: prefStyle,
                        force: true,
                      })
                    }
                  >
                    <RefreshCw className="h-4 w-4" />
                  </Button>
                </div>
              </header>
            ) : (
              /* Legacy Report Topbar */
              <header className="reflections-report-topbar">
                <div className="reflections-report-title-group">
                  <BookOpenText className="h-4 w-4" />
                  <span>{REPORT_TITLE_LABELS[activeReport.period_type]}</span>
                  <span className="reflections-report-date">
                    {formatChinesePeriodDate(activeReport.period_type, activeReport.period_key)}
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {STYLE_LABELS[activeReport.style]}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    title="分享到微信或飞书"
                    onClick={() => setShareOpen(true)}
                  >
                    <Share2 className="mr-1 h-3.5 w-3.5" />
                    {translateUi("分享", "Share")}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    title="补充当天线下记录"
                    onClick={() => setNotesOpen(true)}
                  >
                    <NotebookPen className="mr-1 h-3.5 w-3.5" />
                    补充记录
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    title={translateUi("重新生成", "Regenerate")}
                    disabled={generateMutation.isPending}
                    onClick={() =>
                      generateMutation.mutate({
                        period_type: activeReport.period_type,
                        period_key: activeReport.period_key,
                        style: prefStyle,
                        force: true,
                      })
                    }
                  >
                    <RefreshCw className="mr-1 h-3.5 w-3.5" />
                    {translateUi("重新生成", "Regenerate")}
                  </Button>
                </div>
              </header>
            )}

            {isEditorialDiary ? (
              <div className="diary-editorial-body">
                <div className="journal-title-group">
                  <h1 className="diary-editorial-headline">{journalTitle}</h1>
                  {journalSubtitle && <p className="journal-subtitle">{journalSubtitle}</p>}
                </div>
                <DiaryBlockStream
                  blocks={journalBlocks}
                  strategyProposals={activeReport.strategy_proposals || []}
                  strategyBusyId={strategyBusyId}
                  onApplyStrategy={(changesetId) =>
                    applyStrategyMutation.mutate({ reportId: activeReport.id, changesetId })
                  }
                  onRollbackStrategy={(changesetId) =>
                    rollbackStrategyMutation.mutate({ reportId: activeReport.id, changesetId })
                  }
                  onOpenSession={(sessionId) => navigate(`/w/${workspaceId}/chat/${sessionId}`)}
                />
                {journalReadingNote && (
                  <div className="diary-signature">{journalReadingNote}</div>
                )}

                {/* Quiet Utility Footer + On-Demand Collapsible Drawer */}
                <div className="diary-aux-footer">
                  <div className="journal-utility-bar">
                    <span className="journal-utility-meta">
                      {activeReport.stats.session_count > 0
                        ? `${activeReport.stats.session_count} 场对话 · ${activeReport.stats.message_count} 条消息`
                        : "当日活动记录"}
                    </span>
                    <div className="journal-utility-actions">
                      {pendingAuxCount > 0 && (
                        <button
                          type="button"
                          className="diary-aux-badge-btn"
                          onClick={() => {
                            setAuxTab("memory");
                            setAuxExpanded(true);
                          }}
                        >
                          {pendingAuxCount} 项待确认
                        </button>
                      )}
                      <button
                        type="button"
                        className="diary-aux-toggle-inline"
                        aria-expanded={auxExpanded}
                        onClick={() => {
                          setAuxExpanded((prev) => {
                            const next = !prev;
                            if (next) {
                              setAuxTab(pendingAuxCount > 0 ? "memory" : "evidence");
                            }
                            return next;
                          });
                        }}
                      >
                        <span>{auxExpanded ? "收起原始记录" : "查看原始记录"}</span>
                        {auxExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ArrowUpRight className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {auxExpanded && (
                    <div className="diary-aux-drawer">
                      {/* Compact Segmented Switcher to Avoid a 4000px Scroll Wall */}
                      <div className="diary-aux-tabs" role="tablist" aria-label="辅助信息分类">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={auxTab === "memory"}
                          className={`diary-aux-tab ${auxTab === "memory" ? "is-active" : ""}`}
                          onClick={() => setAuxTab("memory")}
                        >
                          <span>记忆与策略</span>
                          {pendingAuxCount > 0 && (
                            <span className="diary-aux-tab-count">{pendingAuxCount}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={auxTab === "evidence"}
                          className={`diary-aux-tab ${auxTab === "evidence" ? "is-active" : ""}`}
                          onClick={() => setAuxTab("evidence")}
                        >
                          统计与证据
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={auxTab === "chat"}
                          className={`diary-aux-tab ${auxTab === "chat" ? "is-active" : ""}`}
                          onClick={() => setAuxTab("chat")}
                        >
                          继续聊聊
                        </button>
                      </div>

                      {auxTab === "evidence" && (
                        <div className="diary-aux-panel">
                          {(activeReport.perspectives_used?.length ?? 0) > 0 && (
                            <div className="diary-aux-perspectives">
                              <span className="text-xs text-muted-foreground">本篇叙述视角：</span>
                              {activeReport.perspectives_used!.map((p) => (
                                <span key={p} className="diary-perspective-tag">
                                  {PERSPECTIVE_LABELS[p]}
                                </span>
                              ))}
                            </div>
                          )}
                      {/* Stats */}
                      {activeReport.status === "ready" && (
                        <div className="reflections-stats-grid">
                          <div className="reflections-stat-tile">
                            <span className="reflections-stat-label">讨论主题</span>
                            <span className="reflections-stat-value">
                              {activeReport.stats.discussed_topics}
                            </span>
                          </div>
                          <div className="reflections-stat-tile">
                            <span className="reflections-stat-label">设计决策</span>
                            <span className="reflections-stat-value">
                              {activeReport.stats.design_decisions}
                            </span>
                          </div>
                          <div className="reflections-stat-tile">
                            <span className="reflections-stat-label">待验证事项</span>
                            <span className="reflections-stat-value">
                              {activeReport.stats.pending_validations}
                            </span>
                          </div>
                        </div>
                      )}

                      {/* Focus Areas */}
                      {activeReport.focus_areas.length > 0 && (
                        <section className="reflections-section">
                          <h3 className="reflections-section-title">本周期关注分布</h3>
                          <div className="reflections-focus-list">
                            {activeReport.focus_areas.map((area) => (
                              <div key={area.label} className="reflections-focus-row">
                                <span className="reflections-focus-label" title={area.label}>
                                  {area.label}
                                </span>
                                <div className="reflections-focus-track">
                                  <div
                                    className={`reflections-focus-fill tone-${area.color_token}`}
                                    style={{ width: `${Math.max(4, area.percentage)}%` }}
                                  />
                                </div>
                                <span className="reflections-focus-pct">{area.percentage}%</span>
                              </div>
                            ))}
                          </div>
                        </section>
                      )}

                      {/* Knowledge Footprint & Evidence */}
                      {activeReport.knowledge_footprint.length > 0 && (
                        <section className="reflections-section">
                          <h3 className="reflections-section-title">
                            <Network className="h-4 w-4" />
                            知识足迹
                          </h3>
                          <div className="reflections-chip-row">
                            {activeReport.knowledge_footprint.map((node) => (
                              <button
                                key={node.node_id}
                                type="button"
                                className="reflections-chip"
                                onClick={() =>
                                  node.graph_id
                                    ? navigate(`/w/${workspaceId}/graphs/${node.graph_id}`)
                                    : navigate(`/w/${workspaceId}/graphs`)
                                }
                              >
                                <Network className="h-3 w-3" />
                                {node.title}
                              </button>
                            ))}
                          </div>
                        </section>
                      )}

                      {activeReport.evidence_refs.length > 0 && (
                        <section className="reflections-section">
                          <h3 className="reflections-section-title">评价依据（原始会话引用）</h3>
                          <div className="reflections-chip-row">
                            {activeReport.evidence_refs
                              .filter((ref) => ref.session_id)
                              .slice(0, 8)
                              .map((ref, idx) => (
                                <button
                                  key={`${ref.session_id}-${idx}`}
                                  type="button"
                                  className="reflections-chip"
                                  title={ref.excerpt}
                                  onClick={() =>
                                    navigate(`/w/${workspaceId}/chat/${ref.session_id}`)
                                  }
                                >
                                  <MessageSquarePlus className="h-3 w-3" />
                                  {ref.session_title || "查看原始会话"}
                                </button>
                              ))}
                          </div>
                        </section>
                      )}
                        </div>
                      )}

                      {auxTab === "memory" && (
                        <div className="diary-aux-panel">
                      {/* Autonomous Intentions Queue */}
                      {(activeReport.autonomous_intentions?.length ?? 0) > 0 && (
                        <section className="reflections-section">
                          <h3 className="reflections-section-title">
                            <Target className="h-4 w-4" />
                            自主探索队列（真实状态）
                          </h3>
                          <div className="reflections-takeaway-list">
                            {activeReport.autonomous_intentions!.map((intent) => (
                              <div key={intent.id} className="reflections-mini-panel">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="reflections-takeaway-title">{intent.title}</span>
                                  <span className={`diary-status-pill is-${intent.decision}`}>
                                    {intent.status_label}
                                  </span>
                                </div>
                                {intent.motivation_note && (
                                  <div className="reflections-takeaway-detail">
                                    {intent.motivation_note}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </section>
                      )}

                      {/* Behavioral Strategy Proposals (RSI) */}
                      {(activeReport.strategy_proposals?.length ?? 0) > 0 && (
                        <section className="reflections-section">
                          <h3 className="reflections-section-title">
                            <Sparkles className="h-4 w-4" />
                            行为策略演化提案（RSI 可回滚）
                          </h3>
                          <div className="reflections-takeaway-list">
                            {activeReport.strategy_proposals!.map((prop) => {
                              const csId = prop.changeset_id || "";
                              const busy = Boolean(csId && strategyBusyId === csId);
                              return (
                                <div key={prop.policy_key} className="reflections-mini-panel">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="reflections-takeaway-title">{prop.title}</span>
                                    <span className={`diary-status-pill is-${prop.status}`}>
                                      {prop.status === "applied"
                                        ? translateUi("已启用", "Enabled")
                                        : prop.status === "rolled_back"
                                          ? "已回滚"
                                          : translateUi("待确认", "Awaiting confirmation")}
                                    </span>
                                  </div>
                                  <div className="reflections-takeaway-detail">{prop.summary}</div>
                                  {csId && (
                                    <div className="mt-2 flex items-center gap-2">
                                      {prop.status !== "applied" ? (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          disabled={busy}
                                          onClick={() =>
                                            applyStrategyMutation.mutate({
                                              reportId: activeReport.id,
                                              changesetId: csId,
                                            })
                                          }
                                        >
                                          {busy ? (
                                            <LoaderCircle className="mr-1 h-3.5 w-3.5 animate-spin" />
                                          ) : (
                                            <Check className="mr-1 h-3.5 w-3.5" />
                                          )}
                                          启用策略
                                        </Button>
                                      ) : (
                                        <Button
                                          size="sm"
                                          variant="ghost"
                                          disabled={busy}
                                          onClick={() =>
                                            rollbackStrategyMutation.mutate({
                                              reportId: activeReport.id,
                                              changesetId: csId,
                                            })
                                          }
                                        >
                                          <RotateCcw className="mr-1 h-3.5 w-3.5" />
                                          回滚
                                        </Button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      )}

                      {/* Candidate Memories */}
                      {activeReport.candidates.length > 0 && (
                        <section className="reflections-section">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="reflections-section-title">
                              <Brain className="h-4 w-4" />
                              发现了 {activeReport.candidates.length} 条候选记忆
                            </h3>
                            {pendingCandidates.length > 0 && (
                              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                                <Checkbox
                                  aria-label="全选候选记忆"
                                  checked={
                                    pendingCandidates.every((c) => selectedCandidateIds.includes(c.id))
                                      ? true
                                      : pendingCandidates.some((c) => selectedCandidateIds.includes(c.id))
                                        ? "indeterminate"
                                        : false
                                  }
                                  onCheckedChange={(val) =>
                                    setSelectedCandidateIds(
                                      val === true ? pendingCandidates.map((c) => c.id) : [],
                                    )
                                  }
                                />
                                {translateUi("全选", "Select all")}
                              </label>
                            )}
                          </div>
                          <div className="reflections-candidate-list">
                            {activeReport.candidates.map((cand) => {
                              const checked = selectedCandidateIds.includes(cand.id);
                              return (
                                <div key={cand.id} className="reflections-candidate-row">
                                  <div className="reflections-candidate-main">
                                    {cand.status === "pending" ? (
                                      <Checkbox
                                        checked={checked}
                                        onCheckedChange={(val) => {
                                          setSelectedCandidateIds((prev) =>
                                            val
                                              ? [...prev, cand.id]
                                              : prev.filter((id) => id !== cand.id),
                                          );
                                        }}
                                      />
                                    ) : cand.status === "confirmed" ? (
                                      <Check className="mt-0.5 h-4 w-4 text-emerald-600" />
                                    ) : (
                                      <X className="mt-0.5 h-4 w-4 text-muted-foreground" />
                                    )}
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="reflections-candidate-title">
                                          {cand.title}
                                        </span>
                                        {cand.memory_category && (
                                          <span className="diary-taxonomy-pill">
                                            {MEMORY_CATEGORY_LABELS[cand.memory_category] ||
                                              cand.memory_category}
                                          </span>
                                        )}
                                      </div>
                                      <div className="reflections-candidate-meta">{cand.content}</div>
                                      {cand.evidence_refs[0]?.session_title && (
                                        <div className="reflections-candidate-meta">
                                          证据来源：会话「{cand.evidence_refs[0].session_title}」
                                        </div>
                                      )}
                                      {cand.conflict_summary && (
                                        <div className="reflections-candidate-meta text-amber-600">
                                          {cand.conflict_summary}
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                  {cand.status === "pending" && (
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      title="忽略此候选记忆"
                                      aria-label="忽略此候选记忆"
                                      onClick={() =>
                                        dismissCandidateMutation.mutate({
                                          reportId: activeReport.id,
                                          candidateId: cand.id,
                                        })
                                      }
                                    >
                                      <X className="h-3.5 w-3.5" />
                                    </Button>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {pendingCandidates.length > 0 && (
                            <Button
                              variant="outline"
                              className="reflections-confirm-btn"
                              disabled={
                                selectedCandidateIds.length === 0 ||
                                confirmCandidatesMutation.isPending
                              }
                              onClick={() =>
                                confirmCandidatesMutation.mutate({
                                  reportId: activeReport.id,
                                  ids: selectedCandidateIds,
                                })
                              }
                            >
                              {confirmCandidatesMutation.isPending ? (
                                <LoaderCircle className="mr-1.5 h-4 w-4 animate-spin" />
                              ) : (
                                <Check className="mr-1.5 h-4 w-4" />
                              )}
                              {translateUi("确认", "Confirm")} {selectedCandidateIds.length} 条记忆并写入长期记忆
                            </Button>
                          )}
                        </section>
                      )}

                          {activeReport.candidates.length === 0 &&
                            (activeReport.strategy_proposals?.length ?? 0) === 0 &&
                            (activeReport.autonomous_intentions?.length ?? 0) === 0 && (
                              <div className="text-xs text-muted-foreground">
                                本篇日记暂无新的候选记忆、策略提案或待执行自主计划。
                              </div>
                            )}
                        </div>
                      )}

                      {auxTab === "chat" && (
                        <div className="diary-aux-panel">
                      {/* Continue Chatting */}
                      <section className="reflections-section">
                        <h3 className="reflections-section-title">继续与 AI 聊聊这篇日记</h3>
                        <div className="reflections-chip-row">
                          {activeReport.suggested_followups.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              className="reflections-chip"
                              disabled={followupMutation.isPending}
                              onClick={() =>
                                followupMutation.mutate({ reportId: activeReport.id, prompt })
                              }
                            >
                              {prompt}
                            </button>
                          ))}
                        </div>
                        <form
                          className={cn("reflections-followup-bar chat-composer-anchor", followupDictation.active && "is-dictating")}
                          onSubmit={(e) => {
                            e.preventDefault();
                            if (!followupInput.trim()) return;
                            followupMutation.mutate({
                              reportId: activeReport.id,
                              prompt: followupInput.trim(),
                            });
                          }}
                        >
                          {followupDictation.active ? (
                            <DictationBar
                              finalizing={followupDictation.finalizing}
                              level={followupDictation.level}
                              onCancel={followupDictation.cancelDictation}
                              onSend={followupDictation.sendDictation}
                              onStop={followupDictation.stopDictation}
                            />
                          ) : (
                            <>
                              <Input
                                className="min-w-0 flex-1"
                                value={followupInput}
                                onChange={(e) => setFollowupInput(e.target.value)}
                                placeholder="顺着今天的日记聊下去…"
                              />
                              <CompactModelPicker
                                workspaceId={workspaceId}
                                providerId={followupModel.providerId}
                                modelId={followupModel.modelId}
                                onChange={setFollowupModel}
                                disabled={followupMutation.isPending}
                                ariaLabel="选择追问对话模型"
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="chat-composer__microphone"
                                disabled={followupMutation.isPending}
                                onClick={followupDictation.toggleDictation}
                                aria-label={followupDictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("开始语音输入", "Start dictation")}
                                aria-pressed={followupDictation.isListening}
                                title={followupDictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("语音输入", "Voice input")}
                              >
                                <Mic className="h-4 w-4" />
                              </Button>
                              <Button
                                type="submit"
                                size="icon"
                                disabled={!followupInput.trim() || followupMutation.isPending}
                                aria-label="发送追问"
                              >
                                <Send className="h-4 w-4" />
                              </Button>
                            </>
                          )}
                        </form>
                      </section>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="reflections-report-body">
              {/* Hero Commentary */}
              <div>
                <div className="reflections-eyebrow">
                  AI {PERIOD_LABELS[activeReport.period_type]}点评
                </div>
                <h2 className="reflections-headline">{activeReport.headline}</h2>
                <p className="reflections-summary">{activeReport.summary}</p>
              </div>

              {/* Programmatic Stats */}
              {activeReport.status === "ready" && (
                <div className="reflections-stats-grid">
                  <div className="reflections-stat-tile">
                    <span className="reflections-stat-label">讨论主题</span>
                    <span className="reflections-stat-value">
                      {activeReport.stats.discussed_topics}
                    </span>
                  </div>
                  <div className="reflections-stat-tile">
                    <span className="reflections-stat-label">设计决策</span>
                    <span className="reflections-stat-value">
                      {activeReport.stats.design_decisions}
                    </span>
                  </div>
                  <div className="reflections-stat-tile">
                    <span className="reflections-stat-label">待验证事项</span>
                    <span className="reflections-stat-value">
                      {activeReport.stats.pending_validations}
                    </span>
                  </div>
                </div>
              )}

              {/* Focus Distribution Bars */}
              {activeReport.focus_areas.length > 0 && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    {activeReport.period_type === "daily" ? "今天的关注点" : "本周期关注分布"}
                  </h3>
                  <div className="reflections-focus-list">
                    {activeReport.focus_areas.map((area) => (
                      <div key={area.label} className="reflections-focus-row">
                        <span className="reflections-focus-label" title={area.label}>
                          {area.label}
                        </span>
                        <div className="reflections-focus-track">
                          <div
                            className={`reflections-focus-fill tone-${area.color_token}`}
                            style={{ width: `${Math.max(4, area.percentage)}%` }}
                          />
                        </div>
                        <span className="reflections-focus-pct">{area.percentage}%</span>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Takeaways */}
              {activeReport.takeaways.length > 0 && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    {activeReport.period_type === "daily" ? "今天真正的收获" : "核心收获与推进"}
                  </h3>
                  <div className="reflections-takeaway-list">
                    {activeReport.takeaways.map((item, idx) => (
                      <div key={`${item.title}-${idx}`} className="reflections-takeaway-item">
                        <CheckCircle2 className="reflections-takeaway-icon h-4 w-4" />
                        <div className="min-w-0 flex-1">
                          <div className="reflections-takeaway-title">{item.title}</div>
                          <div className="reflections-takeaway-detail">{item.detail}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* AI Roast Callout */}
              {activeReport.roast_text && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">AI 吐槽时间</h3>
                  <div className="reflections-roast-box">{activeReport.roast_text}</div>
                </section>
              )}

              {/* Reflection & Actionable Next Step */}
              {activeReport.reflection_text && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">值得反思的地方</h3>
                  <p className="reflections-summary">{activeReport.reflection_text}</p>
                </section>
              )}

              {/* Monthly AI Letter */}
              {activeReport.letter_text && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    <Mail className="h-4 w-4" />
                    AI 写给我的信
                  </h3>
                  <div className="reflections-letter-box">{activeReport.letter_text}</div>
                </section>
              )}

              {/* Weekly Recurring Loops */}
              {activeReport.weekly_loops.length > 0 && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    <Repeat className="h-4 w-4" />
                    本周循环（反复讨论尚未闭环）
                  </h3>
                  <div className="reflections-takeaway-list">
                    {activeReport.weekly_loops.map((loop, idx) => (
                      <div key={`${loop.topic}-${idx}`} className="reflections-mini-panel">
                        <div className="flex items-center justify-between gap-2">
                          <span className="reflections-takeaway-title">{loop.topic}</span>
                          <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                            出现 {loop.occurrences} 次
                          </span>
                        </div>
                        <div className="reflections-takeaway-detail">{loop.summary}</div>
                        {loop.suggested_breakthrough && (
                          <div className="text-xs text-foreground">
                            破局建议：{loop.suggested_breakthrough}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Monthly Goal Drift Detection */}
              {activeReport.goal_drift.length > 0 && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    <Compass className="h-4 w-4" />
                    目标偏移检测
                  </h3>
                  <div className="reflections-takeaway-list">
                    {activeReport.goal_drift.map((g, idx) => (
                      <div key={`${g.goal_title}-${idx}`} className="reflections-mini-panel">
                        <div className="flex items-center justify-between gap-2">
                          <span className="reflections-takeaway-title">{g.goal_title}</span>
                          <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                            {g.alignment === "aligned"
                              ? "主线对齐"
                              : g.alignment === "drifting"
                                ? "轻微偏移"
                                : "暂时停滞"}
                          </span>
                        </div>
                        <div className="reflections-takeaway-detail">{g.note}</div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Quote & Memorable Moment */}
              {(activeReport.daily_quote || activeReport.memorable_moment) && (
                <section className="reflections-section">
                  <div className="reflections-extras-grid">
                    {activeReport.daily_quote && (
                      <div className="reflections-mini-panel">
                        <div className="reflections-section-title">
                          <Quote className="h-3.5 w-3.5" />
                          今日金句
                        </div>
                        <div className="text-sm leading-relaxed text-foreground">
                          「{activeReport.daily_quote.text}」
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {activeReport.daily_quote.context}
                        </div>
                      </div>
                    )}
                    {activeReport.memorable_moment && (
                      <div className="reflections-mini-panel">
                        <div className="reflections-section-title">
                          <Sparkles className="h-3.5 w-3.5" />
                          今日名场面
                        </div>
                        <div className="text-sm font-medium text-foreground">
                          {activeReport.memorable_moment.title}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {activeReport.memorable_moment.description}
                        </div>
                      </div>
                    )}
                  </div>
                </section>
              )}

              {/* Knowledge Footprint */}
              {activeReport.knowledge_footprint.length > 0 && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    <Network className="h-4 w-4" />
                    知识足迹
                  </h3>
                  <div className="reflections-chip-row">
                    {activeReport.knowledge_footprint.map((node) => (
                      <button
                        key={node.node_id}
                        type="button"
                        className="reflections-chip"
                        onClick={() =>
                          node.graph_id
                            ? navigate(`/w/${workspaceId}/graphs/${node.graph_id}`)
                            : navigate(`/w/${workspaceId}/graphs`)
                        }
                      >
                        <Network className="h-3 w-3" />
                        {node.title}
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* On This Day */}
              {activeReport.on_this_day.length > 0 && (
                <section className="reflections-section">
                  <h3 className="reflections-section-title">
                    <CalendarDays className="h-4 w-4" />
                    历史上的今天
                  </h3>
                  <div className="reflections-takeaway-list">
                    {activeReport.on_this_day.map((past) => (
                      <button
                        key={past.period_key}
                        type="button"
                        className="reflections-recent-item"
                        onClick={() => past.report_id && setActiveReportId(past.report_id)}
                      >
                        <div className="reflections-recent-meta">{past.period_key}</div>
                        <div className="reflections-recent-headline">{past.headline}</div>
                        <div className="reflections-takeaway-detail">{past.summary}</div>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Merged collapsible drawer for candidate memories + evidence refs */}
              {(activeReport.candidates.length > 0 || activeReport.evidence_refs.length > 0) && (
                <details
                  className="reflections-section rounded-xl border border-border/70 bg-muted/20 px-4 py-3"
                  open={pendingCandidates.length > 0}
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-sm font-medium">
                    <span className="inline-flex items-center gap-2">
                      <Brain className="h-4 w-4" />
                      引用与记忆
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {activeReport.candidates.length > 0 ? `候选记忆 ${activeReport.candidates.length} 条` : null}
                      {activeReport.candidates.length > 0 && activeReport.evidence_refs.length > 0 ? " · " : null}
                      {activeReport.evidence_refs.length > 0 ? `原始会话引用 ${activeReport.evidence_refs.length} 条` : null}
                    </span>
                  </summary>
                  <div className="mt-3 space-y-4">
                    {activeReport.candidates.length > 0 && (
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h3 className="reflections-section-title">
                            <Brain className="h-4 w-4" />
                            发现了 {activeReport.candidates.length} 条候选记忆
                          </h3>
                          {pendingCandidates.length > 0 && (
                            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                              <Checkbox
                                aria-label="全选候选记忆"
                                checked={
                                  pendingCandidates.every((c) => selectedCandidateIds.includes(c.id))
                                    ? true
                                    : pendingCandidates.some((c) => selectedCandidateIds.includes(c.id))
                                      ? "indeterminate"
                                      : false
                                }
                                onCheckedChange={(val) =>
                                  setSelectedCandidateIds(
                                    val === true ? pendingCandidates.map((c) => c.id) : [],
                                  )
                                }
                              />
                              {translateUi("全选", "Select all")}
                            </label>
                          )}
                        </div>
                        <div className="reflections-candidate-list">
                          {activeReport.candidates.map((cand) => {
                            const checked = selectedCandidateIds.includes(cand.id);
                            return (
                              <div key={cand.id} className="reflections-candidate-row">
                                <div className="reflections-candidate-main">
                                  {cand.status === "pending" ? (
                                    <Checkbox
                                      checked={checked}
                                      onCheckedChange={(val) => {
                                        setSelectedCandidateIds((prev) =>
                                          val
                                            ? [...prev, cand.id]
                                            : prev.filter((id) => id !== cand.id),
                                        );
                                      }}
                                    />
                                  ) : cand.status === "confirmed" ? (
                                    <Check className="mt-0.5 h-4 w-4 text-emerald-600" />
                                  ) : (
                                    <X className="mt-0.5 h-4 w-4 text-muted-foreground" />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="reflections-candidate-title">{cand.title}</div>
                                    <div className="reflections-candidate-meta">{cand.content}</div>
                                    {cand.evidence_refs[0]?.session_title && (
                                      <div className="reflections-candidate-meta">
                                        证据来源：会话「{cand.evidence_refs[0].session_title}」
                                      </div>
                                    )}
                                    {cand.conflict_summary && (
                                      <div className="reflections-candidate-meta text-amber-600">
                                        {cand.conflict_summary}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                {cand.status === "pending" && (
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    title="忽略此候选记忆"
                                    aria-label="忽略此候选记忆"
                                    onClick={() =>
                                      dismissCandidateMutation.mutate({
                                        reportId: activeReport.id,
                                        candidateId: cand.id,
                                      })
                                    }
                                  >
                                    <X className="h-3.5 w-3.5" />
                                  </Button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                        {pendingCandidates.length > 0 && (
                          <Button
                            variant="outline"
                            className="reflections-confirm-btn"
                            disabled={
                              selectedCandidateIds.length === 0 || confirmCandidatesMutation.isPending
                            }
                            onClick={() =>
                              confirmCandidatesMutation.mutate({
                                reportId: activeReport.id,
                                ids: selectedCandidateIds,
                              })
                            }
                          >
                            {confirmCandidatesMutation.isPending ? (
                              <LoaderCircle className="mr-1.5 h-4 w-4 animate-spin" />
                            ) : (
                              <Check className="mr-1.5 h-4 w-4" />
                            )}
                            {translateUi("确认", "Confirm")} {selectedCandidateIds.length} 条记忆并写入长期记忆
                          </Button>
                        )}
                      </div>
                    )}

                    {activeReport.evidence_refs.length > 0 && (
                      <div>
                        <h3 className="reflections-section-title">评价依据（原始会话引用）</h3>
                        <div className="reflections-chip-row">
                          {activeReport.evidence_refs
                            .filter((ref) => ref.session_id)
                            .slice(0, 8)
                            .map((ref, idx) => (
                              <button
                                key={`${ref.session_id}-${idx}`}
                                type="button"
                                className="reflections-chip"
                                title={ref.excerpt}
                                onClick={() => navigate(`/w/${workspaceId}/chat/${ref.session_id}`)}
                              >
                                <MessageSquarePlus className="h-3 w-3" />
                                {ref.session_title || "查看原始会话"}
                              </button>
                            ))}
                        </div>
                      </div>
                    )}
                  </div>
                </details>
              )}

              {/* Continue Conversation with AI */}
              <section className="reflections-section">
                <h3 className="reflections-section-title">继续与 AI 聊聊这份回顾</h3>
                <div className="reflections-chip-row">
                  {activeReport.suggested_followups.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="reflections-chip"
                      disabled={followupMutation.isPending}
                      onClick={() =>
                        followupMutation.mutate({ reportId: activeReport.id, prompt })
                      }
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
                <form
                  className={cn("reflections-followup-bar chat-composer-anchor", followupDictation.active && "is-dictating")}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!followupInput.trim()) return;
                    followupMutation.mutate({
                      reportId: activeReport.id,
                      prompt: followupInput.trim(),
                    });
                  }}
                >
                  {followupDictation.active ? (
                    <DictationBar
                      finalizing={followupDictation.finalizing}
                      level={followupDictation.level}
                      onCancel={followupDictation.cancelDictation}
                      onSend={followupDictation.sendDictation}
                      onStop={followupDictation.stopDictation}
                    />
                  ) : (
                    <>
                      <Input
                        className="min-w-0 flex-1"
                        value={followupInput}
                        onChange={(e) => setFollowupInput(e.target.value)}
                        placeholder="追问 AI：例如「你为什么会对我做出这个评价？」"
                      />
                      <CompactModelPicker
                        workspaceId={workspaceId}
                        providerId={followupModel.providerId}
                        modelId={followupModel.modelId}
                        onChange={setFollowupModel}
                        disabled={followupMutation.isPending}
                        ariaLabel="选择追问对话模型"
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="chat-composer__microphone"
                        disabled={followupMutation.isPending}
                        onClick={followupDictation.toggleDictation}
                        aria-label={followupDictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("开始语音输入", "Start dictation")}
                        aria-pressed={followupDictation.isListening}
                        title={followupDictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("语音输入", "Voice input")}
                      >
                        <Mic className="h-4 w-4" />
                      </Button>
                      <Button
                        type="submit"
                        size="icon"
                        disabled={!followupInput.trim() || followupMutation.isPending}
                        aria-label="发送追问"
                      >
                        <Send className="h-4 w-4" />
                      </Button>
                    </>
                  )}
                </form>
              </section>
              </div>
            )}
          </article>
        )}
      </main>

      {/* Share Diary Snippet Dialog (WeChat / Feishu) */}
      <Dialog open={shareOpen} onOpenChange={setShareOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>分享日记片段</DialogTitle>
            <DialogDescription>
              发送一段自然、适合聊天频道阅读的片段，而不是整份长报表。
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 py-1">
            <div className="reflections-segmented" role="tablist" aria-label="分享渠道">
              {(
                [
                  { id: "wechat", label: translateUi("微信", "WeChat") },
                  { id: "feishu", label: translateUi("飞书", "Feishu") },
                ] as const
              ).map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  role="tab"
                  aria-selected={shareChannel === ch.id}
                  className={`reflections-seg-btn ${shareChannel === ch.id ? "is-active" : ""}`}
                  onClick={() => setShareChannel(ch.id)}
                >
                  {ch.label}
                </button>
              ))}
            </div>
            <Textarea
              rows={5}
              value={shareDraft}
              onChange={(e) => setShareDraft(e.target.value)}
              placeholder="输入想分享的自然片段…"
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                void navigator.clipboard?.writeText(shareDraft);
                toast.success("已复制分享片段");
              }}
            >
              <Copy className="mr-1.5 h-3.5 w-3.5" />
              复制片段
            </Button>
            <Button
              disabled={shareMutation.isPending || !activeReport || !shareDraft.trim()}
              onClick={() =>
                activeReport &&
                shareMutation.mutate({
                  reportId: activeReport.id,
                  channel: shareChannel,
                  custom_text: shareDraft,
                })
              }
            >
              {shareMutation.isPending ? (
                <LoaderCircle className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="mr-1.5 h-3.5 w-3.5" />
              )}
              发送到{shareChannel === "wechat" ? translateUi("微信", "WeChat") : translateUi("飞书", "Feishu")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Manual Supplement Notes Dialog */}
      <Dialog open={notesOpen} onOpenChange={setNotesOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>补充线下记录</DialogTitle>
            <DialogDescription>
              记录当天没有在 LearnGraph 中发生的思考、阅读或行动，保存后可重新生成更完整的回顾。
            </DialogDescription>
          </DialogHeader>
          <Textarea
            rows={5}
            value={notesDraft}
            onChange={(e) => setNotesDraft(e.target.value)}
            placeholder="例如：下午线下完成了系统设计草图，明确了下一阶段的验证优先级…"
          />
          <DialogFooter>
            <Button
              variant="outline"
              disabled={saveNotesMutation.isPending || !activeReport}
              onClick={() =>
                activeReport &&
                saveNotesMutation.mutate({
                  reportId: activeReport.id,
                  manual_notes: notesDraft,
                  regenerate: false,
                })
              }
            >
              仅保存
            </Button>
            <Button
              disabled={saveNotesMutation.isPending || !activeReport}
              onClick={() =>
                activeReport &&
                saveNotesMutation.mutate({
                  reportId: activeReport.id,
                  manual_notes: notesDraft,
                  regenerate: true,
                })
              }
            >
              保存并重新生成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reflection Preferences & Style Modal */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>AI 回顾设置</DialogTitle>
            <DialogDescription>
              自定义点评风格、自动生成时间、记忆反哺开关与需要排除的会话。
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-5 py-2">
            {/* Style Picker + Live Preview */}
            <div className="flex flex-col gap-2">
              <Label className="text-sm font-semibold">AI 回顾风格</Label>
              <RadioGroup
                className="flex flex-col gap-2"
                value={prefStyle}
                onValueChange={(value) => setPrefStyle(value as typeof prefStyle)}
              >
                {(prefsQuery.data?.style_presets ?? []).map((preset) => (
                  <label
                    key={preset.id}
                    className={`reflections-style-option cursor-pointer ${prefStyle === preset.id ? "is-selected" : ""}`}
                  >
                    <RadioGroupItem value={preset.id} className="mt-1" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm font-medium">
                        <span>{preset.label}</span>
                        {preset.badge && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                            {preset.badge}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground">{preset.description}</div>
                    </div>
                  </label>
                ))}
              </RadioGroup>
              {activePreset && (
                <div className="reflections-style-preview">
                  <div className="mb-1 text-xs text-muted-foreground">实时风格预览</div>
                  <div>{activePreset.preview}</div>
                </div>
              )}
            </div>

            {/* Auto Generation */}
            <div className="flex items-center justify-between gap-4 border-t pt-4">
              <div>
                <Label className="text-sm font-medium">自动生成回顾</Label>
                <div className="text-xs text-muted-foreground">
                  按设定时间自动生成每日/每周/每月回顾（默认关闭，主动开启）
                </div>
              </div>
              <Switch checked={prefAuto} onCheckedChange={setPrefAuto} />
            </div>

            {prefAuto && (
              <div className="flex items-center justify-between gap-4">
                <Label htmlFor="reflection-gen-time" className="text-sm">
                  每日生成时间
                </Label>
                <Input
                  id="reflection-gen-time"
                  type="time"
                  value={prefTime}
                  onChange={(e) => setPrefTime(e.target.value)}
                  className="w-32"
                />
              </div>
            )}

            {/* Memory Feedback Toggle */}
            <div className="flex items-center justify-between gap-4 border-t pt-4">
              <div>
                <Label className="text-sm font-medium">记忆反哺（候选记忆提取）</Label>
                <div className="text-xs text-muted-foreground">
                  开启后从回顾中提炼带证据的候选记忆，仅在由你确认后才写入长期记忆
                </div>
              </div>
              <Switch checked={prefMemoryFeedback} onCheckedChange={setPrefMemoryFeedback} />
            </div>

            {/* Excluded Sessions */}
            <div className="flex flex-col gap-2 border-t pt-4">
              <div className="flex items-center justify-between gap-2">
                <Label className="text-sm font-medium">排除指定会话</Label>
                {(sessionsQuery.data ?? []).length > 0 && (() => {
                  const visibleExcluded = (sessionsQuery.data ?? []).slice(0, 15);
                  const allExcluded = visibleExcluded.every((s) => prefExcludedIds.includes(s.id));
                  const someExcluded = !allExcluded && visibleExcluded.some((s) => prefExcludedIds.includes(s.id));
                  return (
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                      <Checkbox
                        aria-label="全选可排除会话"
                        checked={allExcluded ? true : someExcluded ? "indeterminate" : false}
                        onCheckedChange={(val) => {
                          const visibleIds = visibleExcluded.map((s) => s.id);
                          setPrefExcludedIds((prev) =>
                            val === true
                              ? [...new Set([...prev, ...visibleIds])]
                              : prev.filter((id) => !visibleIds.includes(id)),
                          );
                        }}
                      />
                      {translateUi("全选", "Select all")}
                    </label>
                  );
                })()}
              </div>
              <div className="text-xs text-muted-foreground">
                勾选的会话不会参与回顾统计、AI 点评或候选记忆提取。
              </div>
              <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-md border p-2">
                {(sessionsQuery.data ?? []).slice(0, 15).map((s) => {
                  const excluded = prefExcludedIds.includes(s.id);
                  return (
                    <label key={s.id} className="flex items-center gap-2 text-xs">
                      <Checkbox
                        checked={excluded}
                        onCheckedChange={(val) =>
                          setPrefExcludedIds((prev) =>
                            val ? [...prev, s.id] : prev.filter((id) => id !== s.id),
                          )
                        }
                      />
                      <span className="truncate">{s.title}</span>
                    </label>
                  );
                })}
                {sessionsQuery.data && sessionsQuery.data.length === 0 && (
                  <div className="text-xs text-muted-foreground">暂无可排除的会话</div>
                )}
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setSettingsOpen(false)}>
              {translateUi("取消", "Cancel")}
            </Button>
            <Button disabled={savePrefsMutation.isPending} onClick={() => savePrefsMutation.mutate()}>
              保存设置
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
