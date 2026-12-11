package com.learngraph.mobile.fixture;

import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import com.learngraph.mobile.data.DownloadStatus;
import com.learngraph.mobile.data.DownloadStore;
import com.learngraph.mobile.data.DownloadTask;
import com.learngraph.mobile.ui.web.WebDownloadBridge;
import java.io.BufferedReader;
import java.io.File;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Isolated loopback pages and synthetic files only; never changes the saved user identity. */
public class DownloadBridgeRunner extends Instrumentation {
    private WebView view;
    private Context context;
    private String origin;
    private final List<String> taskIds = new ArrayList<>();

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); start(); }

    public final class Bridge {
        @JavascriptInterface public void download(String url, String name) {
            WebDownloadBridge.INSTANCE.download(view, origin, url, name, null, null, null);
        }
        @JavascriptInterface public void saveBase64(String data, String name) {
            DownloadStore.INSTANCE.saveBase64(context, data, name);
        }
    }

    private static void require(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
    }

    private void js(String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        runOnMainSync(() -> view.evaluateJavascript(script, result -> done.countDown()));
        require(done.await(10, TimeUnit.SECONDS), "WebView JavaScript timed out");
    }

    private DownloadTask awaitFile(String name) throws Exception {
        return awaitStatus(name, DownloadStatus.COMPLETED);
    }

    private DownloadTask awaitStatus(String name, DownloadStatus expected) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + 15000;
        while (SystemClock.elapsedRealtime() < deadline) {
            for (DownloadTask task : DownloadStore.INSTANCE.getTasks().getValue()) {
                if (!name.equals(task.getFileName())) continue;
                if (!taskIds.contains(task.getId())) taskIds.add(task.getId());
                require(expected == DownloadStatus.FAILED || task.getStatus() != DownloadStatus.FAILED, "Synthetic download failed: " + task.getError());
                if (task.getStatus() == expected) return task;
            }
            SystemClock.sleep(30);
        }
        throw new AssertionError("Synthetic download did not finish: " + name);
    }

    private void assertBytes(String name, String expected) throws Exception {
        DownloadTask task = awaitFile(name);
        String actual = new String(Files.readAllBytes(new File(task.getLocalPath()).toPath()), StandardCharsets.UTF_8);
        require(expected.equals(actual), "Saved file bytes differ");
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        boolean passed = false;
        context = getTargetContext();
        String prefix = "lg-download-fixture-" + UUID.randomUUID();
        try (Server destination = new Server(); Server server = new Server()) {
            origin = server.origin();
            server.redirect = destination.origin() + "/redirected";
            CountDownLatch ready = new CountDownLatch(1);
            runOnMainSync(() -> {
                view = new WebView(context);
                view.getSettings().setJavaScriptEnabled(true);
                view.getSettings().setDomStorageEnabled(true);
                view.addJavascriptInterface(new Bridge(), "LearnGraphNative");
                WebDownloadBridge.INSTANCE.prepare(view, origin);
                view.setWebViewClient(new WebViewClient() {
                    @Override public void onPageFinished(WebView page, String url) {
                        WebDownloadBridge.INSTANCE.install(page);
                        ready.countDown();
                    }
                });
                CookieManager.getInstance().setCookie(origin, "lg_download_fixture=1; Path=/");
                view.loadUrl(origin + "/fixture");
            });
            require(ready.await(15, TimeUnit.SECONDS), "Loopback page did not load");
            js("sessionStorage.setItem('learngraph.access_token','fixture-session-token');" +
                "localStorage.setItem('learngraph.access_token','wrong-local-token');" +
                "sessionStorage.setItem('learngraph.workspace_id','fixture-workspace');" +
                "localStorage.setItem('learngraph.device_id','fixture-device');");
            js("LearnGraphNative.download('/file','" + prefix + "-http.txt')");
            assertBytes(prefix + "-http.txt", "fixture bytes");
            require("Bearer fixture-session-token".equals(server.headers.get("authorization")), "Download ignored the live session token");
            require("fixture-workspace".equals(server.headers.get("x-workspace-id")), "Download omitted the live workspace");
            require("fixture-device".equals(server.headers.get("x-device-id")), "Download omitted the browser device identity");
            require(server.headers.getOrDefault("cookie", "").contains("lg_download_fixture=1"), "Download omitted same-origin cookies");

            js("sessionStorage.setItem('learngraph.workspace_id','workspace-after-spa-change');" +
                "var a=document.createElement('a');a.href='/file';a.download='" + prefix + "-anchor.txt';a.click();");
            assertBytes(prefix + "-anchor.txt", "fixture bytes");
            require("workspace-after-spa-change".equals(server.headers.get("x-workspace-id")), "Download used a stale workspace after an SPA change");

            js("var a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['blob export bytes'],{type:'text/plain'}));a.download='" + prefix + "-blob.txt';a.click();");
            assertBytes(prefix + "-blob.txt", "blob export bytes");
            js("LearnGraphNative.download(URL.createObjectURL(new Blob(['direct blob bytes'],{type:'text/plain'})),'" + prefix + "-direct-blob.txt')");
            assertBytes(prefix + "-direct-blob.txt", "direct blob bytes");
            js("var a=document.createElement('a');a.href='data:text/plain;base64,ZGF0YSBleHBvcnQgYnl0ZXM=';a.download='" + prefix + "-data.txt';a.click();");
            assertBytes(prefix + "-data.txt", "data export bytes");

            js("LearnGraphNative.download('/redirect','" + prefix + "-redirect.txt')");
            assertBytes(prefix + "-redirect.txt", "fixture bytes");
            for (String key : new String[] { "authorization", "x-workspace-id", "x-device-id", "cookie" }) {
                require(!destination.headers.containsKey(key), "Credentials leaked on a cross-origin redirect");
            }
            js("LearnGraphNative.download('" + destination.origin() + "/external','" + prefix + "-external.txt')");
            assertBytes(prefix + "-external.txt", "fixture bytes");
            for (String key : new String[] { "authorization", "x-workspace-id", "x-device-id", "cookie" }) {
                require(!destination.headers.containsKey(key), "Credentials leaked to an external download");
            }
            js("LearnGraphNative.download('/retry','" + prefix + "-retry-original-name.txt')");
            DownloadTask failed = awaitStatus(prefix + "-retry-original-name.txt", DownloadStatus.FAILED);
            DownloadStore.INSTANCE.retry(failed.getId());
            assertBytes(prefix + "-retry-original-name.txt", "fixture bytes");
            passed = true;
            result.putString("stream", "PASS: live session identity; workspace and device; same-origin cookies; detached Blob export; direct Blob bridge; data export; relative HTTP anchor; SPA workspace change; cross-origin redirect and external credential isolation; retry preserves filename; exact saved bytes\n");
            result.putInt("passed", 11);
        } catch (Throwable error) {
            result.putString("stream", "FAIL: " + error.getClass().getSimpleName() + ": " + error.getMessage() + "\n");
        } finally {
            for (String id : taskIds) DownloadStore.INSTANCE.remove(id);
            if (view != null) runOnMainSync(() -> {
                view.evaluateJavascript("sessionStorage.clear();localStorage.clear();", null);
                CookieManager.getInstance().setCookie(origin, "lg_download_fixture=; Max-Age=0; Path=/");
                view.destroy();
            });
        }
        finish(passed ? android.app.Activity.RESULT_OK : android.app.Activity.RESULT_CANCELED, result);
    }

    private static final class Server implements AutoCloseable {
        private final ServerSocket socket;
        volatile Map<String, String> headers = new HashMap<>();
        String redirect;
        int retryRequests;
        Server() throws Exception {
            socket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            Thread worker = new Thread(() -> {
                while (!socket.isClosed()) {
                    try (Socket client = socket.accept()) {
                        client.setSoTimeout(10000);
                        BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                        String request = reader.readLine();
                        Map<String, String> received = new HashMap<>();
                        String line;
                        while ((line = reader.readLine()) != null && !line.isEmpty()) {
                            int separator = line.indexOf(':');
                            if (separator > 0) received.put(line.substring(0, separator).toLowerCase(java.util.Locale.ROOT), line.substring(separator + 1).trim());
                        }
                        headers = received;
                        boolean document = request != null && request.startsWith("GET /fixture ");
                        byte[] body = (document ? "<html><body>Download fixture</body></html>" : "fixture bytes").getBytes(StandardCharsets.UTF_8);
                        boolean moved = request != null && request.startsWith("GET /redirect ");
                        boolean failed = request != null && request.startsWith("GET /retry ") && retryRequests++ == 0;
                        String head = (moved ? "HTTP/1.1 302 Found\r\nLocation: " + redirect : failed ? "HTTP/1.1 503 Service Unavailable" : "HTTP/1.1 200 OK") +
                            "\r\nContent-Type: " + (document ? "text/html" : "text/plain") + "\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n";
                        client.getOutputStream().write(head.getBytes(StandardCharsets.UTF_8));
                        client.getOutputStream().write(body);
                    } catch (Exception ignored) { if (socket.isClosed()) return; }
                }
            }, "lg-download-fixture");
            worker.setDaemon(true);
            worker.start();
        }
        String origin() { return "http://127.0.0.1:" + socket.getLocalPort(); }
        @Override public void close() throws Exception { socket.close(); }
    }
}
