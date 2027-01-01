import { artifactAutoSizeStyle, artifactSizeShim } from "./artifact-frame-size";
import { previewContextMenuShim } from "./preview-context-menu-bridge";
import { runtimeImportMapInlineTag } from "./runtime-libs";
import { sandboxRuntimeShimInlineTag } from "./sandbox-runtime-shim";
import { subappClientInlineTag } from "./subapp-client-shim";
import {
  offlinePreviewCsp,
  SANDBOXED_HTML_PREVIEW_CSP,
  PREVIEW_CONTROL_SHIM,
  normalizePreviewLayoutWhitespace,
} from "./sandboxed-html-preview";

export type StreamHtmlLifecycleState =
  | "mount"
  | "streaming"
  | "patch"
  | "commit"
  | "ready"
  | "error"
  | "restore";

export type StreamHtmlPatchOp =
  | {
      op: "mount" | "append";
      id: string;
      parent?: string;
      tag: string;
      class?: string;
      text?: string;
      html?: string;
      attrs?: Record<string, string>;
    }
  | {
      op: "update";
      id: string;
      class?: string;
      text?: string;
      html?: string;
      attrs?: Record<string, string>;
    }
  | {
      op: "replace";
      id: string;
      tag?: string;
      class?: string;
      text?: string;
      html?: string;
      attrs?: Record<string, string>;
    }
  | {
      op: "remove";
      id: string;
    };

export interface HostThemeTokens {
  dark: boolean;
  vars: Record<string, string>;
}

export interface StreamHtmlCommitPayload {
  styles: string;
  bodyHtml: string;
  bodyClass: string;
  bodyStyle: string;
  scripts: Array<{ code: string; type?: string }>;
}

const HOST_THEME_VAR_NAMES = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  "--primary",
  "--primary-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--ring",
  "--radius",
] as const;

/**
 * Read LearnGraph's live CSS variables from the host document so streamed HTML
 * inherits the exact light/dark surface, border, typography, and accent theme.
 */
export function readHostThemeTokens(): HostThemeTokens {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { dark: false, vars: {} };
  }
  const root = document.documentElement;
  const dark = root.classList.contains("dark");
  const computed = window.getComputedStyle(root);
  const vars: Record<string, string> = {};
  for (const name of HOST_THEME_VAR_NAMES) {
    const value = computed.getPropertyValue(name).trim();
    if (value) vars[name] = value;
  }
  return { dark, vars };
}

/**
 * Low-specificity (:where) LearnGraph base design tokens and defaults injected
 * in Phase 1 before any model <style> rules so streamed HTML never flashes
 * unstyled and matches LearnGraph's restrained visual grammar out of the box.
 */
export const LEARNGRAPH_STREAMING_BASE_CSS = `
:root {
  --background: #fcfcfc;
  --foreground: #171717;
  --card: #ffffff;
  --card-foreground: #171717;
  --muted: #f5f5f5;
  --muted-foreground: #6b7280;
  --border: #e5e5e5;
  --primary: #171717;
  --primary-foreground: #ffffff;
  --accent: #f4f4f5;
  --accent-foreground: #171717;
  --destructive: #dc2626;
  --ring: #a3a3a3;
  --radius: 0.5rem;
  color-scheme: light;
}
:root.dark {
  --background: #141417;
  --foreground: #f4f4f5;
  --card: #1b1b20;
  --card-foreground: #f4f4f5;
  --muted: #24242b;
  --muted-foreground: #a1a1aa;
  --border: #2e2e36;
  --primary: #f4f4f5;
  --primary-foreground: #141417;
  --accent: #26262c;
  --accent-foreground: #f4f4f5;
  --destructive: #ef4444;
  --ring: #52525b;
  color-scheme: dark;
}
:where(*, *::before, *::after) { box-sizing: border-box; }
:where(html, body) {
  margin: 0;
  padding: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
  font-size: 14px;
  line-height: 1.6;
  color: var(--foreground);
  background: transparent;
  -webkit-font-smoothing: antialiased;
}
#lg-stream-root {
  min-width: 0;
  width: 100%;
}
:where(#lg-stream-root h1, #lg-stream-root h2, #lg-stream-root h3, #lg-stream-root h4) {
  margin: 0 0 0.45em;
  font-weight: 600;
  line-height: 1.35;
  color: var(--foreground);
  letter-spacing: 0;
}
:where(#lg-stream-root h1) { font-size: 1.25rem; }
:where(#lg-stream-root h2) { font-size: 1.08rem; }
:where(#lg-stream-root h3) { font-size: 0.98rem; }
:where(#lg-stream-root p) { margin: 0 0 0.65em; color: var(--foreground); }
:where(#lg-stream-root small, #lg-stream-root .muted) { color: var(--muted-foreground); font-size: 12px; }
:where(#lg-stream-root .card, #lg-stream-root .lg-card) {
  background: var(--card);
  color: var(--card-foreground);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 14px 16px;
}
:where(#lg-stream-root button, #lg-stream-root .btn) {
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  padding: 6px 12px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
:where(#lg-stream-root button:hover:not(:disabled), #lg-stream-root .btn:hover:not(:disabled)) {
  background: var(--muted);
}
:where(#lg-stream-root button:disabled) { opacity: 0.5; cursor: not-allowed; }
:where(#lg-stream-root input, #lg-stream-root select, #lg-stream-root textarea) {
  font: inherit;
  font-size: 13px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--foreground);
}
:where(#lg-stream-root table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
:where(#lg-stream-root th, #lg-stream-root td) {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  text-align: left;
}
:where(#lg-stream-root th) {
  font-weight: 600;
  color: var(--muted-foreground);
  font-size: 12px;
}
@keyframes lgStreamFadeIn {
  from { opacity: 0; transform: translateY(3px); }
  to { opacity: 1; transform: translateY(0); }
}
.lg-stream-enter {
  animation: lgStreamFadeIn 160ms ease-out both;
}
@media (prefers-reduced-motion: reduce) {
  .lg-stream-enter { animation: none; }
}
`.trim();

