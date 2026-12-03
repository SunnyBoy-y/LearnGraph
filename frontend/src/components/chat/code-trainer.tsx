import { useEffect, useRef, useState } from "react";
import { Code2, Play, RotateCcw, Sparkles, Square, Check, X, Terminal, Lightbulb, ShieldAlert, BookOpen, ArrowDownToLine, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { localLanguages, normalizeLanguage, sameOutput, trainerPrompt, type TrainerAskMode } from "@/lib/code-trainer";
import type { RunResult, TrainerProps } from "@/lib/code-trainer";
import { runCode } from "@/lib/code-trainer-runner";
import { useStreamUIState } from "@/lib/stream-ui-local-state";
import { CodeTrainerEditor } from "./code-trainer-editor";
import "./code-trainer.css";

const labels: Record<string, string> = { completed: "运行完成", accepted: "公开样例通过", wrong_answer: "输出不符", compile_error: "语法 / 转换错误", runtime_error: "运行错误", time_limit: "运行超时", memory_limit: "内存超限", output_limit: "输出超限", cancelled: "已停止", load_error: "加载失败" };
const statusTone: Record<string, "ok" | "warn" | "err" | "idle"> = {
  completed: "ok", accepted: "ok", wrong_answer: "warn", time_limit: "warn",
  compile_error: "err", runtime_error: "err", memory_limit: "err", output_limit: "err", load_error: "err", cancelled: "idle",
};
const languageNames: Record<string, string> = { python: "Python", javascript: "JavaScript", typescript: "TypeScript", java: "Java", go: "Go", cpp: "C++", rust: "Rust" };
const examples: Record<string, string> = {
  python: "import sys\nnums = list(map(int, sys.stdin.read().split()))\nprint(sum(nums))\n",
  javascript: "const nums = stdin.trim().split(/\\s+/).filter(Boolean).map(Number);\nconsole.log(nums.reduce((sum, n) => sum + n, 0));\n",
  typescript: "const nums: number[] = stdin.trim().split(/\\s+/).filter(Boolean).map(Number);\nconsole.log(nums.reduce((sum: number, n: number) => sum + n, 0));\n",
};
type TestResult = RunResult & { name: string; input: string; expected: string };

export function CodeTrainer({ props, interactive, onAsk }: { props: TrainerProps; interactive: boolean; onAsk?: (prompt: string) => void | Promise<void> }) {
  const initialLanguage = normalizeLanguage(props.language);
  const [language, setLanguage] = useStreamUIState("language", initialLanguage);
  const [drafts, setDrafts] = useStreamUIState<Record<string, string>>("drafts", { [initialLanguage]: props.starter_code });
  const [stdin, setStdin] = useStreamUIState("stdin", props.stdin);
  const [result, setResult] = useStreamUIState<RunResult | null>("result", null);
  const [tests, setTests] = useStreamUIState<TestResult[]>("tests", []);
  const [split, setSplit] = useStreamUIState("editor.split", false);
  const [caseTab, setCaseTab] = useState<"custom" | number>("custom");
  const [mobileTab, setMobileTab] = useState<"problem" | "code">("code");
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; controller.current?.abort(); }; }, []);
  useEffect(() => { if (!interactive) controller.current?.abort(); }, [interactive]);
  const code = drafts[language] ?? "";
  const local = localLanguages.has(language);
  const timeoutSec = Number((props.time_limit_ms / 1000).toFixed(1));
  const languages = [...new Set(["python", "javascript", "typescript", "java", "go", "cpp", "rust", initialLanguage])];
  const changeCode = (value: string) => { setDrafts(current => ({ ...current, [language]: value })); setResult(null); setTests([]); };
  async function execute(mode: "run" | "test") {
    if (controller.current || !interactive) return;
    const abort = new AbortController(); controller.current = abort;
    setBusy(true); setResult(null); setTests([]);
    if (mode === "run") setCaseTab("custom");
    try {
      if (mode === "run") {
        const value = await runCode({ language, code, stdin, timeLimitMs: props.time_limit_ms }, abort.signal);
        if (mounted.current) setResult(value);
      } else {
        const results: TestResult[] = [];
        for (const test of props.tests) {
          if (abort.signal.aborted) break;
          const value = await runCode({ language, code, stdin: test.stdin, timeLimitMs: props.time_limit_ms }, abort.signal);
          results.push({ ...value, status: value.status === "completed" ? sameOutput(value.stdout, test.expected_stdout) ? "accepted" : "wrong_answer" : value.status, name: test.name, input: test.stdin, expected: test.expected_stdout });
          if (!mounted.current) return;
          setTests([...results]);
          if (["cancelled", "load_error"].includes(value.status)) break;
        }
        if (mounted.current && abort.signal.aborted) setResult({ status: "cancelled", stdout: "", stderr: "样例测试已停止" });
      }
    } catch (error) {
      if (mounted.current) setResult({ status: "load_error", stdout: "", stderr: error instanceof Error ? error.message : "运行失败" });
    } finally { controller.current = null; if (mounted.current) setBusy(false); }
  }
  async function ask(mode: TrainerAskMode = "tutor") {
    if (!onAsk || asking) return;
    setAsking(true); setAskError("");
    try { await onAsk(trainerPrompt(props, language, code, stdin, tests.length ? tests : result, mode)); }
    catch (error) { if (mounted.current) setAskError(error instanceof Error ? error.message : "发送失败，请重试"); }
    finally { if (mounted.current) setAsking(false); }
  }
  const activeSample = typeof caseTab === "number" ? props.tests[caseTab] : undefined;
  const activeSampleResult = typeof caseTab === "number" ? tests[caseTab] : undefined;
  const passedCount = tests.filter(test => test.status === "accepted").length;
  const problemBlock = (
    <div className="code-trainer__problem-card">
      <div className="code-trainer__problem-head">
        <span className="code-trainer__section-title">题目说明</span>
        <span className="code-trainer__pill">{local ? `超时限制 ${timeoutSec}s` : "AI 推演"}</span>
      </div>
      <p className="code-trainer__problem">{props.description || "请根据当前对话中的题目编写代码。"}</p>
      {props.tests.length > 0 && (
        <div className="code-trainer__sample-list">
          <span className="code-trainer__section-title">公开样例</span>
          {props.tests.map((test, index) => (
            <div key={index} className="code-trainer__sample-card">
              <div className="code-trainer__sample-card-head">
                <strong>{test.name}</strong>
                <button type="button" className="code-trainer__fill-btn" disabled={busy} onClick={() => { setStdin(test.stdin); setResult(null); setTests([]); setCaseTab("custom"); setMobileTab("code"); }}>
                  <ArrowDownToLine className="size-3" />填入输入
                </button>
              </div>
              <div className="code-trainer__sample-kv">
                <div><span>输入</span><pre>{test.stdin || "（空）"}</pre></div>
                <div><span>输出</span><pre>{test.expected_stdout || "（空）"}</pre></div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
  return <section className="message-component code-trainer" data-mobile-tab={mobileTab} aria-label="编程判题训练器">
    <header className="code-trainer__heading">
      <div className="code-trainer__title-row">
        <span className="code-trainer__icon-badge"><Code2 className="size-4" /></span>
        <div className="code-trainer__title-copy">
          <div className="code-trainer__title-line">
            <strong>{props.title}</strong>
            <span className="code-trainer__tag code-trainer__tag--accent">{languageNames[language] ?? language}</span>
            <span className="code-trainer__tag">{local ? "本地练习" : "AI 推演"}</span>
            {local && <span className="code-trainer__tag">超时限制 {timeoutSec}s</span>}
          </div>
          <span className="code-trainer__subtitle">编程练习工作区 · 阅读题目、编写代码并即时验证输入输出</span>
        </div>
      </div>
      <div className="code-trainer__mobile-tabs" role="tablist" aria-label="视图切换">
        <button type="button" role="tab" aria-selected={mobileTab === "problem"} className={mobileTab === "problem" ? "is-active" : undefined} onClick={() => setMobileTab("problem")}>题目</button>
        <button type="button" role="tab" aria-selected={mobileTab === "code"} className={mobileTab === "code" ? "is-active" : undefined} onClick={() => setMobileTab("code")}>代码</button>
      </div>
    </header>
    <div className="code-trainer__workspace">
    {!split && <div className="code-trainer__problem-panel">{problemBlock}</div>}
    <div className="code-trainer__editor-panel">
    <div className="code-trainer__toolbar">
      <Select value={language} disabled={busy || asking} onValueChange={value => { setLanguage(value); setResult(null); setTests([]); }}>
        <SelectTrigger size="sm" aria-label="编程语言"><SelectValue /></SelectTrigger>
        <SelectContent>{languages.map(value => <SelectItem value={value} key={value}>{languageNames[value] ?? value}{localLanguages.has(value) ? " · 本地" : " · AI"}</SelectItem>)}</SelectContent>
      </Select>
      <span className="code-trainer__env-badge"><i className={local ? "is-local" : "is-ai"} />{local ? `本地执行 · 超时限制 ${timeoutSec}s` : "模型推演，不执行代码"}</span>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => { changeCode(language === initialLanguage ? props.starter_code : ""); setStdin(props.stdin); }}><RotateCcw className="size-3" />重置</Button>
    </div>
    <CodeTrainerEditor value={code} language={language} readOnly={busy} onChange={changeCode} split={split} onSplitChange={setSplit} problem={<>
      <span className="code-ide__problem-label">题目</span><h3>{props.title}</h3>
      <p>{props.description || "请根据当前对话中的题目编写代码。"}</p>
      {!!props.tests.length && <><h4>公开样例</h4>{props.tests.map((test,index)=><section key={index}><strong>{test.name}</strong><pre>输入：{test.stdin || "（空）"}{"\n"}期望输出：{test.expected_stdout || "（空）"}</pre></section>)}</>}
    </>} />
    {!code && local && <Button className="code-trainer__example" size="xs" variant="ghost" onClick={() => changeCode(examples[language])}>填入输入求和示例</Button>}
    <div className="code-trainer__workbench">
      <div className="code-trainer__workbench-bar">
        <div className="code-trainer__workbench-tabs" role="tablist" aria-label="测试用例">
          <button type="button" role="tab" aria-selected={caseTab === "custom"} className={caseTab === "custom" ? "is-active" : undefined} onClick={() => setCaseTab("custom")}>自定义输入</button>
          {props.tests.map((test, index) => {
            const itemResult = tests[index];
            return (
              <button key={index} type="button" role="tab" aria-selected={caseTab === index} className={caseTab === index ? "is-active" : undefined} onClick={() => setCaseTab(index)}>
                {itemResult && (itemResult.status === "accepted" ? <Check className="size-3 text-emerald-600" /> : <X className="size-3 text-rose-600" />)}
                <span>{test.name || `样例 ${index + 1}`}</span>
              </button>
            );
          })}
        </div>
        {(stdin || result || tests.length > 0) && (
          <button type="button" className="code-trainer__clear-btn" disabled={busy} onClick={() => { setStdin(""); setResult(null); setTests([]); }}>
            <Trash2 className="size-3" />清空
          </button>
        )}
      </div>
      <div className="code-trainer__io-grid">
        <div className="code-trainer__io-pane">
          {caseTab === "custom" || !activeSample ? (
            <label className="code-trainer__label">
              <span>标准输入</span>
              <Textarea aria-label="标准输入" rows={3} value={stdin} maxLength={4000} disabled={busy} onChange={event => { setStdin(event.target.value); setResult(null); setTests([]); }} placeholder="输入传给程序的数据，例如：3 5" />
            </label>
          ) : (
            <div className="code-trainer__sample-detail">
              <div className="code-trainer__sample-detail-head">
                <span>{activeSample.name} · 样例数据</span>
                <button type="button" className="code-trainer__fill-btn" disabled={busy} onClick={() => { setStdin(activeSample.stdin); setResult(null); setTests([]); setCaseTab("custom"); }}>
                  <ArrowDownToLine className="size-3" />载入到自定义输入
                </button>
              </div>
              <div className="code-trainer__sample-kv">
                <div><span>输入</span><pre>{activeSample.stdin || "（空）"}</pre></div>
                <div><span>期望输出</span><pre>{activeSample.expected_stdout || "（空）"}</pre></div>
              </div>
            </div>
          )}
        </div>
        <div className="code-trainer__io-pane code-trainer__output-pane" aria-live="polite">
          <div className="code-trainer__output-head">
            <span>运行输出</span>
            {tests.length > 0 && <span className="code-trainer__summary-pill">已通过 {passedCount} / {props.tests.length} 个公开样例</span>}
          </div>
          {busy ? (
            <div className="code-trainer__output-empty" role="status">正在加载 / 执行…</div>
          ) : caseTab === "custom" && result ? (
            <div className="code-trainer__result-box">
              <div className={`code-trainer__status-line is-${statusTone[result.status] ?? "idle"}`}>
                <strong>{labels[result.status]}{result.durationMs != null && ` · ${Math.round(result.durationMs)} ms`}</strong>
              </div>
              {result.stdout && <pre aria-label="标准输出">{result.stdout}</pre>}
              {result.stderr && <pre className="code-trainer__error" aria-label="错误输出">{result.stderr}</pre>}
              {result.status === "completed" && !result.stdout && <p className="code-trainer__muted-note">程序没有标准输出</p>}
            </div>
          ) : typeof caseTab === "number" && activeSampleResult ? (
            <div className="code-trainer__result-box">
              <div className={`code-trainer__status-line is-${statusTone[activeSampleResult.status] ?? "idle"}`}>
                <strong>{activeSampleResult.name} · {labels[activeSampleResult.status]}{activeSampleResult.durationMs != null && ` · ${Math.round(activeSampleResult.durationMs)} ms`}</strong>
              </div>
              <pre>实际：{activeSampleResult.stdout || "（空）"}</pre>
              {activeSampleResult.stderr && <pre className="code-trainer__error">{activeSampleResult.stderr}</pre>}
            </div>
          ) : tests.length > 0 ? (
            <div className="code-trainer__result-list">
              {tests.map((test, index) => (
                <button key={index} type="button" className="code-trainer__result-row" onClick={() => setCaseTab(index)}>
                  {test.status === "accepted" ? <Check className="size-3.5 text-emerald-600" /> : <X className="size-3.5 text-rose-600" />}
                  <span>{test.name} · {labels[test.status]}</span>
                </button>
              ))}
            </div>
          ) : (
            <div className="code-trainer__output-empty">
              <Terminal className="size-4" />
              <span>点击「运行」或「测试公开样例」后在此查看结果</span>
            </div>
          )}
        </div>
      </div>
    </div>
    <div className="code-trainer__actions">
      <div className="code-trainer__actions-primary">
        {local && <>
          <Button size="sm" disabled={busy || !code.trim() || !interactive} onClick={() => void execute("run")}><Play className="size-3.5" />运行</Button>
          <Button size="sm" variant="outline" disabled={busy || !code.trim() || !props.tests.length || !interactive} onClick={() => void execute("test")}>测试公开样例</Button>
        </>}
        {busy && <Button size="sm" variant="outline" onClick={() => controller.current?.abort()}><Square className="size-3.5" />停止</Button>}
      </div>
      <div className="code-trainer__actions-ai">
        <Button size="sm" variant={local ? "ghost" : "default"} disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("tutor")}><Sparkles className="size-3.5" />{asking ? "正在发送…" : local ? "请 AI 辅导" : "交给 AI 分析"}</Button>
        <Button size="xs" variant="ghost" disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("hint")} title="只给思路，不直接泄露完整答案"><Lightbulb className="size-3" />AI 提示</Button>
        <Button size="xs" variant="ghost" disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("check")} title="检查代码中的边界或逻辑问题"><ShieldAlert className="size-3" />AI 检查</Button>
        <Button size="xs" variant="ghost" disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("explain")} title="讲解核心语法与知识点"><BookOpen className="size-3" />AI 讲解</Button>
      </div>
    </div>
    {askError && <p role="alert" className="code-trainer__error">{askError}</p>}
    <footer className="code-trainer__footnote">
      <span>{local ? "浏览器本地沙箱 · UTF-8 · Python 支持标准库 / JS 支持 stdin, readline(), console.log()" : "AI 代码分析 · 仅推演输出，不进行真实执行"}</span>
      <span>本地练习 · 结果仅供当前练习使用</span>
    </footer>
    </div>
    </div>
  </section>;
}
