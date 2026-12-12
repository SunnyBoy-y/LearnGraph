(() => {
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
  for (let i=0;i<23;i++) {
    const bar = document.createElement('i');
    bar.style.height = `${12 + 96 * Math.sin(i/22*Math.PI) * (.2+.8*Math.cos(i*1.6)**2)}px`;
    $('.wave').append(bar);
  }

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
})();