/**
 * In-iframe incremental DOM reconciler + 3-phase CSS/HTML/JS executor + DOM Patch
 * handler. Communicates exclusively with `parent` using `lg:1` messages.
 */
const STREAMING_HTML_RUNTIME_SHIM = `<script>(function(){
'use strict';
var root=null, styleEl=null, rafId=0, pendingUpdate=null, pendingPatches=[], pendingCommit=null;
var executedScripts=false;
var FORBIDDEN_TAGS={SCRIPT:1,IFRAME:1,OBJECT:1,EMBED:1,FORM:1,BASE:1,META:1,LINK:1};

function ensureContainers(){
  if(!styleEl){
    styleEl=document.getElementById('lg-stream-author-style');
    if(!styleEl){
      styleEl=document.createElement('style');
      styleEl.id='lg-stream-author-style';
      document.head.appendChild(styleEl);
    }
  }
  if(!root){
    root=document.getElementById('lg-stream-root');
    if(!root){
      root=document.createElement('div');
      root.id='lg-stream-root';
      document.body.appendChild(root);
    }
  }
}

function sanitizeCss(css){
  return String(css||'')
    .replace(/@import\\s+[^;]+;?/gi,function(m){return /^@import\\s+(?:url\\(\\s*)?['"]?(?:https?:)?\\/\\//i.test(m)?m:'';})
    .replace(/url\\(\\s*['"]?([^)'"]*)\\)/gi,function(m,inner){var v=String(inner||'').trim();return /^(https?:)?\\/\\//i.test(v)||/^(data:|blob:|#)/i.test(v)?m:'none';})
    .replace(/expression\\s*\\(/gi,'invalid(');
}

function isAllowedUrl(v){
  var s=String(v||'').trim();
  return s.startsWith('#')||s.startsWith('blob:')||s.startsWith('data:')||/^(https?:)?\\/\\//i.test(s);
}

function sanitizeTree(container, allowInlineEvents){
  var walker=document.createTreeWalker(container,NodeFilter.SHOW_ELEMENT);
  var toRemove=[];
  var el;
  while((el=walker.nextNode())){
    if(FORBIDDEN_TAGS[el.tagName.toUpperCase()]){
      toRemove.push(el);
      continue;
    }
    var attrs=Array.prototype.slice.call(el.attributes);
    for(var i=0;i<attrs.length;i++){
      var name=attrs[i].name.toLowerCase();
      var val=attrs[i].value;
      if(name==='srcdoc'){el.removeAttribute(attrs[i].name);continue;}
      if(!allowInlineEvents&&name.indexOf('on')===0){el.removeAttribute(attrs[i].name);continue;}
      if((name==='src'||name==='href'||name==='xlink:href')&&val&&!isAllowedUrl(val)){
        el.removeAttribute(attrs[i].name);
      }
    }
  }
  for(var r=0;r<toRemove.length;r++){
    if(toRemove[r].parentNode)toRemove[r].parentNode.removeChild(toRemove[r]);
  }
}

function syncAttributes(target, source){
  var tAttrs=Array.prototype.slice.call(target.attributes);
  for(var i=0;i<tAttrs.length;i++){
    var name=tAttrs[i].name;
    if(!source.hasAttribute(name))target.removeAttribute(name);
  }
  var sAttrs=Array.prototype.slice.call(source.attributes);
  for(var j=0;j<sAttrs.length;j++){
    var sName=sAttrs[j].name;
    var sVal=sAttrs[j].value;
    if(target.getAttribute(sName)!==sVal){
      target.setAttribute(sName,sVal);
    }
  }
}

function reconcileChildren(targetParent, sourceParent, animateNew){
  var tNodes=Array.prototype.slice.call(targetParent.childNodes);
  var sNodes=Array.prototype.slice.call(sourceParent.childNodes);
  var len=Math.max(tNodes.length,sNodes.length);
  for(var i=0;i<len;i++){
    var t=tNodes[i];
    var s=sNodes[i];
    if(!s){
      if(t&&t.parentNode===targetParent)targetParent.removeChild(t);
      continue;
    }
    if(!t){
      var imported=document.importNode(s,true);
      if(animateNew&&imported.nodeType===1){
        imported.classList.add('lg-stream-enter');
      }
      targetParent.appendChild(imported);
      continue;
    }
    if(t.nodeType!==s.nodeType||(t.nodeType===1&&t.tagName!==s.tagName)){
      var replacement=document.importNode(s,true);
      targetParent.replaceChild(replacement,t);
      continue;
    }
    if(t.nodeType===3||t.nodeType===8){
      if(t.nodeValue!==s.nodeValue)t.nodeValue=s.nodeValue;
      continue;
    }
    if(t.nodeType===1){
      syncAttributes(t,s);
      reconcileChildren(t,s,animateNew);
    }
  }
}

function applyHtmlIntoRoot(html, allowInlineEvents, animateNew){
  ensureContainers();
  var tpl=document.createElement('template');
  tpl.innerHTML=String(html||'');
  sanitizeTree(tpl.content, allowInlineEvents);
  reconcileChildren(root, tpl.content, animateNew);
}

function applyPatchOp(op){
  ensureContainers();
  if(!op||typeof op!=='object')return;
  var kind=op.op;
  if(kind==='remove'){
    var toDel=op.id?document.getElementById(op.id):null;
    if(toDel&&root.contains(toDel)&&toDel!==root)toDel.remove();
    return;
  }
  if(kind==='mount'||kind==='append'){
    var tag=String(op.tag||'div').toUpperCase();
    if(FORBIDDEN_TAGS[tag]||!/^[A-Z][A-Z0-9-]*$/.test(tag))return;
    var parentEl=op.parent?document.getElementById(op.parent):root;
    if(!parentEl||!root.contains(parentEl))parentEl=root;
    var existing=op.id?document.getElementById(op.id):null;
    var el=existing&&root.contains(existing)?existing:document.createElement(tag.toLowerCase());
    if(op.id)el.id=op.id;
    if(typeof op['class']==='string')el.className=op['class'];
    if(op.attrs&&typeof op.attrs==='object'){
      Object.keys(op.attrs).forEach(function(k){
        var kl=k.toLowerCase();
        if(kl==='srcdoc'||kl.indexOf('on')===0)return;
        if((kl==='src'||kl==='href'||kl==='xlink:href')&&!isAllowedUrl(op.attrs[k]))return;
        el.setAttribute(k,String(op.attrs[k]));
      });
    }
    if(typeof op.html==='string'){
      var t=document.createElement('template');
      t.innerHTML=op.html;
      sanitizeTree(t.content,false);
      el.textContent='';
      el.appendChild(t.content);
    }else if(typeof op.text==='string'){
      el.textContent=op.text;
    }
    if(!existing){
      el.classList.add('lg-stream-enter');
      parentEl.appendChild(el);
    }
    return;
  }
  if(kind==='update'||kind==='replace'){
    var target=op.id?document.getElementById(op.id):null;
    if(!target||!root.contains(target)||target===root)return;
    if(typeof op['class']==='string')target.className=op['class'];
    if(op.attrs&&typeof op.attrs==='object'){
      Object.keys(op.attrs).forEach(function(k){
        var kl=k.toLowerCase();
        if(kl==='srcdoc'||kl.indexOf('on')===0)return;
        if((kl==='src'||kl==='href'||kl==='xlink:href')&&!isAllowedUrl(op.attrs[k]))return;
        target.setAttribute(k,String(op.attrs[k]));
      });
    }
    if(typeof op.html==='string'){
      var tmpl=document.createElement('template');
      tmpl.innerHTML=op.html;
      sanitizeTree(tmpl.content,false);
      reconcileChildren(target,tmpl.content,false);
    }else if(typeof op.text==='string'){
      target.textContent=op.text;
    }
  }
}

function triggerMeasure(){
  try{window.dispatchEvent(new Event('resize'));}catch(e){}
}

function flush(){
  rafId=0;
  ensureContainers();
  if(pendingUpdate){
    var u=pendingUpdate;
    pendingUpdate=null;
    document.documentElement.dataset.lgStreamState='streaming';
    if(typeof u.styles==='string'){
      var nextCss=sanitizeCss(u.styles);
      if(styleEl.textContent!==nextCss)styleEl.textContent=nextCss;
    }
    if(typeof u.bodyHtml==='string'){
      applyHtmlIntoRoot(u.bodyHtml,false,true);
    }
    triggerMeasure();
  }
  if(pendingPatches.length){
    var batch=pendingPatches.splice(0,pendingPatches.length);
    for(var i=0;i<batch.length;i++)applyPatchOp(batch[i]);
    triggerMeasure();
  }
  if(pendingCommit){
    var c=pendingCommit;
    pendingCommit=null;
    document.documentElement.dataset.lgStreamState='commit';
    if(typeof c.styles==='string'){
      var finalCss=sanitizeCss(c.styles);
      if(styleEl.textContent!==finalCss)styleEl.textContent=finalCss;
    }
    if(typeof c.bodyClass==='string')document.body.className=c.bodyClass;
    if(typeof c.bodyStyle==='string'&&c.bodyStyle)document.body.setAttribute('style',c.bodyStyle);
    if(typeof c.bodyHtml==='string'){
      applyHtmlIntoRoot(c.bodyHtml,true,false);
    }
    if(!executedScripts&&Array.isArray(c.scripts)&&c.scripts.length){
      executedScripts=true;
      for(var s=0;s<c.scripts.length;s++){
        var spec=c.scripts[s];
        if(!spec||typeof spec.code!=='string'||!spec.code.trim())continue;
        var scriptEl=document.createElement('script');
        if(spec.type)scriptEl.type=spec.type;
        scriptEl.textContent=spec.code;
        document.body.appendChild(scriptEl);
      }
    }
    document.documentElement.dataset.lgStreamState='ready';
    triggerMeasure();
    parent.postMessage({lg:1,kind:'html.stream.ready'},'*');
  }
}

function scheduleFlush(){
  if(!rafId){
    rafId=window.requestAnimationFrame?window.requestAnimationFrame(flush):window.setTimeout(flush,16);
  }
}

window.addEventListener('message',function(event){
  var data=event.data;
  if(event.source!==parent||!data||data.lg!==1)return;
  if(data.kind==='html.theme'){
    if(data.dark)document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
    if(data.vars&&typeof data.vars==='object'){
      Object.keys(data.vars).forEach(function(k){
        if(k.indexOf('--')===0)document.documentElement.style.setProperty(k,String(data.vars[k]));
      });
    }
    return;
  }
  if(data.kind==='html.stream.update'){
    pendingUpdate={styles:data.styles,bodyHtml:data.bodyHtml,sequence:data.sequence};
    scheduleFlush();
    return;
  }
  if(data.kind==='html.stream.patch'){
    if(Array.isArray(data.ops))pendingPatches.push.apply(pendingPatches,data.ops);
    else if(data.op)pendingPatches.push(data.op);
    scheduleFlush();
    return;
  }
  if(data.kind==='html.stream.commit'){
    pendingCommit=data;
    scheduleFlush();
    return;
  }
  if(data.kind==='html.stream.error'){
    document.documentElement.dataset.lgStreamState='error';
    return;
  }
});

if(document.readyState==='loading'){
  document.addEventListener('DOMContentLoaded',function(){
    ensureContainers();
    parent.postMessage({lg:1,kind:'html.stream.mounted'},'*');
  });
}else{
  ensureContainers();
  parent.postMessage({lg:1,kind:'html.stream.mounted'},'*');
}
})();</script>`;

