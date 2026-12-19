(() => {
  if (legacyChapter) return;
  const $ = selector => document.querySelector(selector);
  const menu = $('#menu');
  function openNav(open) {
    menu.setAttribute('aria-expanded', String(open));
    $('#nav').classList.toggle('open', open);
  }
  document.addEventListener('click', event => openNav(menu.contains(event.target) && menu.getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') openNav(false); });

  const choices = [...document.querySelectorAll('.switches button')];
  const captions = [...document.querySelectorAll('figcaption span')];
  const shot = $('#shot');
  function show(button) {
    choices.forEach((item, index) => {
      item.setAttribute('aria-pressed', String(item === button));
      captions[index].hidden = item !== button;
    });
    $('#lesson').hidden = button.dataset.key !== 'animation';
    $('#zoom').hidden = !$('#lesson').hidden;
    if (!$('#lesson').hidden) return;
    shot.src = `site/${button.dataset.key}.webp`;
    shot.alt = button.textContent;
  }
  choices.forEach(button => button.onclick = () => show(button));
  $('#demo-link').onclick = () => show(choices[0]);
  const viewer = $('#viewer');
  $('#zoom').onclick = () => {
    const image = viewer.querySelector('img');
    image.src = shot.src;
    image.alt = shot.alt;
    viewer.showModal();
    viewer.querySelector('div').scrollTo(0,0);
  };
  viewer.onclick = event => {if (event.target === viewer) viewer.close();};
  const items = [...document.querySelectorAll('#nav a[href^="#"]')];
  function syncNav() {
    const active = items.filter(link => $(link.hash).getBoundingClientRect().top <= 108).pop();
    items.forEach(link => link.classList.toggle('active', link === active));
    $('header').classList.toggle('scrolled', scrollY > 20);
  }
  addEventListener('scroll', syncNav, {passive: true});
  syncNav();

  const english = new URL(location.href).searchParams.get('lang') === 'en';
  if (english) {
    document.documentElement.lang = 'en';
    document.title = 'LearnGraph — Open source AI learning workspace';
    $('#locale').setAttribute('aria-label','切换到中文');
    document.querySelectorAll('[data-en]').forEach(element => element.textContent = element.dataset.en);
    document.querySelectorAll('[data-guide], [data-ref]').forEach(link => {
      link.href = 'guide.html?lang=en' + link.hash;
    });
  }
  const angle = $('#angle');
  const play = $('#play-wave');
  const points = Array.from({length: 361}, (_, degree) => {
    const radians = degree * Math.PI / 180;
    return {
      x: 148 + 108 * Math.cos(radians),
      y: 150 - 108 * Math.sin(radians),
      waveX: 320 + 528 * degree / 360,
      sine: Math.sin(radians)
    };
  });
  const curve = 'M' + points.map(p => `${p.waveX} ${p.y}`).join(' ');
  $('#curve').setAttribute('d', curve);
  $('#progress').setAttribute('d', curve);
  function draw(degree) {
    const {x, y, waveX, sine} = points[degree];
    $('#orbit').setAttribute('stroke-dashoffset', 360 - degree);
    $('#radius').setAttribute('d', `M148 150L${x} ${y}`);
    $('#sweep').setAttribute('width', waveX - 320);
    $('#projection').setAttribute('d', `M${x} ${y}H${waveX}`);
    $('#point').setAttribute('transform', `translate(${x} ${y})`);
    $('#value').setAttribute('transform', `translate(${waveX} ${y})`);
    const rounded = Math.round(sine * 100) / 100;
    $('#equation').textContent = `sin(${degree}°) ≈ ${rounded.toFixed(2)}`;
    angle.value = degree;
  }
  let playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  let visible = false;
  let timer;
  function syncPlayback() {
    clearInterval(timer);
    play.textContent = playing ? (english ? 'Pause' : '暂停') : (english ? 'Play' : '播放');
    if (playing && visible && !document.hidden) {
      timer = setInterval(() => draw((angle.valueAsNumber + 1) % 361), 33);
    }
  }
  play.onclick = () => {
    playing = !playing;
    syncPlayback();
  };
  angle.oninput = () => {
    playing = false;
    syncPlayback();
    draw(angle.valueAsNumber);
  };
  draw(angle.valueAsNumber);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    syncPlayback();
  }).observe($('#lesson'));
  document.addEventListener('visibilitychange', syncPlayback);
  $('#locale').onclick = () => {
    const url = new URL(location.href);
    url.searchParams.set('lang', english ? 'zh' : 'en');
    location.assign(url);
  };

  // Keep the static image visible until both scripts have executed in order.
  for (const src of ['site/three.min.js', 'site/book.js']) {
    const script = document.createElement('script');
    script.async = false;
    script.src = src;
    document.head.append(script);
  }
})();
