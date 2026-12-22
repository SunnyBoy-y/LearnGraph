import * as THREE from "three";
import type { ChannelAvatarState } from "./channel-avatar-state";

// A palm-sized capybara. All coordinates are in head radii, +Z towards the viewer.
// Keep the eyes, lids, paws, ears and fruit on separate pivots for posing.
type Point = [number, number, number];
type Node = THREE.Object3D;

function group(parent: Node, x = 0, y = 0, z = 0) {
  const node = new THREE.Group();
  parent.add(node);
  node.position.set(x, y, z);
  return node;
}

// Start from an ellipsoid. Flatten the broad faces and keep a little extra
// volume below the cheekbones, without the sharp poles of a box bevel.
function pebble(rounding: number, taper = 0, segments = 28) {
  const shape = new THREE.SphereGeometry(
    1,
    segments,
    Math.floor(segments * 0.7),
  );
  const vertices = shape.getAttribute("position");
  const bulge = (v: number) => v * (1 + rounding * (1 - v * v));
  for (let i = 0; i < vertices.count; i++) {
    const x = vertices.getX(i),
      y = vertices.getY(i),
      z = vertices.getZ(i);
    vertices.setXYZ(i, bulge(x) * (1 - y * taper), bulge(y), bulge(z));
  }
  shape.computeVertexNormals();
  return shape;
}

function coat(
  geometry: THREE.BufferGeometry,
  color: string,
  shade?: (p: THREE.Vector3, c: THREE.Color) => void,
) {
  const position = geometry.getAttribute("position");
  const colors = new THREE.BufferAttribute(
    new Float32Array(position.count * 3),
    3,
  );
  const p = new THREE.Vector3();
  const base = new THREE.Color(color);
  const c = new THREE.Color();
  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i);
    c.copy(base);
    shade?.(p, c);
    colors.setXYZ(i, c.r, c.g, c.b);
  }
  geometry.setAttribute("color", colors);
  return geometry;
}

// Soft warm key, a cool edge light and a fine, object-space nap. No texture
// downloads or shadow maps; the same shader also lights the tiny portrait.
function velvet() {
  return new THREE.ShaderMaterial({
    vertexColors: true,
    vertexShader: `
      varying vec3 furColor, local, facing;
      void main() {
        furColor = color;
        local = position;
        facing = normalMatrix * normal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
      }`,
    fragmentShader: `
      varying vec3 furColor, local, facing;
      float grain(vec3 p) {
        p = fract(p * vec3(.1031,.1030,.0973));
        p += dot(p, p.yzx + 33.33);
        return fract((p.x + p.y) * p.z);
      }
      void main() {
        vec3 n = normalize(facing);
        float key = dot(n, vec3(-.45,.68,.58));
        float edge = pow(1. - clamp(n.z, 0., 1.), 2.2);
        vec3 light = mix(vec3(.37,.22,.19),vec3(1.2,1.16,1.12),smoothstep(-.54, 1.12, key));
        float detail = 1. - smoothstep(.012, .048, length(fwidth(local)));
        float fleck = (grain(floor(local * vec3(192., 143., 192.))) - .5) * detail;
        vec3 rgb = furColor * light * (1. + .16 * fleck);
        // Diffuse rim and broad sheen across the dome of the head.
        rgb += edge * (.20 + .15 * n.y) * (furColor + vec3(.24, .15, .12));
        rgb += vec3(.10,.074,.048) * pow(max(0.,dot(n, vec3(-.36,.61,.705))), 9.);
        gl_FragColor = vec4(rgb, 1.);
        #include <colorspace_fragment>
      }`,
  });
}

