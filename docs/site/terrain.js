// A small relief map. Slice a height field into paper layers and project the
// layers obliquely. The same contour paths are used in plan view for the lesson.
(() => {
  const canvas = document.querySelector('#land');
  const ctx = canvas.getContext('2d');
  const english = document.documentElement.lang === 'en';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const buttons = [...document.querySelectorAll('[data-stop]')];
  const pages = [...document.querySelectorAll('.excerpt')];
  const result = document.querySelector('#result');
  const reset = document.querySelector('#reset');
  const answers = [...document.querySelectorAll('.answers button')];
  const {sin,cos,exp,PI} = Math;
  const ink = '#103d35', paper = '#fafaf4', orange = '#f15828';
  const grid = 3, cols = 235, rows = 129, levels = 40;
  const heights = new Float32Array(rows*cols);
  let peak = 0, summit = [0,0];
  const hill = (x,y,w,d) => exp(-((x/w)**2+(y/d)**2));
  for (let j=0;j<rows;j++) for (let i=0;i<cols;i++) {
    const x = i*grid, y = j*grid;
    const u = x+10*sin(y*.039+x*.019)+4*sin(y*.107-x*.042)+2*cos(x*.18+y*.12);
    const v = y+6*cos(x*.045+y*.021)+2.7*sin(x*.095+y*.084)+1.2*sin(y*.19-x*.143);
    // A long ridge, a high summit and two smaller outcrops.
    const z = .53*hill(u-345,v-241,227,92)+.68*hill(u-453,v-227,86,62)
      + .23*hill(u-468,v-216,39,31)+.44*hill(u-209,v-217,78,49)
      + .21*hill(u-296,v-283,63,38)+.23*hill(u-548,v-266,66,37)
      + .12*hill(u-120,v-266,67,33);
    heights[j*cols+i] = z;
    if (z>peak) {peak=z; summit=[x,y];}
  }

  // Join marching-square segments by their shared grid edge. Multiple peaks
  // may share a contour at low elevations and separate near the summit.
  function contour(h) {
    const links = new Map(), positions = new Map();
    const connect = (a,b) => {
      if(!links.has(a)) links.set(a,[]);
      if(!links.has(b)) links.set(b,[]);
      links.get(a).push(b); links.get(b).push(a);
    };
    for(let j=0;j<rows-1;j++) for(let i=0;i<cols-1;i++) {
      const p=j*cols+i, a=heights[p], b=heights[p+1], c=heights[p+cols+1], d=heights[p+cols];
      if(h<=Math.min(a,b,c,d)||h>Math.max(a,b,c,d)) continue;
      const hits=[];
      function edge(id,x,y) {hits.push(id); positions.set(id,[x*grid,y*grid]);}
      if((a<h)!==(b<h)) edge(p*2,i+(h-a)/(b-a),j);
      if((b<h)!==(c<h)) edge((p+1)*2+1,i+1,j+(h-b)/(c-b));
      if((d<h)!==(c<h)) edge((p+cols)*2,i+(h-d)/(c-d),j+1);
      if((a<h)!==(d<h)) edge(p*2+1,i,j+(h-a)/(d-a));
      connect(hits[0],hits[1]);
      if(hits.length===4) connect(hits[2],hits[3]);
    }
    const path = new Path2D();
    for(const start of links.keys()) {
      let id=start;
      path.moveTo(...positions.get(id));
      while (links.has(id)) {
        const next=links.get(id).find(n=>links.has(n));
        links.delete(id);
        if(next===undefined) break;
        path.lineTo(...positions.get(next)); id=next;
      }
      path.closePath();
    }
    return path;
  }
  const slices=Array.from({length:levels},(_,i)=>contour(.116+(peak-.116)*(i/levels)));
  const stops=[[119,266],[312,238],summit];
  const rise=[17,54,151];
  const layer=(i,f)=>-i*3.85*f-(1-f)*51;
  ctx.scale(2,2);
  ctx.lineJoin='round';ctx.lineCap='round';
  const palette=[[11,57,51],[20,94,78],[59,136,111],[131,180,143],[201,214,156],[251,237,178],[255,252,223]];
  function paint(t,shade) {
    const f=t*(palette.length-1), i=Math.min(Math.floor(f),palette.length-2);
    return `rgb(${palette[i].map((v,k)=>Math.round((v+(palette[i+1][k]-v)*(f-i))*shade)).join(',')})`;
  }
  function draw(relief,progress) {
    ctx.clearRect(0,0,700,385);
    ctx.save();
    ctx.fillStyle='#9eaba1';
    for(let i=20;i<700;i+=22) for(let j=15;j<370;j+=22) {
      ctx.globalAlpha=.48*Math.sin(i/700*PI)*Math.sin(j/385*PI);
      ctx.fillRect(i,j,1.7,1.7);
    }
    ctx.globalAlpha=1;
    for(const x of [43,657]) for(const y of [52,335]) {
      ctx.fillRect(x-5,y,11,1);ctx.fillRect(x,y-5,1,11);
    }
    ctx.fillStyle='#546e61'; ctx.font='12px Consolas, monospace';
    ctx.fillText(relief>.5?'FIG. 01   /   3D':'FIG. 02   /   2D',62,56);
    ctx.globalAlpha=relief;
    ctx.fillStyle='#ff6637';ctx.beginPath();ctx.arc(524,115,70,0,2*PI);ctx.fill();
    ctx.strokeStyle='#fafaf4';ctx.lineWidth=1;
    for(let i=0;i<10;i++) {ctx.beginPath();ctx.moveTo(449,125+i*6);ctx.lineTo(596,125+i*6);ctx.stroke();}
    ctx.restore();
    ctx.save();
    ctx.translate(1,layer(0,relief)+11*relief);ctx.fillStyle='#1d392e20';ctx.fill(slices[0]);ctx.restore();
    slices.forEach((path,i)=>{
      const t=i/(levels-1);
      ctx.save();ctx.translate(0,layer(i,relief));
      if(relief>0) {
        ctx.save();ctx.translate(0,(i?4.3:7)*relief);
        ctx.fillStyle=paint(t,.67);ctx.fill(path);ctx.restore();
      }
      ctx.fillStyle=paint(t,1);ctx.fill(path);
      ctx.strokeStyle=relief>.45?'#fafbe292':i%5===0?ink:'#fcfaddce';
      ctx.lineWidth=i%5===0?1.45:.78;ctx.stroke(path);ctx.restore();
    });
    const [[ax,ay],[bx,by],[cx,cy]]=stops.map(([x,y],i)=>[x,y-rise[i]*relief-(1-relief)*51]);
    const route = new Path2D();
    route.moveTo(ax,ay);route.bezierCurveTo(178,ay+48,232,by+87,232,by+54);
    route.bezierCurveTo(232,by+30,348,by+45,bx,by);
    route.bezierCurveTo(278,by-23,455,cy+56,398,cy+33);
    route.bezierCurveTo(358,cy+11,427,cy+4,cx,cy);
    ctx.save();ctx.lineWidth=8;ctx.strokeStyle=paper;ctx.stroke(route);
    ctx.lineWidth=4.8;ctx.strokeStyle=orange;ctx.setLineDash([6,8]);ctx.stroke(route);
    ctx.setLineDash([progress,1000]);ctx.stroke(route);ctx.restore();
    buttons.forEach((btn,i)=>{
      const [x,y]=stops[i];
      btn.style.left=`${x/7}%`;
      btn.style.top=`${(y-rise[i]*relief-(1-relief)*51)/3.85}%`;
    });
  }
  let frame, relief=1, distance=0;
  function select(index) {
    pages.forEach((page,i)=>{
      page.hidden=i!==index;
      buttons[i].setAttribute('aria-pressed',String(i===index));
    });
    document.querySelector('#step').textContent=`0${index+1} / 03`;
    cancelAnimationFrame(frame);
    const from=relief, target=index===0?1:0, initial=distance, end=[0,244,630][index];
    const start=performance.now();
    function animate(time) {
      const t=reduced.matches?1:Math.min(1,Math.max(0,(time-start)/540));
      const s=t*t*(3-2*t);
      relief=from+(target-from)*s; distance=initial+(end-initial)*s;
      draw(relief,distance);
      if(t<1) frame=requestAnimationFrame(animate);
    }
    animate(start);
  }
  buttons.forEach((btn,i)=>btn.onclick=()=>select(i));
  document.querySelectorAll('.advance').forEach((btn,i)=>btn.onclick=()=>{
    select(i+1);
    pages[i+1].querySelector('button').focus({preventScroll:true});
  });
  answers.forEach((btn,i)=>btn.onclick=()=>{
    const feedback=english ? ['Correct. The same rise takes less horizontal distance.','Wider gaps mean a gentler slope. Try again.']
      : ['答对了。爬升同样的高度，水平距离越短，坡越陡。','线疏说明坡更缓。再选一次试试。'];
    answers.forEach(item=>item.removeAttribute('data-mark'));
    btn.dataset.mark=i===0?'right':'wrong';
    result.textContent=feedback[i];
    reset.hidden=i!==0;
    buttons[2].classList.toggle('done',i===0);
  });
  reset.onclick=()=>{
    reset.hidden=true;result.textContent='';buttons[2].classList.remove('done');
    answers.forEach(item=>item.removeAttribute('data-mark'));
    select(0); buttons[0].focus({preventScroll:true});
  };
  draw(1,0);
})();
