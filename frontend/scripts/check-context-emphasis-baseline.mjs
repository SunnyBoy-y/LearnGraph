import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, relative } from "node:path";
import ts from "typescript";

const output = resolve("../artifacts/english-context-emphasis");
const before = JSON.parse(await readFile(resolve(output, "before.json"), "utf8"));
const normalize = path => resolve(path).replaceAll("\\", "/").toLowerCase();
const overlays = new Map();
const paths = ["src/features/resources/reader-vocabulary-review.tsx", "src/features/resources/reader-spelling-recall.tsx", "src/features/resources/reader-vocabulary-contexts-dialog.tsx"];
for (const path of paths) {
  let source = await readFile(path, "utf8");
  source = source.replace(/import \{ ReaderSavedContext \} from "\.\/reader-saved-context";\r?\n/, "");
  source = source.replace(' aria-label={tx("保存的语境", "Saved context")}', "").replace(' aria-label={tx("原文语境", "Source context")}', "");
  if (path.endsWith("reader-vocabulary-review.tsx")) source = source.replace("<ReaderSavedContext selection={current.text} context={source.context} />", "{source.context}");
  if (path.endsWith("reader-spelling-recall.tsx")) source = source.replace("<ReaderSavedContext selection={mark.text} context={source.context} />", "{source.context}");
  if (path.endsWith("reader-vocabulary-contexts-dialog.tsx")) {
    source = source.replace("<ReaderSavedContext selection={entry.mark.text} context={context} />", "{context}")
      .replace('overflow-y-auto transition-[opacity,transform] sm:max-w-4xl', 'overflow-y-auto sm:max-w-4xl')
      .replace('<h4 className="break-words text-sm font-medium [overflow-wrap:anywhere]">{entry.mark.text}</h4>', '<p className="break-words text-sm font-medium [overflow-wrap:anywhere]">{entry.mark.text}</p>');
  }
  assert.equal(createHash("sha256").update(source).digest("hex"), before.hashes[path], `Pre-integration source drift: ${path}`);
  overlays.set(normalize(path), source);
}
const config = ts.readConfigFile("tsconfig.app.json", ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, process.cwd());
assert.deepEqual(parsed.errors, []);
const excluded = new Set(["src/features/resources/reader-saved-context.tsx", "src/features/resources/reader-saved-context.test.tsx"].map(normalize));
const host = ts.createCompilerHost(parsed.options);
const getSourceFile = host.getSourceFile.bind(host);
host.getSourceFile = (file, language, onError, fresh) => overlays.has(normalize(file)) ? ts.createSourceFile(file, overlays.get(normalize(file)), language, true) : getSourceFile(file, language, onError, fresh);
const program = ts.createProgram({ rootNames: parsed.fileNames.filter(path => !excluded.has(normalize(path))), options: parsed.options, host, projectReferences: parsed.projectReferences });
const diagnostics = ts.getPreEmitDiagnostics(program).map(item => ({ file: item.file ? relative(process.cwd(), item.file.fileName).replaceAll("\\", "/") : null, line: item.file && item.start !== undefined ? item.file.getLineAndCharacterOfPosition(item.start).line + 1 : null, code: item.code, message: ts.flattenDiagnosticMessageText(item.messageText, "\n") }));
const report = { baselineTypecheckPassed: diagnostics.length === 0, preIntegrationSourceHashesVerified: true, inMemoryOverlayOnly: true, excludedNewFiles: [...excluded], diagnostics, caveat: "This describes the current workspace with exact pre-integration reader sources overlaid in memory. It changes no source file and does not replace a fresh current-workspace typecheck." };
await writeFile(resolve(output, "typecheck-baseline.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = diagnostics.length ? 1 : 0;
