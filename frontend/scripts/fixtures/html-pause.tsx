import { createRoot } from 'react-dom/client'
import { FullscreenPreview } from '@/components/chat/fullscreen-preview'
import { SandboxedHtmlFrame } from '@/components/resources/sandboxed-html-frame'
import '@/index.css'

const html = `<!doctype html><html><head><style>
body{padding:24px;background:#f6f8fa;color:#171717;font-family:system-ui}
svg{display:block;width:100%;height:180px;background:#d5ede4}
.css{width:36px;height:36px;background:#d64e58;animation:slide 2s linear infinite alternate}
@keyframes slide{to{transform:translateX(220px)}}
section{margin:18px 0}p{margin:8px 0}
</style></head><body>
<section><p>SVG / SMIL</p><svg id="scene" viewBox="0 0 400 180"><circle id="moving" cx="40" cy="70" r="20" fill="#267a64"><animate attributeName="cx" values="40;360;40" dur="2s" repeatCount="indefinite"/></circle><g id="wheel"><animateTransform attributeName="transform" type="rotate" from="0 200 130" to="360 200 130" dur="2s" repeatCount="indefinite"/><path d="M170 130h60m-30-30v60" stroke="#171717" stroke-width="5"/></g></svg></section>
<section><p>CSS</p><div class="css"></div></section>
<section><p>requestAnimationFrame: <output id="raf">0</output></p><p>setInterval: <output id="timer">0</output></p></section>
<svg id="author-paused" width="1" height="1"><circle r="1"><animate attributeName="r" values="1;2;1" dur="1s" repeatCount="indefinite"/></circle></svg>
<script>document.querySelector('#author-paused').pauseAnimations();var f=0,t=0;function tick(){document.querySelector('#raf').textContent=++f;requestAnimationFrame(tick)}requestAnimationFrame(tick);setInterval(function(){document.querySelector('#timer').textContent=++t},50);</script>
</body></html>`

createRoot(document.getElementById('root')!).render(
  <main style={{ maxWidth: 900, margin: '32px auto', padding: 16 }}>
    <h1 style={{ fontSize: 24, marginBottom: 20 }}>HTML</h1>
    <FullscreenPreview label="HTML pause regression">
      <SandboxedHtmlFrame html={html} title="HTML pause regression" className="w-full border-0" autoHeight initialHeight={600} />
    </FullscreenPreview>
  </main>,
)
