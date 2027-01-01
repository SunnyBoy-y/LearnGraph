import { artifactAutoSizeStyle, artifactSizeShim } from "./artifact-frame-size";
import { sandboxRuntimeShimInlineTag } from "./sandbox-runtime-shim";
import { previewContextMenuShim } from "./preview-context-menu-bridge";
import { resolveRuntimeLibsOrigin, runtimeImportMapInlineTag } from "./runtime-libs";
import { subappClientInlineTag } from "./subapp-client-shim";

export function offlinePreviewCsp(localOrigin = "") {
  const scripts = localOrigin ? `script-src 'unsafe-inline' ${localOrigin}` : "script-src 'unsafe-inline'";
  return `default-src 'none'; img-src data: blob:; media-src data: blob:; font-src data: blob:; style-src 'unsafe-inline'; ${scripts}; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
}

export const SANDBOXED_HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "img-src data: blob: https: http:",
  "media-src data: blob: https: http:",
  "font-src data: https: http:",
  "style-src 'unsafe-inline' https: http:",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: https: http:",
  "worker-src blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const DEFAULT_PREVIEW_STYLE =
  "html,body{margin:0;min-height:100%;font-family:system-ui,sans-serif;color:#171717;background:#fff;overflow-wrap:anywhere}*{box-sizing:border-box}img,video,svg{max-width:100%;height:auto}pre{overflow-x:auto}";
const DEFAULT_AUTO_SIZE_PREVIEW_STYLE =
  "html,body{margin:0;height:auto;min-height:0;font-family:system-ui,sans-serif;color:#171717;background:#fff;overflow-wrap:anywhere}*{box-sizing:border-box}img,video,svg{max-width:100%;height:auto}pre{overflow-x:auto}";

/** Inline control channel used by the host preview pause controller. */
export const PREVIEW_CONTROL_SHIM = `<script>(function(){
'use strict';
var paused=false, disposed=false, nextId=1, timers=new Map(), frames=new Map(), contexts=new Set(), webglContexts=new Set(), animations=[], playing=new Set(), svgTimelines=new Set();
var isMobile=/Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent||'')||(window.innerWidth>0&&window.innerWidth<=768);
window.__lgRuntime=Object.freeze({isMobile:isMobile,maxPixelRatio:isMobile?1.25:Math.min(window.devicePixelRatio||1,2),capabilities:Object.freeze({webgl:true,canvas:true,pointerLock:true,fullscreen:true,esModules:true})});
if(typeof HTMLCanvasElement!=='undefined'&&HTMLCanvasElement.prototype&&HTMLCanvasElement.prototype.getContext){
  var nativeGetContext=HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext=function(type){
    var ctx=nativeGetContext.apply(this,arguments);
    if(ctx&&typeof type==='string'&&type.toLowerCase().indexOf('webgl')===0){webglContexts.add(ctx);}
    return ctx;
  };
}
var nativeTimeout=window.setTimeout.bind(window), nativeClear=window.clearTimeout.bind(window);
var nativeFrame=window.requestAnimationFrame.bind(window), nativeCancel=window.cancelAnimationFrame.bind(window);
function invoke(callback,args){if(typeof callback==='function')callback.apply(window,args);else (0,eval)(String(callback));}
function scheduleTimer(id,entry){if(disposed)return;entry.due=performance.now()+entry.remaining;entry.native=nativeTimeout(function(){if(paused||disposed)return;entry.remaining=entry.delay;if(!entry.repeat)timers.delete(id);invoke(entry.callback,entry.args);if(entry.repeat&&timers.has(id)&&!paused&&!disposed)scheduleTimer(id,entry);},entry.remaining);}
function addTimer(callback,delay,repeat,args){if(disposed)return 0;var id=nextId++,entry={callback:callback,args:args,delay:Math.max(0,Number(delay)||0),remaining:Math.max(0,Number(delay)||0),repeat:repeat,native:null,due:0};timers.set(id,entry);if(!paused)scheduleTimer(id,entry);return id;}
window.setTimeout=function(callback,delay){return addTimer(callback,delay,false,Array.prototype.slice.call(arguments,2));};
window.setInterval=function(callback,delay){return addTimer(callback,delay,true,Array.prototype.slice.call(arguments,2));};
window.clearTimeout=window.clearInterval=function(id){var entry=timers.get(id);if(entry){nativeClear(entry.native);timers.delete(id);}else nativeClear(id);};
function scheduleFrame(id,callback){if(disposed)return;var nativeId=nativeFrame(function(time){if(paused||disposed)return;frames.delete(id);callback(time);});frames.set(id,{callback:callback,native:nativeId});}
window.requestAnimationFrame=function(callback){if(disposed)return 0;var id=nextId++;frames.set(id,{callback:callback,native:null});if(!paused)scheduleFrame(id,callback);return id;};
window.cancelAnimationFrame=function(id){var entry=frames.get(id);if(entry){nativeCancel(entry.native);frames.delete(id);}};
['AudioContext','webkitAudioContext'].forEach(function(name){var Original=window[name];if(!Original)return;window[name]=new Proxy(Original,{construct:function(target,args){var context=Reflect.construct(target,args);contexts.add(context);if(paused)void context.suspend().catch(function(){});return context;}});});
function holdMedia(){document.querySelectorAll('audio,video').forEach(function(media){if(!media.paused&&!media.ended){playing.add(media);media.pause();}});}
document.addEventListener('play',function(event){if(paused&&event.target&&event.target.pause){playing.add(event.target);event.target.pause();}},true);
// SVG SMIL uses its own timeline and is not included in document.getAnimations().
function holdSvgTimelines(){document.querySelectorAll('svg').forEach(function(svg){if(typeof svg.pauseAnimations==='function'&&!svg.animationsPaused()){svgTimelines.add(svg);svg.pauseAnimations();}});}
var svgObserver=new MutationObserver(function(){if(paused&&!disposed)holdSvgTimelines();});
function disposePreview(){
  if(disposed)return;
  disposed=true;paused=true;
  timers.forEach(function(entry){nativeClear(entry.native);});timers.clear();
  frames.forEach(function(entry){nativeCancel(entry.native);});frames.clear();
  holdMedia();playing.clear();
  svgObserver.disconnect();svgTimelines.clear();
  contexts.forEach(function(context){try{void context.close();}catch(e){}});contexts.clear();
  try{if(document.pointerLockElement&&document.exitPointerLock)document.exitPointerLock();}catch(e){}
  try{window.dispatchEvent(new CustomEvent('learngraph:preview-dispose'));}catch(e){}
  webglContexts.forEach(function(ctx){try{var ext=ctx.getExtension('WEBGL_lose_context');if(ext)ext.loseContext();}catch(e){}});
  webglContexts.clear();
  document.documentElement.dataset.lgDisposed='true';
}
function setPaused(next){
  if(disposed||paused===next)return;paused=next;
  if(next){
    timers.forEach(function(entry){nativeClear(entry.native);entry.remaining=Math.max(0,entry.due-performance.now());});
    frames.forEach(function(entry){nativeCancel(entry.native);});
    holdMedia();contexts.forEach(function(context){if(context.state==='running'){context.__lgResume=true;void context.suspend().catch(function(){});}});
    animations=document.getAnimations?document.getAnimations().filter(function(animation){return animation.playState==='running';}):[];animations.forEach(function(animation){animation.pause();});
    svgObserver.observe(document.documentElement,{childList:true,subtree:true});holdSvgTimelines();
  }else{
    timers.forEach(function(entry,id){scheduleTimer(id,entry);});frames.forEach(function(entry,id){scheduleFrame(id,entry.callback);});
    playing.forEach(function(media){void media.play().catch(function(){});});playing.clear();
    contexts.forEach(function(context){if(context.__lgResume){context.__lgResume=false;void context.resume().catch(function(){});}});
    animations.forEach(function(animation){try{animation.play();}catch(e){}});animations=[];
    svgObserver.disconnect();svgTimelines.forEach(function(svg){try{svg.unpauseAnimations();}catch(e){}});svgTimelines.clear();
  }
  document.documentElement.dataset.lgPaused=next?'true':'false';
  window.dispatchEvent(new CustomEvent('learngraph:preview-control',{detail:{action:next?'pause':'resume'}}));
}
window.addEventListener('pagehide',disposePreview);
window.addEventListener('message',function(event){var data=event.data;if(event.source!==parent||!data||data.lg!==1)return;if(data.kind==='preview.control'&&(data.action==='pause'||data.action==='resume')){setPaused(data.action==='pause');parent.postMessage({lg:1,kind:'preview.control.ack',action:data.action,requestId:data.requestId},'*');}else if(data.kind==='preview.dispose'){disposePreview();parent.postMessage({lg:1,kind:'preview.dispose.ack',requestId:data.requestId},'*');}});
})();</script>`;

function isAllowedEmbeddedUrl(value: string) {
  return value.startsWith("#") || value.startsWith("blob:") || value.startsWith("data:");
}

/** http(s) absolute or protocol-relative network URL (static assets load directly). */
function isNetworkUrl(value: string) {
  return /^(https?:)?\/\//i.test(value);
}

/** Resource URL that may load directly: embedded or network. */
function isAllowedResourceUrl(value: string) {
  return isAllowedEmbeddedUrl(value) || isNetworkUrl(value);
}

/** Single uploaded HTML files have no directory containing their companion assets. */
export function relativeHtmlResources(html: string) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...new Set([...doc.querySelectorAll("img[src],script[src],link[rel='stylesheet'][href],source[src],video[src],audio[src]")]
    .map((node) => (node.getAttribute("src") ?? node.getAttribute("href") ?? "").trim())
    .filter((value) => value && !isAllowedResourceUrl(value) && !/^[a-z][a-z\d+.-]*:/i.test(value)))];
}

export interface SandboxedHtmlPreviewOptions {
  /** Learning packages are self-contained and must not load remote assets. */
  offline?: boolean
  /** Disable executable book content and omit host script shims. */
  scripts?: boolean
  /** Report layout size to the artifact gallery, never to embedded covers. */
  measureArtifact?: boolean
  /** Use the conversation surface unless the document specifies its own background. */
  transparentBackground?: boolean
  /** Keep overflow scrolling inside the iframe for capped previews. */
  boundedScroll?: boolean
  /**
   * Inject the browser-sandbox runtime shim (`window.__lg` + `fetch` relay).
   * The shim talks to the host bridge over postMessage (`lg:1` protocol) so
   * sandbox code can read multi-file bundle paths (`vfs.read`) and reach the
   * approval-free network relay (`net.fetch`). Network still never leaves the
   * iframe directly — `connect-src 'none'` is unchanged.
   */
  runtimeShim?: boolean
  /**
   * Inject the bidirectional subapp client SDK (`window.__lgSubapp`) for
   * subapp_mode srcDoc previews. Must be paired with runtimeShim on the bundle
   * path; on the gateway path the SDK is a same-origin static file instead.
   */
  subappClient?: boolean
  contextMenuBridge?: boolean
  /**
   * Inject the host-owned ES Module Import Map pointing at LearnGraph's local
   * `/api/v1/runtime-libs/` registry (Three.js, ECharts, D3, Matter.js, p5).
   * Defaults to true when `scripts` is enabled.
   */
  runtimeLibs?: boolean
  /** Optional explicit HTTP(S) origin for local runtime library URLs. */
  runtimeLibsOrigin?: string
}

/**
 * Escaped layout whitespace must be repaired before the HTML parser sees it:
 * otherwise it closes <head> early and foster-parents text out of tables.
 * Keep markup, raw-text elements and literal/code content byte-for-byte intact.
 */
export function normalizePreviewLayoutWhitespace(html: string): string {
  const tokens = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<plaintext(?=[\s/>])[^>]*>[\s\S]*$|<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>|<![^>]*>|[^<]+|</giu;
  const literalElements: string[] = [];
  return html.replace(tokens, (token: string) => {
    if (token.startsWith("<")) {
      const literalTag = /^<(\/?)(pre|code)(?=[\s/>])/iu.exec(token);
      if (literalTag) {
        const name = literalTag[2].toLowerCase();
        if (!literalTag[1]) {
          literalElements.push(name);
        } else {
          const index = literalElements.lastIndexOf(name);
          if (index !== -1) literalElements.length = index;
        }
      }
      return token;
    }
    if (literalElements.length || !/^(?:\s|\\[nrt])*$/u.test(token)) {
      return token;
    }
    return token.replace(/\\r\\n|\\[nr]/gu, "\n").replace(/\\t/gu, "\t");
  });
}

/** Build an opaque-origin srcDoc whose executable policy is owned by the host. */
export function sandboxedHtmlPreviewDocument(
  html: string,
  options: SandboxedHtmlPreviewOptions = {},
): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(normalizePreviewLayoutWhitespace(html), "text/html");
  // Navigation / embedding / form / base markup is always stripped — the
  // sandbox never navigates the top window, never embeds third-party frames
  // and never lets the preview change the document base. External CSS links
  // (rel=stylesheet) are kept so previews can load stylesheets over the network.
  doc.querySelectorAll("iframe, object, embed, form, base").forEach((node) => node.remove());
  doc.querySelectorAll("link").forEach((node) => {
    const rel = node.getAttribute("rel")?.trim().toLowerCase();
    const href = node.getAttribute("href")?.trim();
    if (rel !== "stylesheet" || !href || !isAllowedResourceUrl(href)) {
      node.remove();
    }
  });
  doc.querySelectorAll("meta[http-equiv]").forEach((meta) => {
    const directive = meta.getAttribute("http-equiv")?.trim().toLowerCase();
    if (directive === "content-security-policy" || directive === "refresh") {
      meta.remove();
    }
  });

  doc.querySelectorAll<HTMLElement>("*").forEach((element) => {
    element.removeAttribute("srcdoc");
    for (const attributeName of ["src", "href", "xlink:href"]) {
      const value = element.getAttribute(attributeName)?.trim();
      if (!value) continue;
      // Keep embedded (data:/blob:/#) and network (http(s)) references so
      // previews can load images, fonts, media and scripts over the network;
      // every other URL scheme is dropped.
      if (!isAllowedEmbeddedUrl(value) && !isNetworkUrl(value)) {
        element.removeAttribute(attributeName);
      }
    }
  });
  doc.querySelectorAll<HTMLScriptElement>("script[src]").forEach((script) => {
    const src = script.getAttribute("src")?.trim();
    if (!src || (!isAllowedEmbeddedUrl(src) && !isNetworkUrl(src))) {
      script.removeAttribute("src");
    }
  });
  // Host owns the ES Module Import Map exclusively so cards cannot redirect
  // local library specifiers to arbitrary origins.
  doc.querySelectorAll<HTMLScriptElement>("script[type]").forEach((script) => {
    if (script.getAttribute("type")?.trim().toLowerCase() === "importmap") {
      script.remove();
    }
  });
  doc.querySelectorAll("style").forEach((style) => {
    style.textContent = (style.textContent ?? "")
      // Keep network @imports (https://...), drop every other one.
      .replace(/@import\s+[^;]+;?/giu, (match) => (/^@import\s+(?:url\(\s*)?['"]?(?:https?:)?\/\//i.test(match) ? match : ""))
      // Keep data:/blob:/# and network url() references (external images,
      // fonts, gradients); drop every other URL so nothing hits non-http
      // schemes.
      .replace(/url\(\s*['"]?([^)'"]*)\)/giu, (match, inner: string) => {
        const value = inner.trim();
        if (/^(https?:)?\/\//i.test(value) || /^(data:|blob:|#)/i.test(value)) return match;
        return "none";
      })
      .replace(/expression\s*\(/giu, "invalid(");
  });

  const scripts = options.scripts !== false;
  if (!scripts) doc.querySelectorAll("script").forEach((node) => node.remove());
  const autoMeasure = scripts && Boolean(options.measureArtifact);
  const enableRuntimeLibs = scripts && (options.runtimeLibs ?? !options.offline);
  const importMapTag = enableRuntimeLibs ? runtimeImportMapInlineTag(options.runtimeLibsOrigin) : "";
  const shimTag = scripts && options.runtimeShim ? sandboxRuntimeShimInlineTag() : "";
  const clientTag = scripts && options.subappClient ? subappClientInlineTag() : "";
  const localOrigin = enableRuntimeLibs ? resolveRuntimeLibsOrigin(options.runtimeLibsOrigin) : "";
  let policy = options.offline ? offlinePreviewCsp(localOrigin) : SANDBOXED_HTML_PREVIEW_CSP;
  if (!scripts) policy = policy.replace(/script-src[^;]*/u, "script-src 'none'");
  const base = autoMeasure ? DEFAULT_AUTO_SIZE_PREVIEW_STYLE : DEFAULT_PREVIEW_STYLE;
  const baseStyle = (options.transparentBackground ? base.replace("background:#fff", "background:transparent") : base)
    + (options.boundedScroll ? "html{scrollbar-width:thin;overscroll-behavior-y:auto}" : "");
  const hostHead = parser.parseFromString(`<head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${baseStyle}</style>${importMapTag}${scripts ? PREVIEW_CONTROL_SHIM : ""}${shimTag}${clientTag}${scripts && options.contextMenuBridge ? previewContextMenuShim : ""}${autoMeasure ? artifactSizeShim : ""}</head>`, "text/html").head;
  doc.head.prepend(...hostHead.childNodes);
  if (autoMeasure) {
    // Appended after author styles so inline auto-height can shrink even when
    // generated HTML sets html/body { min-height: 100vh; height: 100% }.
    const autoStyleHead = parser.parseFromString(`<head>${artifactAutoSizeStyle}</head>`, "text/html").head;
    doc.head.append(...autoStyleHead.childNodes);
  }
  // Keep the sanitized document's lang/dir/classes/body styles: throwing away
  // these attributes loses generated backgrounds and can make text invisible.
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}
