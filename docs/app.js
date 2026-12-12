(() => {
  const sections = [...document.querySelectorAll(".doc-section")];
  const primaryLinks = [...document.querySelectorAll(".primary-nav a")];
  const toc = document.querySelector("[data-toc]");
  const sidebar = document.querySelector("[data-sidebar]");
  const menuToggle = document.querySelector("[data-menu-toggle]");
  const dialog = document.querySelector("[data-search-dialog]");
  const searchInput = document.querySelector("[data-search-input]");
  const searchResults = document.querySelector("[data-search-results]");
  const toast = document.querySelector("[data-toast]");
  let toastTimer;

  const en = document.documentElement.lang === 'en';
  const icons = ['compass','book-open','layers','cpu','hard-drive','code-xml'];
  document.querySelectorAll('.nav-group p').forEach((label, index) => {
    label.insertAdjacentHTML('afterbegin', '<svg aria-hidden="true"><use href="#i-' + icons[index] + '"/></svg>');
  });
  if (navigator.platform.includes('Mac')) document.querySelector('.search-trigger kbd').textContent = '⌘ K';
  const main = document.querySelector('main');
  const crumb = document.createElement('div');
  const pages = document.createElement('nav');
  pages.className = 'pagination';
  crumb.className = 'crumb';
  main.prepend(crumb);
  main.append(pages);
  document.querySelector('.search-trigger').setAttribute('aria-label', en ? 'Search' : '搜索');
  sections.forEach(section => {
    section.querySelectorAll('h3').forEach((title,i) => { title.id ||= `${section.id}-${i+1}`; });
  });
  let headings = [];
  function updateContents() {
    const reachedEnd = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    const current = reachedEnd ? headings.at(-1) : headings.filter(node => node.getBoundingClientRect().top <= 120).pop() || headings[0];
    for (const item of toc.children) item.classList.toggle('is-active', item.hash === '#' + current.id);
  }
  window.addEventListener('scroll', updateContents, {passive:true});
  function navigate() {
    const target = document.getElementById(location.hash.slice(1));
    const section = target?.closest('.doc-section') || sections[0];
    const link = primaryLinks.find(a => a.hash === `#${section.id}`);
    sections.forEach(item => item.hidden = item !== section);
    primaryLinks.forEach(item => item.classList.toggle('is-active',item === link));
    crumb.textContent = `${link.parentElement.querySelector('p').textContent}  /  ${link.textContent}`;
    document.title = `${link.textContent} · LearnGraph Docs`;
    document.querySelector('.language').href = (en ? 'guide.html' : '?lang=en') +
      (en || ['desktop','deployment','android','learning-workflow','workspace','voice','subapps'].includes(section.id) ? link.hash : '#overview');
    toc.replaceChildren();
    headings = [section, ...section.querySelectorAll('h3')];
    for (const node of headings) {
      const item = document.createElement('a');
      item.href = `#${node.id}`;
      item.textContent = node === section ? link.textContent : node.textContent;
      item.classList.toggle('is-active',node === (target || section));
      toc.append(item);
    }
    document.querySelector('.toc-top').href = link.hash;
    pages.replaceChildren();
    for (const delta of [-1,1]) {
      const next = primaryLinks[primaryLinks.indexOf(link) + delta];
      if (!next) continue;
      const item = document.createElement('a');
      item.href = next.hash;
      item.rel = delta < 0 ? 'prev' : 'next';
      const label = document.createElement('small');
      label.textContent = delta < 0 ? (en ? '← Previous' : '← 上一章') : (en ? 'Next →' : '下一章 →');
      item.append(label,next.textContent);
      pages.append(item);
    }
    link.scrollIntoView({block:'nearest',behavior:'instant'});
    if (target && target !== section && section.contains(target)) target.scrollIntoView({behavior:'instant'});
    else window.scrollTo({top:0,behavior:'instant'});
  }
  window.addEventListener('hashchange', navigate);
  navigate();

  main.tabIndex = -1;
  document.querySelector('.skip-link').addEventListener('click', event => {
    event.preventDefault();
    main.focus();
    window.scrollTo(0,0);
  });
  menuToggle?.addEventListener("click", () => {
    const isOpen = sidebar?.classList.toggle("is-open");
    menuToggle.setAttribute("aria-expanded", String(Boolean(isOpen)));
  });
  primaryLinks.forEach((link) =>
    link.addEventListener("click", () => {
      sidebar?.classList.remove("is-open");
      menuToggle?.setAttribute("aria-expanded", "false");
    })
  );
  document.addEventListener("click", (event) => {
    if (
      window.innerWidth <= 780 &&
      sidebar?.classList.contains("is-open") &&
      !sidebar.contains(event.target) &&
      !menuToggle?.contains(event.target)
    ) {
      sidebar.classList.remove("is-open");
      menuToggle?.setAttribute("aria-expanded", "false");
    }
  });

  const searchIndex = sections.map((section) => ({
    id: section.id,
    title: section.dataset.title || section.querySelector("h2, h1")?.textContent || section.id,
    text: section.textContent.replace(/\s+/g, " ").trim(),
  }));

  const openSearch = () => {
    dialog.showModal();
    searchInput.value = "";
    renderSearch("");
    searchInput.focus();
  };
  const closeSearch = () => dialog.close();
  let selected = 0;
  const renderSearch = (query) => {
    selected = 0;
    const normalized = query.trim().toLocaleLowerCase();
    const hits = searchIndex
      .filter((item) => item.text.toLocaleLowerCase().includes(normalized))
      .sort((a, b) => {
        const aTitle = a.title.toLocaleLowerCase();
        const bTitle = b.title.toLocaleLowerCase();
        const score = (title) =>
          title === normalized ? 3 : title.startsWith(normalized) ? 2 : title.includes(normalized) ? 1 : 0;
        return score(bTitle) - score(aTitle);
      })
      .slice(0, normalized ? 9 : 5);
    if (!hits.length) {
      searchResults.innerHTML = `<p class="search-empty">${en ? 'No matching chapters' : '没有找到匹配章节'}</p>`;
      return;
    }
    searchResults.innerHTML = hits
      .map((item) => {
        const lowerText = item.text.toLocaleLowerCase();
        const index = lowerText.indexOf(normalized);
        const start = Math.max(0, index - 36);
        const excerpt = item.text.slice(start, start + 105);
        return `<a class="search-result" href="#${item.id}"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(excerpt)}…</span></a>`;
      })
      .join("");
    searchResults.firstElementChild.classList.add('is-selected');
    searchResults.querySelectorAll(".search-result").forEach((result) => {
      result.addEventListener("click", closeSearch);
    });
  };

  const escapeHtml = (value) =>
    value.replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    })[character]);

  document.querySelectorAll("[data-open-search]").forEach((button) => button.addEventListener("click", openSearch));
  document.querySelectorAll("[data-close-search]").forEach((button) => button.addEventListener("click", closeSearch));
  searchInput?.addEventListener('keydown', event => {
    const links = searchResults.querySelectorAll('a');
    if (!links.length) return;
    if (event.key === 'Enter') links[selected].click();
    if (!['ArrowUp','ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    links[selected].classList.remove('is-selected');
    selected = (selected + (event.key === 'ArrowUp' ? -1 : 1) + links.length) % links.length;
    links[selected].classList.add('is-selected');
    links[selected].scrollIntoView({block:'nearest'});
  });
  searchInput?.addEventListener("input", (event) => renderSearch(event.target.value));
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "k") {
      event.preventDefault();
      openSearch();
    }
    if (event.key === "Escape") {
      closeSearch();
      menuToggle.setAttribute("aria-expanded", "false");
      sidebar?.classList.remove("is-open");
    }
  });

  const showToast = (message) => {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 1800);
  };

  document.querySelectorAll("[data-copy-code]").forEach((button) => {
    button.addEventListener("click", async () => {
      const code = button.closest(".code-block")?.querySelector("code")?.textContent || "";
      try {
        await navigator.clipboard.writeText(code);
        button.textContent = en ? 'Copied' : '已复制';
        showToast(en ? 'Copied to clipboard' : '已复制到剪贴板');
        setTimeout(() => (button.textContent = en ? 'Copy' : '复制'), 1500);
      } catch {
        showToast(en ? 'Select the text to copy it manually.' : '复制失败，请手动选择');
      }
    });
  });

  const animateSequence = (elements, activeClass, button, labels) => {
    let runId = Number(button.dataset.runId || 0) + 1;
    button.dataset.runId = String(runId);
    button.disabled = true;
    elements.forEach((element) => element.classList.remove(activeClass));
    elements.forEach((element, index) => {
      setTimeout(() => {
        if (Number(button.dataset.runId) !== runId) return;
        element.classList.add(activeClass);
        if (index === elements.length - 1) {
          button.disabled = false;
          button.textContent = labels.done;
          showToast(labels.toast);
          setTimeout(() => (button.textContent = labels.idle), 1400);
        }
      }, index * 420);
    });
  };

  const pipelineButton = document.querySelector("[data-run-pipeline]");
  pipelineButton?.addEventListener("click", () =>
    animateSequence(
      [...document.querySelectorAll("[data-demo-pipeline] .media-step")],
      "is-active",
      pipelineButton,
      { idle: "播放一次输入管线", done: "管线已完成", toast: "媒体输入已完成路由与持久化" }
    )
  );

  const disclosureButton = document.querySelector("[data-run-disclosure]");
  disclosureButton?.addEventListener("click", () =>
    animateSequence(
      [...document.querySelectorAll("[data-disclosure-demo] .disclosure-stage")],
      "is-visible",
      disclosureButton,
      { idle: "逐层展开工具上下文", done: "上下文已展开", toast: "能力地图、工具契约与执行轨迹已展开" }
    )
  );
})();