export interface StreamingHtmlShellOptions {
  offline?: boolean;
  subappClient?: boolean;
  measureArtifact?: boolean;
  transparentBackground?: boolean;
  boundedScroll?: boolean;
  runtimeShim?: boolean;
  contextMenuBridge?: boolean;
  initialTheme?: HostThemeTokens;
  runtimeLibs?: boolean;
  runtimeLibsOrigin?: string;
}

/**
 * Build the persistent sandboxed iframe shell used during Streaming HTML
 * lifecycle. `srcDoc` stays constant across mount -> streaming -> patch ->
 * commit -> ready so the iframe never reloads or flickers.
 */
export function streamingHtmlShellDocument(
  options: StreamingHtmlShellOptions = {},
): string {
  const autoMeasure = Boolean(options.measureArtifact);
  const importMapTag =
    !options.offline && options.runtimeLibs !== false ? runtimeImportMapInlineTag(options.runtimeLibsOrigin) : "";
  const shimTag = options.runtimeShim ? sandboxRuntimeShimInlineTag() : "";
  const contextBridge = options.contextMenuBridge ? previewContextMenuShim : "";
  const theme = options.initialTheme;
  const darkClass = theme?.dark ? ' class="dark"' : "";
  const inlineThemeVars = theme?.vars
    ? Object.entries(theme.vars)
        .filter(([key]) => key.startsWith("--"))
        .map(([key, val]) => `${key}:${val.replace(/[;<>{}]/g, "")}`)
        .join(";")
    : "";
  const themeStyle = inlineThemeVars ? `:root{${inlineThemeVars}}` : "";
  const bgOverride = options.transparentBackground
    ? "html,body{background:transparent}"
    : "html,body{background:var(--background)}";
  const scrollCss = options.boundedScroll
    ? "html{scrollbar-width:thin;overscroll-behavior-y:auto}"
    : "";
  const autoStyle = autoMeasure ? artifactAutoSizeStyle : "";

  return [
    "<!doctype html>",
    `<html lang="zh-CN"${darkClass} data-lg-stream-state="mount">`,
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${options.offline ? offlinePreviewCsp() : SANDBOXED_HTML_PREVIEW_CSP}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<style data-lg-base-tokens>${LEARNGRAPH_STREAMING_BASE_CSS}${themeStyle}${bgOverride}${scrollCss}</style>`,
    '<style id="lg-stream-author-style"></style>',
    importMapTag,
    PREVIEW_CONTROL_SHIM,
    options.subappClient ? subappClientInlineTag() : "",
    shimTag,
    contextBridge,
    autoMeasure ? artifactSizeShim : "",
    STREAMING_HTML_RUNTIME_SHIM,
    autoStyle,
    "</head>",
    '<body><div id="lg-stream-root"></div></body>',
    "</html>",
  ].join("");
}

/**
 * Parse a final `preview_html` document on the host into a commit payload
 * (styles, sanitized body HTML, and inline scripts) so a persistent streaming
 * iframe can transition to `ready` in-place without reloading `srcDoc`.
 */
export function extractCommitPayloadFromHtml(html: string): StreamHtmlCommitPayload {
  const parser = new DOMParser();
  const doc = parser.parseFromString(normalizePreviewLayoutWhitespace(html), "text/html");
  doc.querySelectorAll("iframe, object, embed, form, base").forEach((node) => node.remove());

  const styles: string[] = [];
  doc.querySelectorAll("style").forEach((style) => {
    const css = (style.textContent ?? "").trim();
    if (css) styles.push(css);
    style.remove();
  });

  const scripts: Array<{ code: string; type?: string }> = [];
  doc.querySelectorAll("script").forEach((script) => {
    const src = script.getAttribute("src")?.trim();
    const type = script.getAttribute("type")?.trim() || undefined;
    if (type && type.toLowerCase() === "importmap") {
      script.remove();
      return;
    }
    const code = script.textContent ?? "";
    if (!src && code.trim()) {
      scripts.push({ code, type });
    }
    script.remove();
  });

  const bodyClass = doc.body?.getAttribute("class") ?? "";
  const bodyStyle = doc.body?.getAttribute("style") ?? "";
  const bodyHtml = (doc.body?.innerHTML ?? "").trim();

  return {
    styles: styles.join("\n\n"),
    bodyHtml,
    bodyClass,
    bodyStyle,
    scripts,
  };
}
