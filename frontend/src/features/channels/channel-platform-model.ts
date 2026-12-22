import * as THREE from "three";
import type { ChannelAvatarState } from "./channel-avatar-state";

type Platform = "wechat" | "feishu";
const { PI, cos, sin } = Math;

// A smooth satin finish. Broad highlights follow the turning surface, with
// a fine rim like the companion's coat. No projected or baked shadows.
function satin(color: string, sheen = 0.14) {
  return new THREE.ShaderMaterial({
    uniforms: {
      tint: { value: new THREE.Color(color) },
      sheen: { value: sheen },
    },
    vertexShader: `
      varying vec3 facing, local;
      void main() {
        facing = normalMatrix * normal;
        local = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      uniform vec3 tint;
      uniform float sheen;
      varying vec3 facing, local;
      float fiber(vec3 p) {
        p = fract(floor(p * 245.) * vec3(.1031,.1030,.0973));
        p += dot(p, p.yzx + 33.33);
        return fract((p.x + p.y) * p.z);
      }
      void main() {
        vec3 n = normalize(facing);
        float key = dot(n, normalize(vec3(-.60,.78,.44)));
        float edge = 1. - clamp(n.z,0.,1.);
        float rim = pow(edge, 4.);
        float glow = pow(max(dot(n, normalize(vec3(-.55,.24,.78))),0.), 16.);
        vec3 diffuse = mix(vec3(.34,.46,.64),vec3(1.08,1.08,1.05),smoothstep(-.54,.93,key));
        diffuse *= 1. - vec3(.40,.33,.22) * edge;
        // Fade the fine nap below its screen resolution to avoid shimmer.
        float detail = 1. - smoothstep(.009,.036,length(fwidth(local)));
        vec3 rgb = tint * diffuse * (1. + .085 * detail * (fiber(local) - .5));
        rgb += vec3(1.,.98,.93) * glow * sheen;
        rgb += rim * (.08 + .06 * max(n.y,0.)) * (vec3(.55,.76,1.) + tint);
        gl_FragColor = vec4(rgb, 1.);
        #include <colorspace_fragment>
      }`,
  });
}

