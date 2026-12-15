package com.learngraph.mobile.ui.web

import android.content.Context
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.webkit.ServiceWorkerClientCompat
import androidx.webkit.ServiceWorkerControllerCompat
import androidx.webkit.WebViewFeature
import okhttp3.Cache
import okhttp3.CacheControl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.util.concurrent.TimeUnit

/** Public content-hashed assets only. Never copies cookies/tokens or caches API responses. */
class WebAssetCache(context: Context, private val server: String) {
    private val client = sharedClient(context.applicationContext)

    fun installServiceWorkerCache() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)) return
        ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(object : ServiceWorkerClientCompat() {
            override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? = intercept(request)
        })
    }

    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        val url = request.url.toString()
        if (!WebShellPolicy.cacheableAsset(url, server, request.method)) return null
        return runCatching {
            val builder = Request.Builder().url(url)
            var response = client.newCall(builder.cacheControl(CacheControl.FORCE_CACHE).build()).execute()
            if (response.code == 504) {
                response.close()
                response = client.newCall(builder.cacheControl(CacheControl.FORCE_NETWORK).build()).execute()
            }
            val type = response.body?.contentType()
            if (response.code != 200 || response.header("Set-Cookie") != null || response.cacheControl.isPrivate || type == null ||
                type.toString().startsWith("text/html") || WebShellPolicy.origin(response.request.url.toString()) != WebShellPolicy.origin(server)) {
                response.close()
                return@runCatching null
            }
            val headers = response.headers.names().filterNot { it.equals("Content-Encoding", true) || it.equals("Content-Length", true) }
                .associateWith { response.header(it).orEmpty() } +
                ("X-LearnGraph-Asset-Cache" to if (response.cacheResponse != null) "HIT" else "MISS")
            WebResourceResponse("${type.type}/${type.subtype}", type.charset()?.name() ?: "UTF-8", 200, "OK", headers, response.body!!.byteStream())
        }.getOrNull()
    }

    companion object {
        @Volatile private var instance: OkHttpClient? = null
        private fun sharedClient(context: Context): OkHttpClient = instance ?: synchronized(this) {
            instance ?: OkHttpClient.Builder().cache(Cache(File(context.cacheDir, "web-assets-v1"), 64L * 1024 * 1024))
                .followRedirects(false).followSslRedirects(false)
                .connectTimeout(8, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build().also { instance = it }
        }
    }
}
