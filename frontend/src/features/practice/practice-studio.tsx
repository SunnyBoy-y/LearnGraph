import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Camera,
  Check,
  ChevronsUpDown,
  FilePlus2,
  Highlighter,
  LoaderCircle,
  PanelRight,
  Paperclip,
  ScanLine,
  Sparkles,
  X,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { getMastery } from "@/api";
import { acceptPaper } from "@/api/practice";
import { downloadFile, getFile, uploadFile } from "@/api/files";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/features/auth/auth-context-value";
import { questionTypeLabel } from "@/features/learning/exercise-labels";
import { DocumentChatPanel } from "@/features/resources/document-chat-panel";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { FileRecord } from "@/types/files";
import type { Exercise } from "@/types/learning";
import type { Message } from "@/types/sessions";
import type { BoardNotes, PaperProposal, PracticeContext, PracticeSessionItem } from "@/types/practice";
import { PracticeQuestion } from "./practice-question";
import { points, usePracticeStorage, type Answer } from "./practice-state";

function SourceBlob({ blob, name, page }: { blob: Blob; name: string; page?: number | null }) {
  const [url, setUrl] = useState("");
  const [contrast, setContrast] = useState(false);
  useEffect(() => {
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);
  if (!url) return null;
  const image =
    /^image\/(png|jpeg|webp|gif|avif|bmp)$/i.test(blob.type) ||
    /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(name);
  return (
    <figure className="pr-source">
      <figcaption className="pr-row">
        <span>{name}</span>
        {image && (
          <button aria-pressed={contrast} onClick={() => setContrast(!contrast)}>
            增强对比
          </button>
        )}
        <a download={name} href={url}>
          下载原件
        </a>
      </figcaption>
      {image ? (
        <img alt={name} src={url} style={{ filter: contrast ? "grayscale(1) contrast(1.55)" : undefined }} />
      ) : (
        blob.type === "application/pdf" && <iframe title={name} src={`${url}#page=${page || 1}`} />
      )}
    </figure>
  );
}

export function SourcePreview({ fileId, page }: { fileId: string; page?: number | null }) {
  const { workspaceId } = useAuth();
  const source = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "practice-source", fileId),
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const file = await getFile(fileId, { signal });
      const blob = await downloadFile(fileId, { signal });
      return {
        blob:
          blob.type === "application/octet-stream" && file.mime_type === "application/pdf"
            ? blob.slice(0, blob.size, file.mime_type)
            : blob,
        name: file.original_name,
      };
    },
  });
  if (source.isPending) return <LoaderCircle className="animate-spin" />;
  if (source.isError) return <p role="alert">{source.error.message}</p>;
  return <SourceBlob {...source.data} page={page} />;
}

type Mode = PracticeContext["mode"];
type StudioQuestion = Exercise | PracticeSessionItem;
type Props = { mode: Mode; question?: StudioQuestion; answer?: Answer; onClose: () => void };
type BoardResult = { practice_paper?: PaperProposal; practice_notes?: BoardNotes };
function boardRevisions(messages: Message[]) {
  let notes: BoardNotes | undefined;
  let proposal: { paper: PaperProposal; id: string; files: string[] } | undefined;
  const files = new Set<string>();
  for (const m of messages) {
    if (m.role === "user") {
      for (const part of m.parts)
        if (part.type === "attachment" && typeof part.data?.file_id === "string")
          files.add(part.data.file_id);
      continue;
    }
    if (m.role !== "assistant") continue;
    for (const part of m.parts) {
      if (part.type !== "tool_call" || part.status !== "completed") continue;
      const output = part.data?.output as BoardResult | undefined;
      if (output?.practice_notes) notes = output.practice_notes;
      if (output?.practice_paper && m.status === "completed")
        proposal = { id: part.id, paper: output.practice_paper, files: [...files] };
    }
  }
  return { notes, proposal, files: [...files] };
}

export function PracticeStudio(props: Props) {
  const [mode, setMode] = useState(props.mode);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogContent className="pr-studio" showCloseButton={false}>
        <DialogTitle className="sr-only">{mode === "tutor" ? "问学伴" : "出题与整理"}</DialogTitle>
        <Board key={mode} {...props} mode={mode} setMode={setMode} />
      </DialogContent>
    </Dialog>
  );
}

