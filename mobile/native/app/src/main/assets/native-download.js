(function installDownload(attempt, capability) {
  if (window.top !== window) return 'subframe';
  if (window.__lgNativeDownload) return 'ready';
  var bridge = window.LearnGraphNative;
  if (!bridge || !bridge.download || !bridge.saveBase64) {
    if ((attempt || 0) < 100) window.setTimeout(function () { installDownload((attempt || 0) + 1, capability); }, 50);
    return 'bridge-pending';
  }
  var limit = 2 * 1024 * 1024 * 1024;
  var chunkSize = 256 * 1024;
  var chunkBridge = window.LearnGraphDownloads;
  var chunked = chunkBridge && chunkBridge.begin && chunkBridge.append && chunkBridge.finish && chunkBridge.abort;
  var sources = new WeakMap();
  var objectSources = new Map();
  var permission = window.LearnGraphDownloadPermission;
  var permissionSequence = 0;
  var permissionReplies = new Map();
  if (permission) permission.onmessage = function (event) {
    var reply;
    try { reply = JSON.parse(event.data); } catch (_) { return; }
    var resolve = permissionReplies.get(reply.id);
    if (resolve) { permissionReplies.delete(reply.id); resolve(reply.granted === true); }
  };
  function notifications() {
    if (!permission) return Promise.resolve(true);
    return new Promise(function (resolve) {
      var id = String(++permissionSequence);
      permissionReplies.set(id, resolve);
      permission.postMessage(JSON.stringify({ id: id }));
    });
  }
  function serverFile(url) {
    try {
      var parsed = new URL(url, location.href);
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.origin === location.origin &&
        (/\/api\/v1\/files\/[^/]+\/(content|stream)$/.test(parsed.pathname) ||
         /\/api\/v1\/stickers\/(packs|market)\/[^/]+\/download$/.test(parsed.pathname));
    } catch (_) { return false; }
  }
  // Remember only known, replayable GET file responses, never arbitrary POST exports.
  var originalBlob = typeof Response !== 'undefined' && Response.prototype.blob;
  if (originalBlob) Response.prototype.blob = function () {
    var response = this;
    return originalBlob.apply(response, arguments).then(function (blob) {
      if (serverFile(response.url)) sources.set(blob, response.url);
      return blob;
    });
  };
  if (URL.createObjectURL) {
    var originalCreate = URL.createObjectURL;
    var originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = function (blob) {
      var url = originalCreate.apply(this, arguments);
      var source = sources.get(blob);
      if (source) objectSources.set(url, source);
      return url;
    };
    URL.revokeObjectURL = function (url) {
      objectSources.delete(String(url));
      return originalRevoke.apply(this, arguments);
    };
  }
  function dataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('读取导出文件失败')); };
      reader.onload = function () { resolve(String(reader.result)); };
      reader.readAsDataURL(blob);
    });
  }
  async function saveBlob(blob, name, sourceUrl) {
    var source = sourceUrl || sources.get(blob);
    if (source && serverFile(source)) {
      bridge.download(new URL(source, location.href).href, name || 'download');
      return;
    }
    if (blob.size > limit) throw new Error('导出文件超过 2 GiB，请使用服务器文件下载');
    if (!await notifications()) return;
    if (!chunked) {
      if (blob.size > 20 * 1024 * 1024) throw new Error('请更新 APK 以保存大文件');
      bridge.saveBase64(await dataUrl(blob), name || 'download');
      return;
    }
    var reply = JSON.parse(chunkBridge.begin(capability, name || 'download', blob.type || 'application/octet-stream', String(blob.size)));
    if (!reply.id) throw new Error(reply.error || '无法开始保存文件');
    var id = reply.id;
    try {
      for (var offset = 0; offset < blob.size; offset += chunkSize) {
        var encoded = await dataUrl(blob.slice(offset, offset + chunkSize));
        if (!chunkBridge.append(capability, id, encoded.substring(encoded.indexOf(',') + 1))) {
          throw new Error('分块保存失败：下载已取消或手机存储空间不足');
        }
      }
      if (!chunkBridge.finish(capability, id)) throw new Error('文件传输不完整，请重新导出');
    } catch (error) {
      chunkBridge.abort(capability, id);
      throw error;
    }
  }
  saveBlob.maxBytes = chunked ? limit : 20 * 1024 * 1024;
  window.__lgNativeSaveBlob = saveBlob;
  function fail(error) {
    console.error('LearnGraph download: ' + (error && error.message || error));
    window.alert('文件保存失败：' + (error && error.message || '请重试'));
  }
  function download(url, name) {
    var resolved;
    try { resolved = new URL(url, location.href); } catch (_) { return false; }
    if (resolved.protocol === 'blob:' || resolved.protocol === 'data:') {
      var source = objectSources.get(resolved.href);
      if (source && serverFile(source)) {
        bridge.download(source, name || null);
        return true;
      }
      // Blob URLs exist only inside this WebView. OkHttp cannot request them.
      fetch(resolved.href).then(function (response) {
        if (!response.ok) throw new Error('读取导出文件失败');
        return response.blob();
      }).then(function (blob) { return saveBlob(blob, name); }).catch(fail);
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
})(0, "__LG_DOWNLOAD_CAPABILITY__");
