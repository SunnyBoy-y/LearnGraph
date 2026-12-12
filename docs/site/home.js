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
    shot.src = `site/${button.dataset.key}.webp`;
    shot.alt = button.textContent;
  }
  choices.forEach(button => button.onclick = () => show(button));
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
    shot.alt = choices[0].textContent;
  }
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
