// Only installed in host-generated executable srcDoc previews. The frame
// reports coordinates; it never names a host target or requests an action.
export const previewContextMenuShim = `<script>(function(){
  let enabled=false;
  addEventListener('message',function(event){
    if(event.source===parent && event.data?.kind==='preview.context-menu.enabled') enabled=event.data.enabled===true;
  });
  addEventListener('contextmenu',function(event){
    if(!enabled || !event.isTrusted || event.defaultPrevented || event.pointerType==='touch') return;
    const target=event.target;
    if(!(target instanceof Element)||target.closest('input,textarea,select,[contenteditable],[role="textbox"]') || !getSelection()?.isCollapsed) return;
    const rect=target.getBoundingClientRect();
    event.preventDefault();
    parent.postMessage({kind:'preview.context-menu',x:event.clientX||rect.left,y:event.clientY||rect.bottom},'*');
  });
})();</script>`;

export function previewContextMenuPoint(frame: HTMLIFrameElement, event: MessageEvent): { x: number; y: number } | undefined {
  if (!frame.isConnected || !frame.srcdoc || !frame.contentWindow || frame.contentWindow !== event.source || event.origin !== "null") return;
  const value = event.data;
  if (value?.kind !== "preview.context-menu" || !Number.isFinite(value.x) || !Number.isFinite(value.y)) return;
  if (value.x < 0 || value.y < 0 || value.x > frame.clientWidth || value.y > frame.clientHeight) return;
  const rect = frame.getBoundingClientRect();
  const x = rect.left + (frame.clientLeft + value.x) * rect.width / (frame.offsetWidth || rect.width || 1);
  const y = rect.top + (frame.clientTop + value.y) * rect.height / (frame.offsetHeight || rect.height || 1);
  if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return;
  return { x, y };
}
