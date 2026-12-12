import { useId, useMemo, useState } from "react";
import { BookOpenText, Eye, EyeOff, Headphones, ListMusic, LoaderCircle, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { tx, useI18n } from "@/lib/i18n";
import type { AudioTranscription } from "@/types/files";
import { AudioTranscriptTimeline } from "./audio-transcript-timeline";
import { AudioSegmentDictation } from "./audio-segment-dictation";
import { readAudioTimeline } from "@/lib/audio-timeline";

interface AudioTranscriptPanelProps {
  record?: AudioTranscription;
  loading: boolean;
  error: Error | null;
  retrying: boolean;
  onReload: () => void;
  transcribing: boolean;
  onTranscribe: () => void;
  providerState: "loading" | "available" | "realtime-only" | "missing";
}

export function AudioTranscriptPanel({ record, loading, error, retrying, onReload, transcribing, onTranscribe, providerState }: AudioTranscriptPanelProps) {
  useI18n();
  const [mode, setMode] = useState("read");
  const [draft, setDraft] = useState("");
  const [segmentDrafts, setSegmentDrafts] = useState<Record<string, string>>({});
  const segments = useMemo(() => record ? readAudioTimeline(record) : [], [record]);
  const [revealedFor, setRevealedFor] = useState<AudioTranscription>();
  const draftId = useId();
  const referenceId = useId();
  const busy = transcribing || record?.status === "running" || record?.status === "queued";
  const hasTranscript = record?.status === "completed" && Boolean(record.transcript.trim());
  // A new ASR result must not silently reveal an answer during blind practice.
  const revealed = Boolean(record && revealedFor && record.id === revealedFor.id && record.updated_at === revealedFor.updated_at && record.transcript === revealedFor.transcript && record.provider_trace === revealedFor.provider_trace);
  const providerNotice = providerState === "realtime-only"
    ? tx("当前 ASR 模型仅支持实时听写。请在 Provider 管理中选择支持文件转写的非 realtime 模型。", "The current ASR model only supports realtime dictation. Select a non-realtime model for file transcription in Provider management.")
    : providerState === "missing"
      ? tx("尚未配置可用的文件转写 ASR Provider。", "No file-transcription ASR Provider is configured.")
      : "";

  return (
    <section className="audio-transcript" aria-label={tx("音频文稿", "Audio transcript")}>
      <div className="audio-transcript__header">
        <div>
          <p>{tx("ASR 文稿", "ASR transcript")}</p>
          <span>{tx("远程 Provider 结果会持久保存", "Remote Provider results are saved")}</span>
        </div>
        <Button
          disabled={busy || providerState !== "available"}
          onClick={onTranscribe}
          size="sm"
          title={providerState === "realtime-only"
            ? tx("当前模型仅支持实时听写；文件转写需选择非 realtime 模型", "File transcription requires a non-realtime ASR model")
            : providerState === "missing" ? tx("请先配置文件转写 ASR Provider", "Configure a file-transcription ASR Provider first") : undefined}
        >
          {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
          {record?.status === "queued"
            ? tx("等待转写", "Transcription queued")
            : busy ? tx("正在转写", "Transcribing")
              : record?.status === "completed" ? tx("重新转写", "Transcribe again")
                : record?.status === "failed" ? tx("重试转写", "Retry transcription")
                  : tx("开始转写", "Transcribe")}
        </Button>
      </div>

      {error ? (
        <div className="audio-transcript__error" role="alert">
          <p>{tx("无法读取转写记录：", "Unable to load transcription records: ")}{error.message}</p>
          <Button disabled={retrying} onClick={onReload} size="xs" variant="outline">{tx("重新读取", "Reload")}</Button>
        </div>
      ) : null}

      {hasTranscript && record ? (
        <Tabs value={mode} onValueChange={(value) => {
          setMode(value);
          if (value === "blind") setRevealedFor(undefined);
        }}>
          <div className="audio-transcript__study-tools">
            <TabsList aria-label={tx("听力练习模式", "Listening practice mode")} className="h-auto min-h-8 flex-wrap justify-start">
              <TabsTrigger className="min-h-6" value="read"><BookOpenText />{tx("文稿", "Transcript")}</TabsTrigger>
              <TabsTrigger className="min-h-6" value="blind"><Headphones />{tx("盲听", "Blind listening")}</TabsTrigger>
              {segments.length || mode === "segments" ? <TabsTrigger className="min-h-6" value="segments" data-audio-dictation-trigger><ListMusic />{tx("逐段听写", "Segment dictation")}</TabsTrigger> : null}
            </TabsList>
          </div>
          <TabsContent value="read">
            <div className="audio-transcript__text">{record.transcript}</div>
            <AudioTranscriptTimeline key={`${record.id}:${record.updated_at}`} record={record} />
          </TabsContent>
          <TabsContent value="blind">
            <div className="audio-transcript__draft-label">
              <label htmlFor={draftId}>{tx("我的听写", "My dictation")}</label>
              <small>{tx("临时草稿", "Temporary draft")}</small>
            </div>
            <Textarea
              autoCapitalize="none"
              autoComplete="off"
              className="audio-transcript__draft"
              dir="auto"
              id={draftId}
              onChange={(event) => setDraft(event.currentTarget.value)}
              placeholder={tx("听到的词句…", "Words and sentences I heard...")}
              rows={5}
              spellCheck={false}
              value={draft}
            />
            <Button
              aria-controls={referenceId}
              aria-expanded={revealed}
              className="mt-3"
              onClick={() => setRevealedFor(revealed ? undefined : record)}
              size="sm"
              variant="outline"
            >
              {revealed ? <EyeOff /> : <Eye />}
              {revealed ? tx("继续盲听", "Keep listening") : tx("核对文稿", "Check transcript")}
            </Button>
            <div className="audio-transcript__reference" id={referenceId}>
              {revealed ? (
                <div aria-label={tx("ASR 参考文稿", "ASR reference transcript")} className="audio-transcript__text" role="region">{record.transcript}<AudioTranscriptTimeline key={`${record.id}:${record.updated_at}`} record={record} /></div>
              ) : (
                <p className="audio-transcript__hidden" role="status"><EyeOff className="size-4" />{tx("文稿已隐藏", "Transcript hidden")}</p>
              )}
            </div>
          </TabsContent>
          {segments.length || mode === "segments" ? <TabsContent value="segments">
            <AudioSegmentDictation record={record} segments={segments} drafts={segmentDrafts} onDraftChange={(key, value) => setSegmentDrafts(current => ({ ...current, [key]: value }))} />
          </TabsContent> : null}
        </Tabs>
      ) : loading ? (
        <p className="audio-transcript__empty">{tx("正在读取转写记录…", "Loading transcription records...")}</p>
      ) : record?.status === "failed" ? (
        <p className="audio-transcript__error" role="alert">{record.error_code ? `${record.error_code} · ` : ""}{record.error_message ?? tx("音频转写失败", "Audio transcription failed")}</p>
      ) : busy ? (
        <p className="audio-transcript__empty">{record?.status === "queued"
          ? tx("转写任务正在排队，完成后会自动刷新。", "Transcription is queued. The result will refresh when ready.")
          : tx("服务端正在转写，结果完成后会自动刷新。", "The server is transcribing. The result will refresh when ready.")}</p>
      ) : !error ? (
        <p className="audio-transcript__empty">{tx("尚无转写文稿。", "No transcript yet.")}</p>
      ) : null}
      {providerNotice && !loading ? <p className="audio-transcript__provider-note">{providerNotice}</p> : null}
    </section>
  );
}