const suggestions = {
  tutor: ["先帮我标出关键条件，不要说答案", "这道题从哪里入手？", "出一道同类题"],
  generate: ["根据这个知识点出一组由浅入深的题", "围绕我的易错点组一份小测"],
  scan: ["把附件中的错题整理出来，保留原件，去掉手写并重绘配图", "按原题顺序整理整份试卷"],
};

function PreviewDraft({
  paper,
  id,
  files,
  node,
  scan,
  close,
  ask,
}: {
  paper: PaperProposal;
  id: string;
  files: string[];
  node: string;
  scan: boolean;
  close: () => void;
  ask: (text: string) => void;
}) {
  const { workspaceId: w } = useAuth();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [checked, setChecked] = useState<string[]>([]);
  const [sources, setSources] = useState(files);
  const unresolved = paper.questions
    .flatMap((q, i) => q.uncertainties.map((_, j) => `${i}:${j}`))
    .filter((k) => !checked.includes(k));
  const publish = useMutation({
    mutationFn: () =>
      acceptPaper({
        part_id: id,
        node_id: node,
        scan,
        file_ids: sources,
        confirmed: paper.questions.flatMap((q, i) => (q.uncertainties.length ? [i] : [])),
      }),
    onSuccess: (view) => {
      for (const key of ["practice-bank", "practice-overview", "practice-papers", "practice-wrong-book"])
        void client.invalidateQueries({ queryKey: workspaceQueryKey(w, key) });
      close();
      navigate(`/w/${w}/practice/session/${view.session.id}`);
    },
  });
  return (
    <section className="pr-proposal">
      <div className="pr-row">
        <h2>{paper.title}</h2>
        <small>
          {scan ? "重练版" : "试卷草稿"} · {paper.questions.length} 题
        </small>
      </div>
      {files.length > 1 && (
        <fieldset className="pr-sources">
          <legend>关联原件</legend>
          {files.map((key, i) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={sources.includes(key)}
                onChange={(e) =>
                  setSources(e.target.checked ? [...sources, key] : sources.filter((s) => s !== key))
                }
              />{" "}
              附件 {i + 1}
            </label>
          ))}
        </fieldset>
      )}
      {paper.questions.map((item, i) => (
        <article key={i}>
          <small>
            {questionTypeLabel(item.question_type)}题 · {item.points} 分
            {item.page && ` · 原卷第 ${item.page} 页`}
            {item.originally_wrong && " · 原卷错题"}
          </small>
          <PracticeQuestion question={{ ...item, presentation: item }} number={i + 1} print />
          {item.handwriting && (
            <details>
              <summary>原卷笔迹与批改</summary>
              {item.handwriting}
            </details>
          )}
          {item.uncertainties.map((text, j) => {
            const key = `${i}:${j}`;
            return (
              <label className="pr-warning" key={key}>
                <input
                  type="checkbox"
                  checked={checked.includes(key)}
                  onChange={(e) =>
                    setChecked(e.target.checked ? [...checked, key] : checked.filter((k) => k !== key))
                  }
                />{" "}
                核对：{text}
              </label>
            );
          })}
        </article>
      ))}
      {publish.isError && <p role="alert">{publish.error.message}</p>}
      <div className="pr-row">
        <Button size="sm" variant="ghost" onClick={() => ask("请重新核对并修订这份草稿：")}>
          请学伴修订
        </Button>
        <Button
          size="sm"
          disabled={!!unresolved.length || !node || publish.isPending || (scan && !sources.length)}
          onClick={() => publish.mutate()}
        >
          <Check />
          {unresolved.length
            ? `${unresolved.length} 处待核对`
            : !node
              ? "请选择知识点"
              : scan && !sources.length
                ? "请关联原件"
                : "确认入库并作答"}
        </Button>
      </div>
    </section>
  );
}

