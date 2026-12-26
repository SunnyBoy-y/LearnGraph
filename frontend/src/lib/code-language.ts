import type { BundledLanguage } from "shiki";

const EXTENSIONS: Record<string, BundledLanguage> = {
  bash: "shellscript", bat: "bat", c: "c", cc: "cpp", cjs: "javascript",
  cpp: "cpp", cs: "csharp", css: "css", dart: "dart", go: "go", h: "c",
  hpp: "cpp", htm: "html", html: "html", ini: "ini", cfg: "ini", conf: "ini",
  java: "java", js: "javascript", json: "json", jsonc: "jsonc", jsonl: "jsonl",
  jsx: "jsx", kt: "kotlin", kts: "kotlin", less: "less", lua: "lua",
  makefile: "makefile", md: "markdown", markdown: "markdown", mdx: "mdx",
  mjs: "javascript", php: "php", pl: "perl", pm: "perl", ps1: "powershell",
  py: "python", pyi: "python", r: "r", rb: "ruby", rs: "rust",
  scala: "scala", scss: "scss", sh: "shellscript", sql: "sql", svelte: "svelte",
  svg: "xml", swift: "swift", toml: "toml", ts: "typescript", tsx: "tsx",
  vue: "vue", xhtml: "html", xml: "xml", yaml: "yaml", yml: "yaml", zsh: "shellscript",
};

const FILENAMES: Record<string, BundledLanguage> = {
  dockerfile: "dockerfile", containerfile: "dockerfile", makefile: "makefile",
  gnumakefile: "makefile", '.bashrc': "shellscript", '.zshrc': "shellscript",
  '.env': "dotenv",
};

const MIME_LANGUAGES: Record<string, BundledLanguage> = {
  'application/json': "json", 'application/ld+json': "json",
  'application/javascript': "javascript", 'text/javascript': "javascript",
  'application/typescript': "typescript", 'text/typescript': "typescript",
  'application/xml': "xml", 'text/xml': "xml", 'text/css': "css",
  'text/x-python': "python", 'application/x-python-code': "python",
  'text/x-shellscript': "shellscript", 'application/x-sh': "shellscript",
  'application/yaml': "yaml", 'application/x-yaml': "yaml", 'text/yaml': "yaml",
};

/** Prefer the actual filename: uploaded code often arrives as text/plain. */
export function resolveCodeLanguage(filename: string, mimeType = ""): BundledLanguage | undefined {
  const leaf = filename.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  if (Object.hasOwn(FILENAMES, leaf)) return FILENAMES[leaf];
  if (leaf.startsWith(".env.")) return "dotenv";
  if (/^(dockerfile|containerfile)\./.test(leaf)) return "dockerfile";
  const extension = leaf.includes(".") ? leaf.slice(leaf.lastIndexOf(".") + 1) : "";
  if (Object.hasOwn(EXTENSIONS, extension)) return EXTENSIONS[extension];
  const mime = mimeType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return Object.hasOwn(MIME_LANGUAGES, mime) ? MIME_LANGUAGES[mime] : undefined;
}
