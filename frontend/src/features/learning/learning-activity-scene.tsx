import { useEffect, useMemo, useRef, useState } from 'react'
import { sandboxedHtmlPreviewDocument } from '@/lib/sandboxed-html-preview'
import { useArtifactFrameHeight } from '@/lib/artifact-frame-size'
import { extractCommitPayloadFromHtml, readHostThemeTokens, streamingHtmlShellDocument } from '@/lib/streaming-html-runtime'
import type { ActivitySpec, ActivityState, Enrollment } from './node-learning-api'

// Only this host-owned script is committed for a declarative instrument. The
// model supplies the geometry; all readings and effects come from the server.
const instrument = `(() => {
  const sdk = window.__lgSubapp;
  const all = name => Array.from(document.querySelectorAll('[data-lg-' + name + ']'));
  const controls = all('action');
  let locked = true, pending = false;
  for (const el of controls) {
    const activate = async event => {
      event.preventDefault();
      event.stopPropagation();
      if (locked || pending || el.getAttribute('aria-disabled') !== 'false') return;
      pending = true;
      try { await sdk.emit('learning.action', {action_id: el.dataset.lgAction}); }
      catch { /* The host displays the server feedback. */ }
      finally { pending = false; }
    };
    el.setAttribute('role', 'button');
    el.addEventListener('click', activate);
    el.addEventListener('keydown', e => {
      if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) activate(e);
    });
  }
  sdk.onState(({values, busy, variables, actions}) => {
    locked = busy;
    for (const el of controls) {
      const action = actions.find(a => a.id === el.dataset.lgAction);
      el.setAttribute('aria-disabled', String(!action || busy));
      el.setAttribute('tabindex', !action || busy ? '-1' : '0');
      if (action) el.setAttribute('aria-label', action.label);
    }
    for (const el of all('value')) {
      const v = variables.find(v => v.id === el.dataset.lgValue);
      if (v) el.textContent = v.states?.[values[v.id]] ?? (values[v.id] == null ? '–' : values[v.id] + (v.unit || ''));
    }
    for (const el of all('when')) {
      const [key, expected] = el.dataset.lgWhen.split('=');
      if (values[key] === Number(expected)) el.style.removeProperty('display');
      else el.style.setProperty('display', 'none', 'important');
    }
    for (const el of all('level')) {
      const v = variables.find(v => v.id === el.dataset.lgLevel);
      if (!v) continue;
      const min = v.minimum ?? 0, max = v.maximum ?? 1;
      const level = ((values[v.id] ?? min) - min) / Math.max(1, max - min);
      el.style.setProperty('--level', String(Math.max(0, Math.min(1, level))));
    }
  });
})();`

const instrumentCss = `
  #lg-stream-root svg { max-width:100%; height:auto; display:block; margin:auto; }
  [data-lg-action] { touch-action:manipulation; transition:filter .15s; }
  [data-lg-action][aria-disabled=false] { cursor:pointer; }
  [data-lg-action][aria-disabled=false]:is(:hover,:focus-visible) { filter:drop-shadow(0 0 4px #0d948899); }
  [data-lg-action]:focus-visible { outline:2px solid #0d9488; outline-offset:3px; }
  [data-lg-stream-state=streaming] [data-lg-when] { visibility:hidden; }
  @media(prefers-reduced-motion:reduce){ #lg-stream-root * { animation:none!important; transition:none!important; } }
`

/** Official subapp SDK, with a deliberately narrow host capability: one
 * server-validated action. No chat, files, network relay or score writes. */
