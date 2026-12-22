import * as THREE from "three";
import type {
  ChannelAvatarKind,
  ChannelAvatarState,
} from "./channel-avatar-state";
import { createCapybara } from "./capybara";
import { createChannelPlatformModel } from "./channel-platform-model";

export interface ChannelAvatarScene {
  setState: (state: ChannelAvatarState, nonce?: number) => void;
  lookAt: (x: number, y: number) => void;
  dispose: () => void;
}

export function createChannelAvatarScene(
  host: HTMLElement,
  kind: ChannelAvatarKind = "companion",
): ChannelAvatarScene {
  const renderer = new THREE.WebGLRenderer({
    alpha: true,
    antialias: true,
    powerPreference: "low-power",
    preserveDrawingBuffer: true,
  });
  // Supersample this one small character so the eyes, muzzle and paws
  // stay legible even on a display with a device pixel ratio of one.
  renderer.setPixelRatio(2);
  renderer.setClearColor(0, 0);
  const canvas = renderer.domElement;
  canvas.setAttribute("aria-hidden", "true");
  canvas.dataset.renderer = "three-webgl";
  canvas.dataset.model = kind;
  host.appendChild(canvas);
  const scene = new THREE.Scene();
  const model =
    kind === "companion" ? createCapybara() : createChannelPlatformModel(kind);
  scene.add(model.root);
  if (kind === "companion") {
    const key = new THREE.DirectionalLight(0xfff5dd, 1.5);
    key.position.set(-3, 5, 4);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x9f7759, 1.5), key);
  }
  const camera = new THREE.OrthographicCamera(-2, 2, 1.25, -1.25, 0.1, 20);
  camera.position.set(0, 0.18, 6);
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let state: ChannelAvatarState = "idle";
  let nonce = 0,
    frame = 0,
    last = 0,
    elapsed = 0,
    started = 0;
  let visible = true,
    disposed = false,
    gazeX = 0,
    gazeY = 0;

  function draw(now: number) {
    frame = 0;
    if (disposed || !visible || document.hidden) return;
    const delta = last ? Math.min((now - last) / 1000, 0.06) : 1 / 60;
    last = now;
    if (!motion.matches) elapsed += delta;
    model.animate(
      state,
      elapsed,
      elapsed - started,
      gazeX,
      gazeY,
      delta,
      motion.matches,
    );
    renderer.render(scene, camera);
    if (!canvas.dataset.ready) canvas.dataset.ready = "true";
    if (!motion.matches) requestFrame();
  }
  function requestFrame() {
    if (!disposed && visible && !document.hidden && !frame)
      frame = requestAnimationFrame(draw);
  }
  function pause() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    last = 0;
  }
  function visibility() {
    if (document.hidden || !visible) pause();
    else requestFrame();
  }
  function resize() {
    const width = host.clientWidth,
      height = host.clientHeight;
    if (!width || !height) return;
    camera.left = -(camera.top * width) / height;
    camera.right = -camera.left;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    requestFrame();
  }
  const intersection = new IntersectionObserver((entries) => {
    visible = entries[0]?.isIntersecting ?? true;
    visibility();
  });
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  intersection.observe(host);
  document.addEventListener("visibilitychange", visibility);
  motion.addEventListener("change", requestFrame);
  resize();

  return {
    setState(next, nextNonce = 0) {
      if (state === next && nonce === nextNonce) return;
      state = next;
      nonce = nextNonce;
      started = elapsed;
      requestFrame();
    },
    lookAt(x, y) {
      gazeX = THREE.MathUtils.clamp(x, -1, 1);
      gazeY = THREE.MathUtils.clamp(y, -1, 1);
      requestFrame();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      pause();
      observer.disconnect();
      intersection.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      motion.removeEventListener("change", requestFrame);
      model.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
