import { BufferAttribute, BufferGeometry, PerspectiveCamera, Points, Scene, ShaderMaterial, WebGLRenderer } from 'three'

// Positions repeat in the camera frustum, with projected size and speed tied to depth.
const vertexShader = `
  uniform float clock, drift, wind, density;
  uniform vec2 surface, cursor;
  uniform float wake;
  varying float alpha, angle, kind, blur;
  void main() {
    float seed = position.z;
    float size = fract(seed * 718.32);
    float depth = 1.5 + 10.0 * seed;
    float nearRatio = 1.5 / depth;
    float phase = seed * 61.0;
    float fall = clock * (0.075 + size * 0.085);
    float y = position.y - fall / depth;
    float x = position.x + (0.045 * sin(phase + clock * 0.32)) / (depth * surface.x / surface.y);
    vec2 uv = fract(vec2(x,y)) * 1.46 - 0.23;
    vec2 delta = (uv - cursor) * surface / min(surface.x,surface.y);
    float influence = wake * exp(-dot(delta,delta)*34.0);
    uv += (delta + vec2(-delta.y,delta.x)) * influence * 1.7;
    vec2 span = 2.0 * depth / vec2(projectionMatrix[0][0],projectionMatrix[1][1]);
    gl_Position = projectionMatrix * vec4((uv-0.5)*span,-depth,1.);
    float px = (0.65+(6.0+size*12.0)*nearRatio) * density;
    kind = step(0.81, fract(seed*227.0))*step(6.0,px/density);
    blur = smoothstep(.6,1.,nearRatio)*(1.-kind);
    angle = phase + clock*(size-0.5)*1.8;
    alpha = (0.52+0.4*size+0.08*sin(phase+clock*2.0))*(1.-0.6*blur);
    gl_PointSize = px * (1.0 + blur*1.3 + 0.45*kind);
  }
`
const fragmentShader = `
  varying float alpha, angle, kind, blur;
  void main() {
    vec2 p = (gl_PointCoord-0.5)*2.;
    float radius = length(p);
    float snow = 1.-smoothstep(0.36-0.35*blur,0.88,radius);
    if (kind > 0.5) {
      float a = mod(atan(p.y,p.x)+angle+0.523599,1.047198)-0.523599;
      vec2 q = radius * vec2(cos(a), abs(sin(a)));
      float arm = min(q.y, max(abs(q.x-q.y-.46)*.707, q.y-.23));
      snow = (1.-smoothstep(.028,.11,arm))*(1.-smoothstep(.8,.98,radius));
    }
    gl_FragColor = vec4(vec3(1.),snow*alpha);
  }
`

/** One draw call. The photo and the reading surface remain when WebGL is unavailable. */
export function startSnow(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('webgl2', { alpha: true, antialias: false, powerPreference: 'low-power' })
  if (!context) return
  const renderer = new WebGLRenderer({ canvas, context, alpha: true })
  const scene = new Scene()
  const camera = new PerspectiveCamera(50, 1, 0.1, 20)
  const geometry = new BufferGeometry()
  const maxCount = 3600
  const positions = new Float32Array(maxCount * 3)
  let seed = 173
  for (let i = 0; i < positions.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    positions[i] = seed / 4294967296
  }
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  const uniforms = {
    clock: { value: 0 }, drift: { value: 0 }, wind: { value: 0 }, density: { value: 1 },
    surface: { value: [1, 1] }, cursor: { value: [-1, -1] }, wake: { value: 0 },
  }
  const material = new ShaderMaterial({ vertexShader, fragmentShader, uniforms, transparent: true, depthTest: false, depthWrite: false })
  const flakes = new Points(geometry, material)
  flakes.frustumCulled = false
  scene.add(flakes)
  let visible = false, last = 0, previousX: number | undefined, impulse = 0
  const resize = () => {
    const width = canvas.clientWidth, height = canvas.clientHeight
    if (!width || !height) return
    camera.aspect = width / height
    camera.updateProjectionMatrix()
    const ratio = Math.min(devicePixelRatio, width < 600 ? 1.25 : 1.5, Math.sqrt(2400000 / (width * height)))
    renderer.setSize(Math.round(width * ratio), Math.round(height * ratio), false)
    geometry.setDrawRange(0, Math.min(maxCount, Math.max(540, Math.round(width * height / 395))))
    uniforms.surface.value = [width, height]
    uniforms.density.value = ratio * (width < 600 ? 0.78 : 1)
  }
  function blow(event: PointerEvent) {
    const bounds = canvas.getBoundingClientRect()
    const x = (event.clientX - bounds.left) / bounds.width
    const y = (bounds.bottom - event.clientY) / bounds.height
    if (x < 0 || x > 1 || y < 0 || y > 1) return
    const dx = event.type === 'pointerdown' || previousX === undefined ? 0 : x - previousX
    previousX = x
    impulse = Math.min(1.3, Math.max(-1.3, impulse + dx * 1.6))
    uniforms.cursor.value = [x, y]
    uniforms.wake.value = 1
  }
  function draw(now: number) {
    const dt = last ? Math.min((now - last)/1000, .08) : 0
    last = now
    uniforms.clock.value += dt
    uniforms.wind.value = 0
    uniforms.drift.value = 0
    impulse *= Math.exp(-dt*2.8)
    uniforms.wake.value *= Math.exp(-dt*3.3)
    renderer.render(scene, camera)
  }
  function sync() {
    last = 0
    renderer.setAnimationLoop(visible && !document.hidden && !context?.isContextLost() ? draw : null)
  }
  const size = new ResizeObserver(resize)
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting
    sync()
  })
  size.observe(canvas)
  visibility.observe(canvas)
  document.addEventListener('visibilitychange', sync)
  canvas.addEventListener('webglcontextlost', sync)
  canvas.addEventListener('webglcontextrestored', sync)
  window.addEventListener('pointermove', blow, { passive: true })
  window.addEventListener('pointerdown', blow, { passive: true })
  return () => {
    size.disconnect()
    visibility.disconnect()
    document.removeEventListener('visibilitychange', sync)
    canvas.removeEventListener('webglcontextlost', sync)
    canvas.removeEventListener('webglcontextrestored', sync)
    window.removeEventListener('pointermove', blow)
    window.removeEventListener('pointerdown', blow)
    renderer.setAnimationLoop(null)
    geometry.dispose()
    material.dispose()
    renderer.dispose()
  }
}