export function LearningActivityScene({spec, state, busy, onAction}: {
  spec: ActivitySpec; state: ActivityState; busy: boolean
  onAction: (id: string) => Promise<unknown>
}) {
  const frame = useRef<HTMLIFrameElement>(null)
  const current = useRef({state, busy, onAction, spec})
  current.current = {state, busy, onAction, spec}
  const version = useRef(0)
  const [loaded, setLoaded] = useState(false)
  const legacy = spec.html && !spec.html.includes('data-lg-action') ? spec.html : ''
  const doc = useMemo(() => legacy
    ? sandboxedHtmlPreviewDocument(legacy, {offline:true, subappClient:true})
    : streamingHtmlShellDocument({offline:true, subappClient:true, measureArtifact:true, initialTheme:readHostThemeTokens()}), [legacy])
  const height = useArtifactFrameHeight(!legacy, false, frame, {minHeight:160, maxHeight:640})
  const preview = spec.scene_preview
  useEffect(() => {
    if (!loaded || legacy) return
    const target = frame.current?.contentWindow
    if (spec.html) {
      const payload = extractCommitPayloadFromHtml(spec.html)
      target?.postMessage({lg:1, kind:'html.stream.commit', ...payload,
        styles: payload.styles + instrumentCss, scripts:[{code:instrument}]}, '*')
    } else if (preview) {
      target?.postMessage({lg:1, kind:'html.stream.update', styles:preview.styles + instrumentCss, bodyHtml:preview.body_html}, '*')
    }
  }, [loaded, legacy, spec.html, preview])
  useEffect(() => {
    if (!loaded || legacy) return
    const sync = () => frame.current?.contentWindow?.postMessage({lg:1,kind:'html.theme', ...readHostThemeTokens()}, '*')
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {attributes:true, attributeFilter:['class', 'style']})
    sync()
    return () => observer.disconnect()
  }, [loaded, legacy])
  useEffect(() => {
    const acknowledgements = new Map<string, {status:string; error_code?:string}>()
    const pending = new Set<string>()
    let inFlight = false
    const send = (client_event_id: string, result: {status:string; error_code?:string}) => frame.current?.contentWindow?.postMessage({event_type:'component.event.ack',payload:{client_event_id,...result}}, '*')
    const receive = async (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.data?.event_type !== 'component.event') return
      const payload = event.data.payload
      if (!payload || typeof payload.client_event_id !== 'string' || payload.client_event_id.length > 80) return
      const id = payload.client_event_id
      const cached = acknowledgements.get(id)
      if (cached) {send(id,cached);return}
      if (pending.has(id)) return
      let result: {status:string;error_code?:string}
      const activity = current.current.spec
      if (!activity.html || payload.type !== 'learning.action' || !activity.actions.some(a=>a.id===payload.action_id)) result={status:'rejected',error_code:'action_not_allowed'}
      else if (current.current.busy || inFlight) result={status:'rejected',error_code:'please_wait'}
      else {
        pending.add(id); inFlight=true
        try {
          const response = await current.current.onAction(payload.action_id) as Enrollment | undefined
          const attempt = response?.progress?.activity?.attempts?.at(-1)
          result = attempt?.outcome === 'blocked' ? {status:'rejected',error_code:'activity_action_unavailable'} : {status:'persisted'}
        }
        catch {result={status:'rejected',error_code:'action_not_persisted'}}
        finally {pending.delete(id);inFlight=false}
      }
      if (acknowledgements.size >= 200) acknowledgements.delete(acknowledgements.keys().next().value!)
      acknowledgements.set(id,result); send(id,result)
    }
    window.addEventListener('message',receive)
    return ()=>window.removeEventListener('message',receive)
  },[doc])
  useEffect(()=>{
    if (!loaded) return
    frame.current?.contentWindow?.postMessage({event_type:'renderer.state',payload:{state:{...state,busy,variables:spec.variables,actions:spec.actions},version:++version.current}},'*')
  },[state,busy,loaded,spec.actions,spec.variables])
  return <iframe ref={frame} style={{height}} className="learning-demo learning-scene" title={`${spec.title} · 互动小剧场`} srcDoc={doc} sandbox="allow-scripts" referrerPolicy="no-referrer" onLoad={()=>{
    frame.current?.contentWindow?.postMessage({event_type:'renderer.unlock',payload:{token:'learning-actions-only'}},'*')
    frame.current?.contentWindow?.postMessage({event_type:'renderer.state',payload:{state:{...state,busy,variables:spec.variables,actions:spec.actions},version:++version.current}},'*')
    setLoaded(true)
  }} />
}
