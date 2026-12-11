(function () {
  if (window !== window.top || !window.LearnGraphConnection || window.__lgConnectionMenu) return;
  window.__lgConnectionMenu = true;
  // Older deployed web clients receive the same menu item as the current React client.
  function update() {
    var triggers = document.querySelectorAll('.sidebar-user-menu[aria-expanded="true"], button[aria-expanded="true"][aria-label^="打开用户菜单"], button[aria-expanded="true"][aria-label^="Open user menu"]');
    triggers.forEach(function (trigger) {
      var id = trigger.getAttribute('aria-controls');
      var menu = id && document.getElementById(id);
      if (!menu || menu.getAttribute('role') !== 'menu' || menu.querySelector('[data-native-connection-settings]')) return;
      var template = menu.querySelector('[role="menuitem"]');
      if (!template) return;
      var english = (trigger.getAttribute('aria-label') || '').startsWith('Open user menu');
      var item = document.createElement('div');
      item.className = template.className;
      item.setAttribute('role', 'menuitem');
      item.setAttribute('data-native-connection-settings', '');
      item.setAttribute('tabindex', '-1');
      var icon = template.querySelector('svg');
      if (icon) item.appendChild(icon.cloneNode(true));
      var label = document.createElement('span');
      label.textContent = english ? 'Server connection' : '服务器连接';
      item.appendChild(label);
      var host = document.createElement('span');
      host.textContent = location.host;
      host.className = 'ml-auto truncate text-xs text-muted-foreground';
      host.style.maxWidth = '6rem';
      host.title = location.origin;
      item.appendChild(host);
      function open(event) {
        event.preventDefault();
        event.stopPropagation();
        if (!item.isConnected) return;
        window.LearnGraphConnection.postMessage('open');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      }
      item.addEventListener('click', open);
      item.addEventListener('pointermove', function () { item.focus({ preventScroll: true }); });
      item.addEventListener('focus', function () { item.setAttribute('data-highlighted', ''); });
      item.addEventListener('blur', function () { item.removeAttribute('data-highlighted'); });
      item.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') open(event);
      });
      menu.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        var items = Array.from(menu.querySelectorAll('[role="menuitem"]:not([data-disabled])'));
        var index = items.indexOf(document.activeElement);
        if (index < 0) return;
        var next = items[(index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
        if (document.activeElement === item || next === item) {
          event.preventDefault(); event.stopImmediatePropagation(); next.focus();
        }
      }, true);
      template.after(item);
    });
  }
  var scheduled = false;
  new MutationObserver(function () {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(function () { scheduled = false; update(); });
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
  update();
})();