export function createCapybara() {
  const root = new THREE.Group();
  const head = group(root);
  const plush = velvet();
  const ball = new THREE.SphereGeometry(1, 24, 16);
  const dark = new THREE.MeshBasicMaterial({ color: 0x3b211c });
  const shine = new THREE.MeshBasicMaterial({ color: 0xfffbee });
  const cocoa = new THREE.MeshPhongMaterial({
    color: 0x321e19,
    specular: 0x4d352e,
    shininess: 24,
  });

  function part(
    parent: Node,
    shape: THREE.BufferGeometry,
    at: Point,
    size: Point,
    material: THREE.Material = plush,
  ) {
    const mesh = new THREE.Mesh(shape, material);
    parent.add(mesh);
    mesh.position.set(...at);
    mesh.scale.set(...size);
    return mesh;
  }

  function line(parent: Node, points: Point[], radius: number) {
    const curve = new THREE.CatmullRomCurve3(
      points.map((p) => new THREE.Vector3(...p)),
    );
    return part(
      parent,
      new THREE.TubeGeometry(curve, 14, radius, 6, false),
      [0, 0, 0],
      [1, 1, 1],
      dark,
    );
  }

  // Paint contact shadows and blush onto the surface, so they follow the
  // rounded face when it turns. The tiny crescent eyes sit above the snout.
  const blush = new THREE.Color("#f78d79");
  const chin = new THREE.Color("#ffce91");
  const skull = coat(pebble(0.147, 0.115, 84), "#ce874e", (p, c) => {
    if (p.z < 0) return;
    const x = Math.abs(p.x);
    const spot = (u: number, v: number, w: number, h: number) =>
      Math.exp(-(((x - u) / w) ** 2 + ((p.y - v) / h) ** 2));
    c.lerp(chin, 0.45 * spot(0, -0.76, 0.95, 0.46));
    c.lerp(blush, 0.94 * spot(0.68, -0.26, 0.18, 0.15));
    c.multiplyScalar(
      1 -
        0.69 * spot(0, -0.47, 0.505, 0.5) -
        0.38 * spot(0.55, -0.02, 0.14, 0.15) -
        0.44 * spot(0, 0.961, 0.23, 0.09) -
        0.34 * spot(0.53, -0.89, 0.22, 0.18),
    );
  });
  part(head, skull, [0, 0, 0], [1.08, 0.795, 0.82]);
  part(
    root,
    coat(pebble(0.1), "#c58044"),
    [0, -0.995, -0.1],
    [0.81, 0.57, 0.68],
  );
  part(
    root,
    coat(pebble(0.05), "#ffcf91", (p, c) =>
      c.multiplyScalar(1 - 0.5 * Math.max(0, p.y)),
    ),
    [0, -1.14, 0.34],
    [0.54, 0.55, 0.33],
  );

  const muzzle = group(head, 0, -0.247, 0.727);
  const cream = new THREE.Color("#ffdeab");
  part(
    muzzle,
    coat(pebble(0.2, -0.045, 50), "#df995a", (p, c) => {
      c.lerp(cream, Math.min(0.93, 0.71 - 0.45 * p.y));
      c.multiplyScalar(
        1 - 0.5 * Math.exp(-((p.x / 0.58) ** 2 + ((p.y - 0.19) / 0.45) ** 2)),
      );
    }),
    [0, 0, 0],
    [0.514, 0.365, 0.326],
  );
  const nose = group(muzzle, 0, 0.119, 0.295);
  part(nose, coat(pebble(0.17), "#703d2c"), [0, 0, 0], [0.286, 0.134, 0.12]);
  line(
    muzzle,
    [
      [0, 0.028, 0.336],
      [0, -0.055, 0.331],
      [0, -0.08, 0.328],
    ],
    0.018,
  );
  const mouth = group(muzzle, 0, -0.08, 0.328);
  line(
    mouth,
    [
      [-0.149, 0.003, -0.012],
      [-0.096, -0.028, -0.007],
      [-0.046, -0.025, -0.004],
      [0, 0, 0],
      [0.046, -0.025, -0.004],
      [0.096, -0.028, -0.007],
      [0.149, 0.003, -0.012],
    ],
    0.018,
  );

  const earFur = coat(pebble(0.04), "#995632");
  const earPink = coat(pebble(0), "#582f27");
  const pawFur = coat(pebble(0.13, -0.08), "#b46a39");
  const nail = coat(pebble(0.05), "#82482b");
  const glint = new THREE.MeshBasicMaterial({ color: 0xb87957 });
  const sides = [-1, 1].map((sign) => {
    const ear = group(head, sign * 0.68, 0.54, -0.045);
    part(ear, earFur, [0, 0.089, 0], [0.19, 0.232, 0.15]);
    part(ear, earPink, [0, 0.112, 0.065], [0.126, 0.143, 0.096]);
    ear.rotation.y = sign * 0.22;

    const eye = group(head, sign * 0.583, 0.016, 0.727);
    eye.rotation.y = sign * 0.36;
    const pupil = group(eye);
    part(pupil, ball, [0, 0, 0], [0.1, 0.119, 0.075], cocoa);
    part(pupil, ball, [-0.021, 0.041, 0.067], [0.028, 0.028, 0.013], shine);
    part(pupil, ball, [0.029, -0.059, 0.058], [0.023, 0.013, 0.01], glint);
    const lid = group(eye, 0, 0, 0.022);
    line(
      lid,
      [
        [-0.101, 0.022, 0],
        [-0.025, -0.018, 0.021],
        [0.018, -0.018, 0.021],
        [0.101, 0.022, 0],
      ],
      0.023,
    );
    const nostril = part(
      nose,
      ball,
      [sign * 0.125, 0.011, 0.102],
      [0.052, 0.032, 0.02],
      dark,
    );
    nostril.rotation.z = sign * -0.37;

    // The forepaws rest on the lower edge of the droplet. Each one has
    // its own pivot, so it can wave, drum, or tuck up beneath the chin.
    const paw = group(root);
    part(paw, pawFur, [0, 0, 0], [0.216, 0.178, 0.201]);
    for (const toe of [-1, 0, 1]) {
      part(
        paw,
        nail,
        [toe * 0.087, -0.066, 0.166 - Math.abs(toe) * 0.012],
        [0.024, 0.055, 0.026],
      );
    }
    return { sign, ear, pupil, lid, paw };
  });

  const fruit = group(head, -0.064, 0.76, 0.027);
  const orange = coat(pebble(0.025, 0, 40), "#ff8413", (p, c) => {
    c.multiplyScalar(
      1 - 0.34 * Math.exp(-(((1 - p.y) / 0.07) ** 2)) - 0.12 * (1 - p.y),
    );
  });
  part(fruit, orange, [0, 0.164, 0], [0.271, 0.212, 0.243]);
  part(
    fruit,
    coat(pebble(0), "#588538"),
    [0, 0.375, 0.005],
    [0.038, 0.06, 0.033],
  ).rotation.z = -0.32;
  const leaf = part(
    fruit,
    coat(pebble(-0.13), "#75ac48"),
    [0.141, 0.446, 0.007],
    [0.165, 0.073, 0.054],
  );
  leaf.rotation.z = 0.39;
  leaf.rotation.x = -0.25;

  // Animate the parts in local space. A damped transition keeps gestures
  // interruptible by a new assistant state without snapping to the rest pose.
  const pose = {
    yaw: 0,
    pitch: 0,
    roll: 0,
    lift: 0,
    sleep: 0,
    happy: 0,
    wave: 0,
    tap: 0,
    ponder: 0,
  };
  function animate(
    state: ChannelAvatarState,
    time: number,
    since: number,
    gazeX: number,
    gazeY: number,
    dt: number,
    reduced: boolean,
  ) {
    const smooth = (from: number, to: number, speed = 10) =>
      reduced ? to : THREE.MathUtils.damp(from, to, speed, dt);
    const cycle = (hz: number) => (reduced ? 0 : Math.sin(time * hz));
    const gesture = (hz: number) => (reduced ? 0 : Math.sin(since * hz));
    const nap = state === "loafing";
    const ponder = state === "thinking";
    const happy = state === "celebrating";
    const wave = state === "greeting";
    const busy = state === "working";
    const nod = state === "nodding";
    const ask = state === "waiting";
    const oops = state === "error";
    const glance = nap ? 0 : ponder ? 0.35 : 1;
    const tilt = nap
      ? -0.19
      : ponder
        ? 0.21
        : wave
          ? 0.11
          : ask
            ? -0.2
            : oops
              ? -0.08
              : 0;
    const bounce = happy ? 0.068 * (1 - gesture(8)) : wave ? 0.04 : 0;

    pose.yaw = smooth(
      pose.yaw,
      0.085 +
        gazeX * 0.3 * glance +
        0.048 * cycle(1.3) +
        (oops
          ? 0.25 * gesture(10) * Math.exp(-since * 1.4)
          : ponder
            ? -0.2
            : 0),
    );
    pose.pitch = smooth(
      pose.pitch,
      -gazeY * 0.126 * glance +
        (nod
          ? 0.16 * (gesture(9) + 0.25)
          : nap
            ? 0.14
            : ponder
              ? -0.15
              : busy
                ? 0.09
                : ask
                  ? -0.06
                  : 0.015 * cycle(2)),
    );
    pose.roll = smooth(
      pose.roll,
      tilt + 0.025 * cycle(1.65) + (busy ? gesture(7) * 0.052 : 0),
    );
    pose.lift = smooth(
      pose.lift,
      (nap ? -0.145 : busy ? -0.04 : 0) +
        bounce +
        cycle(nap ? 1.66 : 2.2) * 0.026,
    );
    pose.sleep = smooth(pose.sleep, nap ? 1 : 0);
    pose.happy = smooth(pose.happy, happy ? 1 : 0);
    pose.wave = smooth(pose.wave, wave ? 1 : 0);
    pose.tap = smooth(pose.tap, busy ? 1 : 0);
    pose.ponder = smooth(pose.ponder, ponder ? 1 : 0);
    head.position.y = pose.lift;
    head.rotation.set(pose.pitch, pose.yaw, pose.roll, "YXZ");
    head.scale.y = 1 - 0.045 * pose.sleep + 0.012 * cycle(2.2);
    fruit.rotation.z =
      -0.05 +
      0.05 * cycle(2.5) -
      0.46 * pose.roll +
      pose.wave * gesture(9) * 0.09;
    leaf.rotation.z = 0.42 + 0.08 * cycle(3.3);
    mouth.scale.x = 1 + 0.26 * pose.happy;
    mouth.scale.y = 1 + 0.45 * pose.happy;
    nose.scale.y = 1 + 0.03 * cycle(3.4);
    const blink = reduced
      ? 0
      : Math.max(0, 1 - Math.abs((time % 4.64) - 3.9) / 0.13);
    for (const { sign, ear, pupil, lid, paw } of sides) {
      const twitch = reduced
        ? 0
        : Math.max(0, 1 - Math.abs(((time + sign * 0.12) % 6) - 2.2) / 0.18);
      ear.rotation.z =
        -sign * (0.43 + 0.17 * twitch + 0.19 * pose.sleep - 0.16 * pose.happy);
      const close = Math.max(pose.sleep, pose.happy, blink);
      pupil.visible = close < 0.82;
      pupil.position.set(
        0.03 * gazeX * glance - 0.014 * pose.ponder,
        0.02 * gazeY * glance + 0.027 * pose.ponder,
        0,
      );
      pupil.scale.y = (1 - close) * (ask ? 1.18 : 1);
      lid.visible = close >= 0.82;
      lid.scale.y = pose.happy > 0.5 ? -1 : 1;
      const waving = sign > 0 ? pose.wave : 0;
      const tapping = pose.tap * (0.5 + 0.5 * gesture(10) * sign);
      const thinking = sign > 0 ? pose.ponder : 0;
      paw.position.set(
        sign *
          (0.57 +
            0.46 * waving +
            0.07 * waving * gesture(11) -
            0.17 * thinking +
            0.19 * pose.happy),
        -0.799 +
          0.59 * waving +
          0.14 * tapping +
          0.32 * thinking +
          0.33 * pose.happy +
          0.017 * cycle(2.2),
        0.824 + 0.115 * thinking,
      );
      paw.rotation.z =
        -sign * (0.12 + 0.46 * waving * gesture(11) + 0.22 * thinking);
    }
  }
  function dispose() {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    root.traverse((object) => {
      if (object instanceof THREE.Mesh) {
        geometries.add(object.geometry);
        materials.add(object.material);
      }
    });
    geometries.forEach((item) => item.dispose());
    materials.forEach((item) => item.dispose());
  }
  return { root, animate, dispose };
}