function Board({ mode, question, answer, onClose, setMode }: Props & { setMode: (m: Mode) => void }) {
  const tutor = mode === "tutor";
  const { workspaceId: w } = useAuth();
  const exerciseId = question && ("exercise_id" in question ? question.exercise_id : question.id);
  const [session, setSession] = usePracticeStorage(`chat:${exerciseId ?? mode}`, "");
  const [node, setNode] = useState(question?.node_id ?? "");
  const [messages, setMessages] = useState<Message[]>([]);
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [width, setWidth] = useState(416);
  const [annotations, setAnnotations] = useState(true);
  const [view, setView] = useState<"both" | "paper" | "chat">("both");
  const [guidance, setGuidance] = useState<PracticeContext["guidance"]>("hint");
  const [selection, setSelection] = useState("");
  const [popover, setPopover] = useState<{ text: string; left: number; top: number }>();
  const [seed, setSeed] = useState<{ id: string; text: string }>();
  const [uploading, setUploading] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const mastery = useQuery({ queryKey: workspaceQueryKey(w, "mastery"), queryFn: getMastery });
  const { notes, proposal, files: previous } = boardRevisions(messages);
  const originals = [...new Set([...previous, ...files.map((file) => file.id)])];
  const name = mastery.data?.find((n) => n.node_id === node)?.label ?? "题目讲解";
  const add = (file: FileRecord) =>
    setFiles((current) => (current.some((f) => f.id === file.id) ? current : [...current, file]));
  const upload = async (list: File[]) => {
    setUploading(true);
    try {
      for (const file of list) add(await uploadFile(file, { source: "library_upload" }));
    } catch (error) {
      toast.error(error instanceof Error ? error : "上传原件失败");
    } finally {
      setUploading(false);
    }
  };
  const focus = (quote: string) => {
    const i = notes?.highlights.findIndex((mark) => mark.quote === quote);
    if (i == null || i < 0) {
      toast.info("此批注已在后续对话中更新");
      return;
    }
    setView("both");
    setAnnotations(true);
    requestAnimationFrame(() => {
      const element = page.current?.querySelector(`[data-quote="${i}"]`);
      if (!element) return;
      element.scrollIntoView({ block: "center" });
      element.animate([{ outline: "2px solid currentColor" }, { outline: "2px solid transparent" }], 1000);
    });
  };
  const ask = (text: string) => {
    setSeed({ id: String(Date.now()), text });
    setView("both");
    setPopover(undefined);
  };
  const resize = (value: number) =>
    setWidth(Math.max(310, Math.min(value, (root.current?.clientWidth ?? 1024) - 365)));
  return (
    <div
      ref={root}
      className="pr-board"
      data-view={view}
      style={{ gridTemplateColumns: `minmax(0,1fr) 5px min(${width}px,55%)` }}
    >
      <div className="pr-left">
        <header className="pr-bar">
          <button title="返回练习" aria-label="返回练习" onClick={onClose}>
            <ArrowLeft size={18} />
          </button>
          <strong>{tutor ? name : "练习"}</strong>
          {tutor ? (
            <button
              title="显示批注"
              className="ml-auto"
              aria-pressed={annotations}
              onClick={() => setAnnotations(!annotations)}
            >
              <Highlighter size={15} />
              批注
            </button>
          ) : (
            <div className="pr-toggle ml-auto">
              <button aria-pressed={mode === "generate"} onClick={() => setMode("generate")}>
                <Sparkles size={15} />
                学伴出题
              </button>
              <button aria-pressed={mode === "scan"} onClick={() => setMode("scan")}>
                <ScanLine size={15} />
                扫描整理
              </button>
            </div>
          )}
          <button
            title="切换题面大小"
            aria-label="切换题面大小"
            onClick={() => setView(view === "paper" ? "both" : "paper")}
          >
            <PanelRight size={17} />
          </button>
        </header>
        <div
          className={`pr-canvas ${tutor ? "is-tutor" : ""}`}
          ref={page}
          onScroll={() => setPopover(undefined)}
          onPointerUp={() => {
            if (!tutor) return;
            const range = window.getSelection();
            const text = range?.toString().trim().slice(0, 2000);
            if (!range?.rangeCount || !text || !page.current?.contains(range.anchorNode)) {
              setPopover(undefined);
              return;
            }
            const rect = range.getRangeAt(0).getBoundingClientRect();
            setPopover({
              text,
              left: Math.min(window.innerWidth - 156, Math.max(8, rect.left)),
              top: Math.max(5, rect.top - 43),
            });
          }}
        >
          {tutor && question && (
            <div className="pr-lesson">
              <div className="pr-row">
                <h2>{name}</h2>
                <small>
                  {questionTypeLabel(question.question_type)}题 · {points(question)} 分
                </small>
              </div>
              <PracticeQuestion question={question} notes={annotations ? notes : undefined} answer={answer} />
              {question.presentation?.handwriting && (
                <details>
                  <summary>原卷作答与批改</summary>
                  <p>{question.presentation.handwriting}</p>
                </details>
              )}
            </div>
          )}
          {!tutor && (
            <div className="pr-node">
              <label>
                关联知识点{" "}
                <select className="pr-select" value={node} onChange={(e) => setNode(e.target.value)}>
                  <option value="">选择知识点</option>
                  {mastery.data?.map((n) => (
                    <option key={n.node_id} value={n.node_id}>
                      {n.label}
                    </option>
                  ))}
                </select>
              </label>
              {mastery.data?.length === 0 && <a href={`/w/${w}/graphs`}>创建学习图谱</a>}
            </div>
          )}
          {originals.map((id) => (
            <SourcePreview key={id} fileId={id} />
          ))}
          {!tutor && !proposal && !originals.length && (
            <section className="pr-empty">
              {mode === "scan" ? <ScanLine size={42} /> : <FilePlus2 size={42} />}
              <h2>{mode === "scan" ? "扫描原件" : node ? name : "新建练习"}</h2>
              <div className="flex flex-wrap justify-center gap-2">
                <Button disabled={uploading} onClick={() => input.current?.click()}>
                  {uploading ? <LoaderCircle className="animate-spin" /> : <Paperclip />}
                  {mode === "scan" ? "选择照片或 PDF" : "添加参考资料"}
                </Button>
                {mode === "scan" && (
                  <Button variant="outline" onClick={() => camera.current?.click()}>
                    <Camera />
                    拍照
                  </Button>
                )}
              </div>
            </section>
          )}
          <input
            ref={input}
            hidden
            multiple
            type="file"
            accept={mode === "scan" ? "image/*,application/pdf" : undefined}
            onChange={(e) => {
              void upload(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <input
            ref={camera}
            hidden
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => {
              void upload(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          {proposal && (
            <PreviewDraft
              key={proposal.id}
              {...proposal}
              node={node}
              scan={mode === "scan"}
              ask={ask}
              close={onClose}
            />
          )}
        </div>
      </div>
      <div
        className="pr-divider"
        role="separator"
        aria-label="调整学伴宽度"
        tabIndex={0}
        aria-orientation="vertical"
        onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId) && root.current)
            resize(root.current.getBoundingClientRect().right - event.clientX);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight")
            resize(width + (e.key === "ArrowLeft" ? 24 : -24));
        }}
      />
      <div className="pr-chat">
        <button
          className="pr-expand-chat"
          aria-label="切换对话大小"
          onClick={() => setView(view === "chat" ? "both" : "chat")}
        >
          <ChevronsUpDown size={16} />
        </button>
        <DocumentChatPanel
          compactHeader
          workspaceId={w}
          sessionId={session}
          questionSeed={seed}
          selection={null}
          onSessionChange={(id) => {
            setSession(id);
            if (!id) {
              setMessages([]);
              setFiles([]);
              setSeed(undefined);
              setSelection("");
            }
          }}
          onClearSelection={() => setSelection("")}
          onClose={onClose}
          onPracticeMessages={setMessages}
          onPracticeQuote={focus}
          additionalFiles={files}
          onAttachLibraryFile={add}
          onRemoveFile={(id) => setFiles(files.filter((f) => f.id !== id))}
          practiceNodeId={node}
          practiceImageId={question?.presentation?.illustration_file_id ?? undefined}
          practice={{
            mode,
            exercise_id: exerciseId,
            draft: Array.isArray(answer) ? answer.join("、") : answer,
            selection,
            guidance,
          }}
          suggestions={suggestions[mode]}
          practiceControls={
            tutor && (
              <div className="pr-guidance">
                {selection && (
                  <button onClick={() => setSelection("")}>
                    <span>{selection}</span>
                    <X size={14} />
                  </button>
                )}
                <select
                  aria-label="学伴讲解方式"
                  value={guidance}
                  onChange={(e) => setGuidance(e.target.value as PracticeContext["guidance"])}
                >
                  <option value="hint">只给提示</option>
                  <option value="solution">完整讲解</option>
                  <option value="variant">出同类题</option>
                </select>
              </div>
            )
          }
        />
      </div>
      {popover && (
        <div
          role="toolbar"
          className="pr-quote-popover"
          style={{ left: popover.left, top: popover.top }}
          onPointerDown={(e) => e.preventDefault()}
        >
          <button
            onClick={() => {
              setSelection(popover.text);
              setPopover(undefined);
              setView("both");
            }}
          >
            引用
          </button>
          <button
            onClick={() => {
              setSelection(popover.text);
              ask("能解释一下这部分吗？");
            }}
          >
            请学伴解释
          </button>
        </div>
      )}
    </div>
  );
}