// Build closed rings around an axis, sharing vertices at the seam and poles.
// Each surface is one smooth volume, including its front and back.
function form(
  around: number,
  rows: number,
  sample: (
    angle: number,
    latitude: number,
    row: number,
  ) => [number, number, number],
) {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let row = 0; row <= rows; row++) {
    const pole = row === 0 || row === rows;
    const start = positions.length / 3;
    for (let i = 0; i < (pole ? 1 : around); i++) {
      positions.push(
        ...sample((2 * PI * i) / around, PI * (row / rows - 0.5), row),
      );
    }
    if (row === 0) continue;
    for (let i = 0; i < around; i++) {
      const next = (i + 1) % around;
      const prev = start - around;
      if (row === 1) indices.push(0, start + next, start + i);
      else if (pole) indices.push(prev + i, prev + next, start);
      else
        indices.push(
          prev + i,
          prev + next,
          start + i,
          prev + next,
          start + next,
          start + i,
        );
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function cushion() {
  return form(72, 36, (angle, lat) => {
    const x = cos(angle),
      y = sin(angle);
    // Superellipse cross section with a rounded shoulder and a domed face.
    const r =
      (0.98 * cos(lat) * (1 + 0.27 * sin(lat) ** 2)) /
      (x ** 4 + y ** 4) ** 0.25;
    return [r * x, r * y, 0.35 * sin(lat)];
  });
}

function bubble(front: boolean) {
  return form(84, 30, (angle, lat) => {
    const x = cos(angle),
      y = sin(angle);
    const corner = (front ? 0.63 : -0.63) * x - 0.777 * y;
    const tail = 0.34 * Math.pow(Math.max(0, corner), 91) * cos(lat) ** 5;
    const r = cos(lat) * (1 + 0.15 * sin(lat) ** 2 + tail);
    return [0.55 * r * x, 0.45 * r * y, 0.215 * sin(lat)];
  });
}

type Point = [number, number];
function ribbon(
  start: Point,
  upper: Point[],
  end: Point,
  lower: Point[],
  thickness: number,
) {
  // Sample both edges by arc length. Varying the width and cross section
  // gives the wings a rolled profile even at the narrow tips.
  const edge = (points: Point[]) =>
    new THREE.CatmullRomCurve3(
      [start, ...points, end].map(
        ([x, y]) => new THREE.Vector3((x - 51) / 65, (48 - y) / 65, 0),
      ),
    );
  const top = edge(upper),
    bottom = edge(lower);
  const sections = 40;
  const bands = Array.from({ length: sections + 1 }, (_, i) => {
    const t = (1 - cos((PI * i) / sections)) / 2;
    const a = top.getPointAt(t),
      b = bottom.getPointAt(t);
    return {
      center: a.clone().lerp(b, 0.5),
      span: a.sub(b).multiplyScalar(0.5),
    };
  });
  return form(24, sections, (angle, _lat, row) => {
    const { center, span } = bands[row];
    const w = cos(angle) * (1 + 0.2 * sin(angle) ** 2);
    const depth = Math.min(1, span.length() * 8) * thickness * sin(angle);
    return [center.x + span.x * w, center.y + span.y * w, depth];
  });
}

export function createChannelPlatformModel(platform: Platform) {
  const root = new THREE.Group();
  const badge = new THREE.Group();
  const mark = new THREE.Group();
  root.add(badge);
  badge.add(mark);
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  function place(
    parent: THREE.Group,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    x: number,
    y: number,
    z: number,
  ) {
    const mesh = new THREE.Mesh(geometry, material);
    geometries.add(geometry);
    materials.add(material);
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }
  const green = platform === "wechat";
  place(
    badge,
    cushion(),
    satin(green ? "#0bd968" : "#edf4ff", 0.095),
    0,
    0,
    -0.22,
  );
  if (green) {
    const eye = new THREE.SphereGeometry(0.061, 20, 12);
    const ink = satin("#086440", 0.25);
    for (const front of [false, true]) {
      const chat = new THREE.Group();
      chat.position.set(
        front ? 0.3 : -0.165,
        front ? -0.13 : 0.2,
        front ? 0.38 : 0.15,
      );
      chat.scale.setScalar(front ? 0.79 : 0.99);
      mark.add(chat);
      place(
        chat,
        bubble(front),
        satin(front ? "#ffffff" : "#e5fff6", 0.075),
        0,
        0,
        0,
      );
      for (const side of [-1, 1]) {
        place(chat, eye, ink, side * 0.189, 0.085, 0.199).scale.z = 0.52;
      }
    }
  } else {
    // Three separate curved pieces form the blue-green bird.
    const wing = ribbon(
      [19, 11],
      [
        [23, 9],
        [56, 9],
        [66, 12],
        [73, 21],
      ],
      [77, 33],
      [
        [25, 19],
        [44, 43],
        [51, 52],
        [59, 49],
      ],
      0.095,
    );
    const body = ribbon(
      [6, 31],
      [
        [24, 46],
        [46, 56],
        [66, 58],
        [84, 49],
      ],
      [97, 34],
      [
        [6, 49],
        [6, 70],
        [10, 76],
        [35, 84],
        [56, 82],
        [77, 68],
      ],
      0.116,
    );
    const fold = ribbon(
      [41, 55],
      [
        [53, 48],
        [73, 33],
        [85, 30],
        [93, 31],
      ],
      [98, 33],
      [
        [49, 59],
        [64, 64],
        [75, 61],
        [88, 48],
      ],
      0.082,
    );
    place(mark, wing, satin("#00d2bc"), 0, 0, 0.15);
    place(mark, body, satin("#3776ff"), 0, 0, 0.185);
    place(mark, fold, satin("#1552c0", 0.09), 0, 0, 0.29);
  }

  let yaw = -0.2,
    pitch = 0.115,
    roll = -0.065,
    lift = 0;
  function animate(
    state: ChannelAvatarState,
    time: number,
    since: number,
    gazeX: number,
    gazeY: number,
    delta: number,
    reduced: boolean,
  ) {
    const damp = (value: number, target: number) =>
      reduced ? target : THREE.MathUtils.damp(value, target, 10, delta);
    const wave = (rate: number) => (reduced ? 0 : Math.sin(time * rate));
    const gesture = (rate: number) => (reduced ? 0 : Math.sin(since * rate));
    const hello = state === "greeting" || state === "celebrating";
    const busy = state === "thinking" || state === "working";
    const rest = state === "loafing";
    yaw = damp(
      yaw,
      -0.2 +
        gazeX * 0.28 +
        0.04 * wave(1.5) +
        (hello ? 0.26 * gesture(5) : busy ? 0.11 * wave(3) : 0),
    );
    pitch = damp(
      pitch,
      0.115 -
        gazeY * 0.13 +
        (state === "nodding" ? 0.16 * gesture(8) : rest ? 0.17 : 0),
    );
    roll = damp(
      roll,
      -0.065 +
        0.022 * wave(1.8) +
        (hello
          ? 0.11 * gesture(6)
          : state === "error"
            ? 0.08 * gesture(12)
            : rest
              ? -0.13
              : 0),
    );
    lift = damp(lift, 0.022 * wave(2) + (hello ? 0.05 * (1 - gesture(6)) : 0));
    badge.rotation.set(pitch, yaw, roll);
    badge.position.y = lift + 0.165;
    mark.position.y = busy ? 0.012 * wave(5) : 0;
  }
  return {
    root,
    animate,
    dispose() {
      geometries.forEach((geometry) => geometry.dispose());
      materials.forEach((value) => value.dispose());
    },
  };
}
