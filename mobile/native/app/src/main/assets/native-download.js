(function installDownload(attempt) {
  if (window.top !== window) return 'subframe';
  if (window.__lgNativeDownload) return 'ready';
  var bridge = window.LearnGraphNative;
  if (!bridge || !bridge.download || !bridge.saveBase64) {
    if ((attempt || 0) < 100) window.setTimeout(function () { installDownload((attempt || 0) + 1); }, 50);
    return 'bridge-pending';
  }
  var limit = 20 * 1024 * 1024;
  function fail(error) {
    console.error('LearnGraph download: ' + (error && error.message || error));
    window.alert('文件保存失败：' + (error && error.message || '请重试'));
  }
  function download(url, name) {
    var resolved;
    try { resolved = new URL(url, location.href); } catch (_) { return false; }
    if (resolved.protocol === 'blob:' || resolved.protocol === 'data:') {
      // Blob URLs exist only inside this WebView. OkHttp cannot request them.
      fetch(resolved.href).then(function (response) {
        if (!response.ok) throw new Error('读取导出文件失败');
        return response.blob();
      }).then(function (blob) {
        if (blob.size > limit) throw new Error('导出文件超过 20 MiB，请使用单文件下载或桌面浏览器');
        var reader = new FileReader();
        reader.onerror = function () { fail(new Error('读取导出文件失败')); };
        reader.onload = function () {
          try { bridge.saveBase64(String(reader.result), name || 'download'); } catch (error) { fail(error); }
        };
        reader.readAsDataURL(blob);
      }).catch(fail);
      return true;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return false;
    bridge.download(resolved.href, name || null);
    return true;
  }
  window.__lgNativeDownload = download;
  function take(anchor) {
    return anchor && anchor.hasAttribute('download') && download(anchor.href, anchor.download);
  }
  // Several exports click detached anchors, which never reach document listeners.
  var originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!take(this)) return originalClick.apply(this, arguments);
  };
  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    var target = event.target;
    var anchor = target && target.closest ? target.closest('a[download]') : null;
    if (take(anchor)) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  return 'ready';
})();
