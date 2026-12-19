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
  const demo = $('#demo');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let inView = false;
  let resume = !reducedMotion.matches;
  function updateDemo() {
    if (demo.hidden || !inView || document.hidden) {
      if (!demo.paused) {
        resume = true;
        demo.pause();
      }
    } else if (resume) {
      resume = false;
      demo.play().catch(() => { /* Native controls remain available if autoplay is blocked. */ });
    }
  }
  new IntersectionObserver(([entry]) => {
    inView = entry.intersectionRatio >= 0.25;
    updateDemo();
  }, {threshold: 0.25}).observe($('.stage'));
  reducedMotion.addEventListener('change', () => {
    if (reducedMotion.matches) {
      resume = false;
      demo.pause();
    }
  });
  document.addEventListener('visibilitychange', updateDemo);
  function show(button) {
    choices.forEach((item, index) => {
      item.setAttribute('aria-pressed', String(item === button));
      captions[index].hidden = item !== button;
    });
    const video = button.dataset.video;
    demo.hidden = !video;
    $('#zoom').hidden = !!video;
    if (video) {
      const source = `site/${video}.mp4`;
      if (demo.getAttribute('src') !== source) demo.src = source;
      demo.setAttribute('aria-label', button.textContent);
      resume = !reducedMotion.matches;
    }
    updateDemo();
    if (video) return;
    shot.src = button.dataset.key === 'library' ? 'site/library.png' : `site/${button.dataset.key}.webp`;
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
  show(choices[0]);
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
