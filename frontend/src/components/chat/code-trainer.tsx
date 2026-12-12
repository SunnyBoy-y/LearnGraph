import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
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

const labels: Record<string, string> = { get completed() { return translateUi("运行完成", "Run complete") }, get accepted() { return translateUi("公开样例通过", "Public examples passed") }, get wrong_answer() { return translateUi("输出不符", "Output mismatch") }, get compile_error() { return translateUi("语法 / 转换错误", "Syntax / compilation error") }, get runtime_error() { return translateUi("运行错误", "Runtime error") }, get time_limit() { return translateUi("运行超时", "Time limit exceeded") }, get memory_limit() { return translateUi("内存超限", "Memory limit exceeded") }, get output_limit() { return translateUi("输出超限", "Output limit exceeded") }, cancelled: "已停止", get load_error() { return translateUi("加载失败", "Failed to load") } };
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
  useUiLocale();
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
        if (mounted.current && abort.signal.aborted) setResult({ status: "cancelled", stdout: "", stderr: translateUi("样例测试已停止", "Example tests stopped") });
      }
    } catch (error) {
      if (mounted.current) setResult({ status: "load_error", stdout: "", stderr: error instanceof Error ? error.message : translateUi("运行失败", "Run failed") });
    } finally { controller.current = null; if (mounted.current) setBusy(false); }
  }
  async function ask(mode: TrainerAskMode = "tutor") {
    if (!onAsk || asking) return;
    setAsking(true); setAskError("");
    try { await onAsk(trainerPrompt(props, language, code, stdin, tests.length ? tests : result, mode)); }
    catch (error) { if (mounted.current) setAskError(error instanceof Error ? error.message : translateUi("发送失败，请重试", "Send failed. Please retry")); }
    finally { if (mounted.current) setAsking(false); }
  }
  const activeSample = typeof caseTab === "number" ? props.tests[caseTab] : undefined;
  const activeSampleResult = typeof caseTab === "number" ? tests[caseTab] : undefined;
  const passedCount = tests.filter(test => test.status === "accepted").length;
  const problemBlock = (
    <div className="code-trainer__problem-card">
      <div className="code-trainer__problem-head">
        <span className="code-trainer__section-title">{translateUi("题目说明", "Problem statement")}</span>
        <span className="code-trainer__pill">{local ? `超时限制 ${timeoutSec}s` : translateUi("AI 推演", "AI simulation")}</span>
      </div>
      <p className="code-trainer__problem">{props.description || translateUi("请根据当前对话中的题目编写代码。", "Write code for the problem in this conversation.")}</p>
      {props.tests.length > 0 && (
        <div className="code-trainer__sample-list">
          <span className="code-trainer__section-title">{translateUi("公开样例", "Public examples")}</span>
          {props.tests.map((test, index) => (
            <div key={index} className="code-trainer__sample-card">
              <div className="code-trainer__sample-card-head">
                <strong>{test.name}</strong>
                <button type="button" className="code-trainer__fill-btn" disabled={busy} onClick={() => { setStdin(test.stdin); setResult(null); setTests([]); setCaseTab("custom"); setMobileTab("code"); }}>
                  <ArrowDownToLine className="size-3" />{translateUi("填入输入", "Use as input")}
                </button>
              </div>
              <div className="code-trainer__sample-kv">
                <div><span>{translateUi("输入", "Input")}</span><pre>{test.stdin || "（空）"}</pre></div>
                <div><span>{translateUi("输出", "Output")}</span><pre>{test.expected_stdout || "（空）"}</pre></div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
  return <section className="message-component code-trainer" data-mobile-tab={mobileTab} aria-label={translateUi("编程判题训练器", "Coding practice judge")}>
    <header className="code-trainer__heading">
      <div className="code-trainer__title-row">
        <span className="code-trainer__icon-badge"><Code2 className="size-4" /></span>
        <div className="code-trainer__title-copy">
          <div className="code-trainer__title-line">
            <strong>{props.title}</strong>
            <span className="code-trainer__tag code-trainer__tag--accent">{languageNames[language] ?? language}</span>
            <span className="code-trainer__tag">{local ? translateUi("本地练习", "Local practice") : translateUi("AI 推演", "AI simulation")}</span>
            {local && <span className="code-trainer__tag">{translateUi("超时限制", "Time limit")} {timeoutSec}s</span>}
          </div>
          <span className="code-trainer__subtitle">{translateUi("编程练习工作区 · 阅读题目、编写代码并即时验证输入输出", "Coding workspace · Read, code and check input/output")}</span>
        </div>
      </div>
      <div className="code-trainer__mobile-tabs" role="tablist" aria-label={translateUi("视图切换", "Switch view")}>
        <button type="button" role="tab" aria-selected={mobileTab === "problem"} className={mobileTab === "problem" ? "is-active" : undefined} onClick={() => setMobileTab("problem")}>{translateUi("题目", "Problem")}</button>
        <button type="button" role="tab" aria-selected={mobileTab === "code"} className={mobileTab === "code" ? "is-active" : undefined} onClick={() => setMobileTab("code")}>{translateUi("代码", "Code")}</button>
      </div>
    </header>
    <div className="code-trainer__workspace">
    {!split && <div className="code-trainer__problem-panel">{problemBlock}</div>}
    <div className="code-trainer__editor-panel">
    <div className="code-trainer__toolbar">
      <Select value={language} disabled={busy || asking} onValueChange={value => { setLanguage(value); setResult(null); setTests([]); }}>
        <SelectTrigger size="sm" aria-label={translateUi("编程语言", "Programming language")}><SelectValue /></SelectTrigger>
        <SelectContent>{languages.map(value => <SelectItem value={value} key={value}>{languageNames[value] ?? value}{localLanguages.has(value) ? " · 本地" : " · AI"}</SelectItem>)}</SelectContent>
      </Select>
      <span className="code-trainer__env-badge"><i className={local ? "is-local" : "is-ai"} />{local ? `本地执行 · 超时限制 ${timeoutSec}s` : translateUi("模型推演，不执行代码", "Model simulation; code is not executed")}</span>
      <Button size="xs" variant="ghost" disabled={busy} onClick={() => { changeCode(language === initialLanguage ? props.starter_code : ""); setStdin(props.stdin); }}><RotateCcw className="size-3" />{translateUi("重置", "Reset")}</Button>
    </div>
    <CodeTrainerEditor value={code} language={language} readOnly={busy} onChange={changeCode} split={split} onSplitChange={setSplit} problem={<>
      <span className="code-ide__problem-label">{translateUi("题目", "Problem")}</span><h3>{props.title}</h3>
      <p>{props.description || translateUi("请根据当前对话中的题目编写代码。", "Write code for the problem in this conversation.")}</p>
      {!!props.tests.length && <><h4>{translateUi("公开样例", "Public examples")}</h4>{props.tests.map((test,index)=><section key={index}><strong>{test.name}</strong><pre>{translateUi("输入：", "Input: ")}{test.stdin || "（空）"}{"\n"}{translateUi("期望输出：", "Expected output: ")}{test.expected_stdout || "（空）"}</pre></section>)}</>}
    </>} />
    {!code && local && <Button className="code-trainer__example" size="xs" variant="ghost" onClick={() => changeCode(examples[language])}>{translateUi("填入输入求和示例", "Use sum example as input")}</Button>}
    <div className="code-trainer__workbench">
      <div className="code-trainer__workbench-bar">
        <div className="code-trainer__workbench-tabs" role="tablist" aria-label={translateUi("测试用例", "Test cases")}>
          <button type="button" role="tab" aria-selected={caseTab === "custom"} className={caseTab === "custom" ? "is-active" : undefined} onClick={() => setCaseTab("custom")}>{translateUi("自定义输入", "Custom input")}</button>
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
            <Trash2 className="size-3" />{translateUi("清空", "Clear")}
          </button>
        )}
      </div>
      <div className="code-trainer__io-grid">
        <div className="code-trainer__io-pane">
          {caseTab === "custom" || !activeSample ? (
            <label className="code-trainer__label">
              <span>{translateUi("标准输入", "Standard input")}</span>
              <Textarea aria-label={translateUi("标准输入", "Standard input")} rows={3} value={stdin} maxLength={4000} disabled={busy} onChange={event => { setStdin(event.target.value); setResult(null); setTests([]); }} placeholder={translateUi("输入传给程序的数据，例如：3 5", "Program input, for example: 3 5")} />
            </label>
          ) : (
            <div className="code-trainer__sample-detail">
              <div className="code-trainer__sample-detail-head">
                <span>{activeSample.name} {translateUi("· 样例数据", "· Example data")}</span>
                <button type="button" className="code-trainer__fill-btn" disabled={busy} onClick={() => { setStdin(activeSample.stdin); setResult(null); setTests([]); setCaseTab("custom"); }}>
                  <ArrowDownToLine className="size-3" />{translateUi("载入到自定义输入", "Load as custom input")}
                </button>
              </div>
              <div className="code-trainer__sample-kv">
                <div><span>{translateUi("输入", "Input")}</span><pre>{activeSample.stdin || "（空）"}</pre></div>
                <div><span>{translateUi("期望输出", "Expected output")}</span><pre>{activeSample.expected_stdout || "（空）"}</pre></div>
              </div>
            </div>
          )}
        </div>
        <div className="code-trainer__io-pane code-trainer__output-pane" aria-live="polite">
          <div className="code-trainer__output-head">
            <span>{translateUi("运行输出", "Program output")}</span>
            {tests.length > 0 && <span className="code-trainer__summary-pill">{translateUi("已通过", "Passed")} {passedCount} / {props.tests.length} {translateUi("个公开样例", " public examples")}</span>}
          </div>
          {busy ? (
            <div className="code-trainer__output-empty" role="status">{translateUi("正在加载 / 执行…", "Loading / running…")}</div>
          ) : caseTab === "custom" && result ? (
            <div className="code-trainer__result-box">
              <div className={`code-trainer__status-line is-${statusTone[result.status] ?? "idle"}`}>
                <strong>{labels[result.status]}{result.durationMs != null && ` · ${Math.round(result.durationMs)} ms`}</strong>
              </div>
              {result.stdout && <pre aria-label={translateUi("标准输出", "Standard output")}>{result.stdout}</pre>}
              {result.stderr && <pre className="code-trainer__error" aria-label={translateUi("错误输出", "Error output")}>{result.stderr}</pre>}
              {result.status === "completed" && !result.stdout && <p className="code-trainer__muted-note">{translateUi("程序没有标准输出", "No standard output")}</p>}
            </div>
          ) : typeof caseTab === "number" && activeSampleResult ? (
            <div className="code-trainer__result-box">
              <div className={`code-trainer__status-line is-${statusTone[activeSampleResult.status] ?? "idle"}`}>
                <strong>{activeSampleResult.name} · {labels[activeSampleResult.status]}{activeSampleResult.durationMs != null && ` · ${Math.round(activeSampleResult.durationMs)} ms`}</strong>
              </div>
              <pre>{translateUi("实际：", "Actual: ")}{activeSampleResult.stdout || "（空）"}</pre>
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
              <span>{translateUi("点击「运行」或「测试公开样例」后在此查看结果", "Results appear here after running code or testing examples")}</span>
            </div>
          )}
        </div>
      </div>
    </div>
    <div className="code-trainer__actions">
      <div className="code-trainer__actions-primary">
        {local && <>
          <Button size="sm" disabled={busy || !code.trim() || !interactive} onClick={() => void execute("run")}><Play className="size-3.5" />{translateUi("运行", "Run")}</Button>
          <Button size="sm" variant="outline" disabled={busy || !code.trim() || !props.tests.length || !interactive} onClick={() => void execute("test")}>{translateUi("测试公开样例", "Test public examples")}</Button>
        </>}
        {busy && <Button size="sm" variant="outline" onClick={() => controller.current?.abort()}><Square className="size-3.5" />{translateUi("停止", "Stop")}</Button>}
      </div>
      <div className="code-trainer__actions-ai">
        <Button size="sm" variant={local ? "ghost" : "default"} disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("tutor")}><Sparkles className="size-3.5" />{asking ? translateUi("正在发送…", "Sending…") : local ? translateUi("请 AI 辅导", "Ask AI tutor") : translateUi("交给 AI 分析", "Ask AI to analyze")}</Button>
        <Button size="xs" variant="ghost" disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("hint")} title={translateUi("只给思路，不直接泄露完整答案", "Give hints without revealing the full answer")}><Lightbulb className="size-3" />{translateUi("AI 提示", "AI hint")}</Button>
        <Button size="xs" variant="ghost" disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("check")} title={translateUi("检查代码中的边界或逻辑问题", "Check code for edge cases and logic errors")}><ShieldAlert className="size-3" />{translateUi("AI 检查", "AI review")}</Button>
        <Button size="xs" variant="ghost" disabled={busy || asking || !interactive || !onAsk || !code.trim()} onClick={() => void ask("explain")} title={translateUi("讲解核心语法与知识点", "Explain key syntax and concepts")}><BookOpen className="size-3" />{translateUi("AI 讲解", "AI explanation")}</Button>
      </div>
    </div>
    {askError && <p role="alert" className="code-trainer__error">{askError}</p>}
    <footer className="code-trainer__footnote">
      <span>{local ? translateUi("浏览器本地沙箱 · UTF-8 · Python 支持标准库 / JS 支持 stdin, readline(), console.log()", "Browser sandbox · UTF-8 · Python standard library / JS stdin, readline(), console.log()") : translateUi("AI 代码分析 · 仅推演输出，不进行真实执行", "AI code analysis · Simulated output, not actual execution")}</span>
      <span>{translateUi("本地练习 · 结果仅供当前练习使用", "Local practice · Results apply to this exercise only")}</span>
    </footer>
    </div>
    </div>
  </section>;
}
