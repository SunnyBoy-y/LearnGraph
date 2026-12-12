// Orthographic book and concept graph. The static cover is a render of the same scene.
(() => {
  const canvas = document.querySelector('#book');
  const frame = canvas.parentElement;
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true, preserveDrawingBuffer: true });
  if (!context || !window.THREE) return;
  const T = window.THREE;
  const renderer = new T.WebGLRenderer({canvas, context, alpha:true, antialias:true});
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-4.34, 4.34, 3.5, -3.5, .1, 60);
  camera.position.z = 15;
  const book = new T.Group();
  const graph = new T.Group();
  scene.add(book, graph);
  book.position.y = -1.43;
  const {sin, cos, PI} = Math;

  function texture(draw, size=512) {
    const image = document.createElement('canvas');
    image.width = image.height = size;
    draw(image.getContext('2d'), size);
    const map = new T.CanvasTexture(image);
    map.colorSpace = T.SRGBColorSpace;
    map.anisotropy = 4;
    return map;
  }

  function mesh(group, geometry, material) {
    const object = new T.Mesh(geometry, material);
    group.add(object);
    return object;
  }

  // A soft contact shadow stays on the ground when the book tilts.
  const shadow = texture(ctx => {
    const gradient = ctx.createRadialGradient(256,256,0,256,256,256);
    gradient.addColorStop(0,'#164dad55');
    gradient.addColorStop(.52,'#427dee29');
    gradient.addColorStop(1,'#9acaff00');
    ctx.fillStyle = gradient;
    ctx.fillRect(0,0,512,512);
  });
  const ground = mesh(scene,new T.PlaneGeometry(7.2,1.52),new T.MeshBasicMaterial({map:shadow,transparent:true}));
  ground.position.set(.1,-2.55,-4);

  function paper(side) {
    return texture((ctx, size) => {
      const shade = ctx.createLinearGradient(0,0,size,0);
      shade.addColorStop(0,'#90a9d6');
      shade.addColorStop(.09,'#d6e4fc');
      shade.addColorStop(.32,'#f6fbff');
      shade.addColorStop(.58,'#ffffff');
      shade.addColorStop(1,'#e2efff');
      ctx.fillStyle = shade;
      ctx.fillRect(0,0,size,size);
      if (side < 0) {
        ctx.translate(size,0);
        ctx.scale(-1,1);
      }
      ctx.fillStyle = '#afc8f0';
      for (let line=0;line<14;line++) {
        const y = 110+line*58;
        const width = line%5 === 4 ? 434 : 708+40*sin(line*14);
        ctx.fillRect(148,y,width,line === 0 ? 17 : 8);
      }
    },1024);
  }

  // Each page fans out from the same gutter, with a tighter bend near the binding.
  for (const side of [-1,1]) {
    const print = paper(side);
    for (let layer=0;layer<=16;layer++) {
      const cover = layer <= 2;
      const level = Math.max(0,(layer-3)/13);
      const width = cover ? 2.96 : 2.84-.23*level**4;
      const depth = cover ? 1.83 : 1.74;
      const geometry = new T.PlaneGeometry(1,1,80,24);
      const points = geometry.attributes.position;
      const colors = [];
      for (let i=0;i<points.count;i++) {
        const u = points.getX(i)+.5;
        const z = -points.getY(i)*2;
        const corner = Math.max(0,Math.abs(z)-.9);
        const x = side*(width*u-7*corner*corner*u**24);
        const lift = (cover ? .17 : .23+.22*level+.36*level**5)*u;
        const curve = (.075 + .35*level**2)*sin(PI*u**.74);
        const y = (layer-3)*.024 + lift + curve;
        points.setXYZ(i,x,y,z*depth);
        const shade = .74+.26*sin(PI*u**.65);
        const color = cover ? new T.Color(['#123dab','#175cff','#579eff'][layer]) : new T.Color(layer%2 ? '#d4e5ff' : '#8eb3ee');
        if (layer === 16) color.set('#ffffff');
        else color.multiplyScalar(shade);
        colors.push(color.r,color.g,color.b);
      }
      geometry.setAttribute('color',new T.Float32BufferAttribute(colors,3));
      mesh(book,geometry,new T.MeshBasicMaterial({side:T.DoubleSide,vertexColors:true,map:layer===16 ? print : null}));
    }
  }

  // Studio reflections baked into matcaps keep the glass nodes cheap on mobile GPUs.
  function porcelain(stops) {
    const matcap = texture(ctx => {
      const gradient = ctx.createRadialGradient(162,102,4,256,256,255);
      stops.forEach((color,i)=>gradient.addColorStop([0,.24,.59,.79,.91,1][i],color));
      ctx.fillStyle = gradient;
      ctx.fillRect(0,0,512,512);
      ctx.fillStyle = '#ffffffc9';
      ctx.beginPath();
      ctx.ellipse(163,92,69,26,-.46,0,2*PI);
      ctx.fill();
      ctx.strokeStyle = '#ffffffad';
      ctx.lineWidth = 8;
      ctx.beginPath();
      ctx.arc(256,256,223,.23,1.31);
      ctx.stroke();
    });
    return new T.MeshMatcapMaterial({matcap});
  }
  const blue = porcelain(['#dcfaff','#6bbcff','#166bff','#003bd6','#1467f7','#c2f3ff']);
  const ice = porcelain(['#ffffff','#edfaff','#c6e3ff','#78aaf3','#bde5ff','#ffffff']);
  const teal = porcelain(['#faffff','#80fbee','#0bcaca','#0792af','#53e4da','#e7ffff']);
  const gold = porcelain(['#fffbe3','#ffdf78','#ffac20','#ff7918','#ffb826','#fff8df']);
  const wire = porcelain(['#ffffff','#eafaff','#96c1fc','#6195f9','#d3eeff','#ffffff']);
  const nodes = [
    [0,1.02,.15,.47,blue], [-1.38,2.02,-.2,.28,ice], [-2.37,1.02,.34,.21,blue],
    [-1.44,.1,.7,.32,teal], [.38,2.62,-.25,.22,blue], [1.5,1.91,.3,.34,gold],
    [2.56,.83,-.37,.25,ice], [1.49,.01,.52,.31,blue], [.16,-.5,1,.16,ice],
    [-.51,1.85,-1.36,.14,teal], [1.13,.68,-1.4,.16,ice], [-.88,.66,-1.7,.13,ice],
  ];
  const sphere = new T.SphereGeometry(1,48,32);
  const centers = nodes.map(([x,y,z,radius,material]) => {
    const node = mesh(graph,sphere,material);
    node.position.set(x,y,z);
    node.scale.setScalar(radius);
    return node.position;
  });
  const up = new T.Vector3(0,1,0);
  const edges = [[0,1],[0,2],[0,3],[0,4],[0,5],[0,7],[0,8],[1,2],[1,4],[2,3],[3,8],[4,5],[5,6],[6,7],[5,7],[7,8],[1,9],[9,10],[10,6],[10,11],[11,3],[11,9]];
  for (const [a,b] of edges) {
    const vector = centers[b].clone().sub(centers[a]);
    const radius = b>8 || a>8 ? .01 : .024;
    const link = mesh(graph,new T.CylinderGeometry(radius,radius,vector.length(),12),wire);
    link.position.lerpVectors(centers[a],centers[b],.5);
    link.quaternion.setFromUnitVectors(up,vector.normalize());
  }

  for (const angle of [.35,-.25]) {
    const points = Array.from({length:181},(_,i) => {
      const t = i*PI/90;
      return new T.Vector3(3.63*cos(t),1.29*sin(t),2.65*sin(t));
    });
    const orbit = new T.Line(new T.BufferGeometry().setFromPoints(points),new T.LineDashedMaterial({color:0x86b4ff,dashSize:.055,gapSize:.055}));
    orbit.rotation.z = angle;
    orbit.position.y = .67;
    orbit.computeLineDistances();
    graph.add(orbit);
    for (const index of [12,83,103,165]) {
      const marker = mesh(orbit,sphere,index===83 ? blue : ice);
      marker.position.copy(points[index]);
      marker.scale.setScalar(index===83 ? .085 : .063);
    }
  }

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const english = document.documentElement.lang==='en';
  const motion = document.querySelector('#motion');
  const rotate = document.querySelector('#rotate');
  let playing = !reduced.matches;
  let visible = false, animation = 0, last = 0, time = 0, yaw = 0, drag;

  function render() {
    graph.rotation.y = yaw + .15*sin(time*.65);
    graph.position.y = .058*sin(time*1.2);
    book.rotation.set(.5,-.29+.12*sin(yaw)+.03*sin(time*.65),0,'XYZ');
    renderer.render(scene,camera);
  }
  function tick(now) {
    animation = requestAnimationFrame(tick);
    if (now-last < 32) return;
    time += Math.min(60,now-last)/1000;
    last = now;
    render();
  }
  function refresh() {
    cancelAnimationFrame(animation);
    if (visible && playing && !drag && !document.hidden) animation = requestAnimationFrame(tick);
    const label = english ? (playing ? 'Pause' : 'Play') : (playing ? '暂停动画' : '播放动画');
    motion.title = label;
    motion.setAttribute('aria-label',label);
    motion.classList.toggle('playing',playing);
  }
  function resize() {
    const width = Math.min(1536,Math.round(canvas.clientWidth*2));
    renderer.setSize(width,Math.round(width/1.24),false);
    render();
  }
  rotate.title = english ? 'Rotate graph' : '旋转图谱';
  rotate.setAttribute('aria-label',rotate.title);
  rotate.onclick = () => { yaw += PI/6; render(); };
  motion.onclick = () => { playing = !playing; refresh(); };
  reduced.onchange = () => { playing = !reduced.matches; refresh(); };
  canvas.onpointerdown = event => {
    canvas.setPointerCapture(event.pointerId);
    drag = {start:event.clientX, yaw};
    refresh();
  };
  canvas.onpointermove = event => {
    if (!drag) return;
    yaw = drag.yaw+(event.clientX-drag.start)*5/canvas.clientWidth;
    render();
  };
  canvas.onlostpointercapture = () => { drag = null; refresh(); };
  document.addEventListener('visibilitychange',refresh);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; refresh(); }).observe(canvas);
  new ResizeObserver(resize).observe(canvas);
  function display(live) {
    frame.classList.toggle('live',live);
    frame.querySelector('.controls').hidden = !live;
  }
  canvas.addEventListener('webglcontextlost',()=>display(false));
  canvas.addEventListener('webglcontextrestored',()=>{ resize(); display(true); });
  resize();
  display(true);
})();
