// An orthographic paper sculpture. Keep the projection in CSS-independent units
// so that dragging, keyboard controls and the static reduced-motion pose agree.
(() => {
  const canvas = document.querySelector('#book');
  const ctx = canvas.getContext('2d');
  const pause = document.querySelector('#motion');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const { sin, cos, PI } = Math;
  let yaw = -.32, tilt = .54, angle, pitch, t = 0, drag, visible = false;
  let playing = !reduce.matches, frame = 0, last = 0;
  const project = (x,y,z) => {
    const depth = x*sin(angle)+z*cos(angle);
    return [380+x*cos(angle)-z*sin(angle), 435-y*cos(pitch)+depth*sin(pitch), depth*cos(pitch)+y*sin(pitch)];
  };
  const stops = (g, colors) => {
    colors.forEach((c,i) => g.addColorStop(i/(colors.length-1),c));
    return g;
  };
  function glow(x,y,r,color,ratio=1) {
    ctx.save(); ctx.translate(x,y); ctx.scale(1,ratio);
    ctx.fillStyle = stops(ctx.createRadialGradient(0,0,0,0,0,r),[color,color.slice(0,7)+'00']);
    ctx.fillRect(-r,-r,2*r,2*r); ctx.restore();
  }
  function star(x,y,r,color) {
    ctx.beginPath(); ctx.moveTo(x,y-r);
    for(let i=0;i<4;i++) {
      const a=PI*i/2;
      ctx.quadraticCurveTo(x+(sin(a)+cos(a))*.16*r,y+(sin(a)-cos(a))*.16*r,x+cos(a)*r,y+sin(a)*r);
    }
    ctx.fillStyle=color; ctx.fill();
  }
  function sphere([x,y],r,palette) {
    const colors = [
      ['#e9fdff','#9cbfff','#485cff','#3038cc','#92aeff'],
      ['#fffaff','#ddc8ff','#ac88ff','#7851e4','#d6c7ff'],
      ['#ffffff','#bafaff','#60d7fa','#168edb','#92ecff'],
      ['#ffffff','#ffffff','#deeaff','#97aff7','#eef9ff']
    ][palette];
    glow(x,y+3,r*1.6,'#4a58fa44');
    ctx.beginPath();ctx.arc(x,y,r,0,PI*2);
    ctx.fillStyle=stops(ctx.createRadialGradient(x-r*.34,y-r*.52,0,x,y,r),colors);ctx.fill();
    ctx.lineWidth=1.3;ctx.strokeStyle='#ffffffbd';ctx.stroke();
    ctx.beginPath();ctx.ellipse(x-r*.35,y-r*.6,r*.31,r*.115,-.45,0,2*PI);
    ctx.fillStyle='#ffffffab';ctx.fill();
    ctx.beginPath();ctx.arc(x,y,r*.9,.04,1.17);ctx.strokeStyle='#cffcffab';ctx.stroke();
  }
  function leaf(side,layer) {
    const cover = layer<0;
    const w=cover?241:232-layer*2.2, d=cover?164:154;
    const base=layer*2.85-19;
    const point = (u,z) => project(w*u*side,base+(cover?10:8+layer*2.6)*u,z*d);
    const bend = (u,z) => project(w*u*side,base+(cover?8:layer*5.8+16),z*d);
    const a=point(0,-1), b=point(1,-1), c=point(1,1), e=point(0,1);
    const path=new Path2D();path.moveTo(...a.slice(0,2));
    const curve=(q,p,r)=>path.bezierCurveTo(q[0],q[1],p[0],p[1],r[0],r[1]);
    curve(bend(.23,-1),bend(.56,-1),b);
    path.lineTo(c[0],c[1]);curve(bend(.56,1),bend(.23,1),e);path.closePath();
    const g=ctx.createLinearGradient((a[0]+e[0])/2,(a[1]+e[1])/2,(b[0]+c[0])/2,(b[1]+c[1])/2);
    ctx.fillStyle=stops(g,cover?['#3534bd','#5e74ff','#3341d7']:layer===9?
      ['#bed0fe','#f5faff','#ffffff','#f7faff','#dfebff']:['#889df6','#e9efff','#ffffff','#aec5ff']);
    ctx.strokeStyle=cover?'#3332ac':layer===9?'white':'#92acf0';
    ctx.lineJoin='round';ctx.lineWidth=cover?8:layer===9?2:1;ctx.stroke(path);ctx.fill(path);
    if(layer!==9)return;
    // Fine typeset lines on the curved surface follow the page's cubic profile.
    const onPage=(u,z)=>{
      const v=1-u;
      return project(w*side*(.69*u*v*v+1.68*u*u*v+u**3),base+3*u*v*(layer*5.8+16)+(8+layer*2.6)*u**3,d*z);
    };
    for(let i=0;i<12;i++) {
      ctx.beginPath();const len=i===0?.61:i%5===4?.66:.87;
      for(let u=.15;u<len;u+=.025){const p=onPage(side<0?1-u:u,-.71+i*.121);ctx.lineTo(p[0],p[1]);}
      ctx.strokeStyle=i===0?'#8ea5fc70':'#8ea5fc38';ctx.lineCap='round';ctx.lineWidth=i===0?5:2.2;ctx.stroke();
    }
  }
  // x, height, depth, radius, material. The graph sprouts from the spine.
  const nodes = [[0,240,0,55,0],[-147,278,45,29,1],[129,309,-34,32,2],[-70,369,-56,20,3],
    [-234,191,-27,17,2],[204,211,51,22,0],[-106,151,15,19,3],[99,145,66,26,1],
    [228,333,-92,13,1],[-210,365,0,10,0],[54,385,40,12,0],[-283,276,19,9,3],[276,166,9,11,2]];
  const edges = [[0,1],[0,2],[0,3],[0,6],[0,7],[0,5],[1,3],[1,4],[1,6],[1,9],[1,11],[2,5],[2,8],[2,10],[3,10],[4,6],[5,7],[5,12]];
  function draw(){
    angle=yaw+.046*sin(t*.7);pitch=tilt+.014*sin(t*.85);
    ctx.clearRect(0,0,760,640);
    glow(395,532,318,'#3552cb66',.29); glow(380,543,248,'#5065e080',.24);
    ctx.save();ctx.translate(380,286);ctx.rotate(-.38);
    for(const r of [345,368]){
      ctx.beginPath();ctx.ellipse(0,0,r,142,0,0,2*PI);ctx.setLineDash(r===345?[]:[2,7]);
      ctx.strokeStyle=r===345?'#7483f449':'#738bff92';ctx.lineWidth=1.1;ctx.stroke();
    }ctx.restore();
    for(let i=0;i<34;i++){
      const x=378+sin(i*19)*322,y=248+cos(i*5)*207;
      star(x,y, (i%4?2:8)*(1+.22*sin(t+i)),i%3?'#ffffff':'#7186ff');
    }
    const side=angle>0?-1:1;
    for(let i=-1;i<10;i++){leaf(side,i);leaf(-side,i);}
    const points=nodes.map(([x,y,z],i)=>project(x,y+sin(t*1.22+i*1.5)*(i?7:10),z));
    const [x,y]=points[0];glow(380,414,134,'#5785ff96',.31);
    const beam=ctx.createLinearGradient(0,y,0,424);beam.addColorStop(0,'#ffffff0a');beam.addColorStop(1,'#ffffffdf');
    ctx.fillStyle=beam;ctx.beginPath();ctx.moveTo(x-85,y);ctx.lineTo(x+85,y);ctx.lineTo(382,423);ctx.fill();
    for(const [i,j] of edges){
      const [a,b]=points[i], [c,d]=points[j];ctx.beginPath();ctx.moveTo(a,b);ctx.lineTo(c,d);
      ctx.strokeStyle='#ffffffce';ctx.lineWidth=4;ctx.stroke();ctx.strokeStyle='#768effac';ctx.lineWidth=1.8;ctx.stroke();
      const u=(t*.22+i*.53+j*.21)%1;
      glow(a+(c-a)*u,b+(d-b)*u,6,'#ffffff');
    }
    glow(x,y,120,'#649bffb0');
    points.map((p,i)=>i).sort((i,j)=>points[i][2]-points[j][2]).forEach(i=>{
      sphere(points[i],nodes[i][3],nodes[i][4]);
      if(!i){star(x-2,y+2,27,'white');star(x+20,y-16,8,'white');}
    });
    star(113,316+sin(t)*6,14,'#ffffff'); star(628,135+cos(t)*6,10,'#606eff');
  }
  function tick(now){
    if(now-last>=32){t+=Math.min((now-last)/1000,.07);last=now;draw();}
    frame=requestAnimationFrame(tick);
  }
  function sync(){
    cancelAnimationFrame(frame);
    if(visible && playing && !document.hidden && !drag)frame=requestAnimationFrame(tick);
    pause.setAttribute('aria-label',playing?'暂停 / Pause':'播放 / Play');
    pause.querySelector('path').setAttribute('d',playing?'M9 6v12M15 6v12':'M7 5l11 7-11 7z');
  }
  new ResizeObserver(()=>{
    const scale=Math.min(2,devicePixelRatio)*canvas.clientWidth/760;
    canvas.width=Math.round(760*scale);canvas.height=Math.round(640*scale);ctx.setTransform(scale,0,0,scale,0,0);draw();
  }).observe(canvas);
  new IntersectionObserver(([entry])=>{ visible=entry.isIntersecting;sync(); }).observe(canvas);
  document.addEventListener('visibilitychange',sync);
  reduce.addEventListener('change',()=>{playing=!reduce.matches;sync();});
  pause.onclick=()=>{playing=!playing;sync();};
  canvas.onpointerdown=e=>{canvas.setPointerCapture(e.pointerId);drag={x:e.clientX,y:e.clientY,yaw,tilt};sync();};
  canvas.onlostpointercapture=()=>{drag=null;sync();};
  const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
  canvas.onpointermove=e=>{
    if(!drag)return;
    yaw=clamp(drag.yaw+(e.clientX-drag.x)*.005,-.84,.84);
    tilt=clamp(drag.tilt+(e.clientY-drag.y)*.002,.36,.64);draw();
  };
  canvas.onkeydown=e=>{
    if(['ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();yaw=clamp(yaw+(e.key==='ArrowLeft'?-.12:.12),-.84,.84);draw();}
  };
  draw();sync();
})();
