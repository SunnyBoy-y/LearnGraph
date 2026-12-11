package com.learngraph.mobile

import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.Button
import android.view.ViewGroup
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.fragment.app.FragmentActivity
import com.learngraph.mobile.util.PermissionGate
import com.learngraph.mobile.util.PhotoCapture
import com.learngraph.mobile.util.WebMicPermissionBridge
import com.learngraph.mobile.util.parseTrustedOrigin
import java.io.File

/** Debug-only, shell-guarded fixture: never logs in or uploads camera/microphone data. */
class StabilityHarnessActivity : FragmentActivity() {
    lateinit var page: WebView
    private var zoomProbe: CameraZoomProbe? = null
    private var galleryFixture: GalleryFixture? = null
    private val mic = WebMicPermissionBridge({ this }, { listOfNotNull(parseTrustedOrigin("https://native-test.invalid")) })

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.getBooleanExtra("prepare_gallery", false)) {
            galleryFixture = GalleryFixture(applicationContext).also { it.create() }
        }
        if (intent.getBooleanExtra("probe_zoom", false)) {
            zoomProbe = CameraZoomProbe(File(requireNotNull(getExternalFilesDir("stability-tests")), "zoom-state.json"))
                .also { application.registerActivityLifecycleCallbacks(it) }
        }
        PhotoCapture.init(this)
        PermissionGate.install(this)
        page = WebView(this)
        page.settings.javaScriptEnabled = true
        page.settings.mediaPlaybackRequiresUserGesture = false
        page.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String?) {
                if (intent.getBooleanExtra("open_camera", false)) {
                    intent.removeExtra("open_camera")
                    view.evaluateJavascript("window.__lgPhotoCallback=window.capturePhotoCallback;window.LearnGraphNative.takePhoto();", null)
                }
            }
        }
        page.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: android.webkit.PermissionRequest) = mic.onPermissionRequest(request)
            override fun onPermissionRequestCanceled(request: android.webkit.PermissionRequest) = mic.onPermissionRequestCanceled(request)
            override fun onShowFileChooser(webView: WebView, callback: android.webkit.ValueCallback<Array<android.net.Uri>>, params: FileChooserParams): Boolean {
                PhotoCapture.launch(this@StabilityHarnessActivity, callback)
                return true
            }
        }
        page.addJavascriptInterface(object {
            @JavascriptInterface fun photoDelivered(id: String) = PhotoCapture.photoDelivered(id)
            @JavascriptInterface fun takePhoto() = PhotoCapture.launch(this@StabilityHarnessActivity)
            @JavascriptInterface fun report(json: String) {
                val directory = getExternalFilesDir("stability-tests") ?: return
                directory.mkdirs()
                File(directory, "state.json").writeText(json)
            }
        }, "LearnGraphNative")
        PhotoCapture.setWebView(page)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        fun control(label: String, action: () -> Unit) {
            root.addView(Button(this).apply { text = label; setOnClickListener { action() } },
                LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        control("批量拍照") {
            page.evaluateJavascript("window.__lgPhotoCallback=window.capturePhotoCallback;window.LearnGraphNative.takePhoto();", null)
        }
        control("文件输入拍照") {
            PhotoCapture.launch(this, android.webkit.ValueCallback { uris ->
                page.evaluateJavascript("window.selectedFiles=${uris?.size ?: 0};showStatus();", null)
            })
        }
        control("麦克风测试") { page.evaluateJavascript("runMicrophones().finally(showStatus);", null) }
        control("双向音频测试") { page.evaluateJavascript("runDuplex().finally(showStatus);", null) }
        root.addView(page, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        ViewCompat.requestApplyInsets(root)
        page.loadDataWithBaseURL("https://native-test.invalid/", """
            <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
            <title>Native stability regression</title>
            <style>body{margin:16px;font-family:sans-serif}button{display:block;margin:8px 0;min-height:44px}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>
            <input id="files" type="file" accept="image/*" capture multiple style="display:none">
            <pre id="status"></pre>
            <script>
            window.received=0;window.cancelled=0;window.inFlight=0;window.maxInFlight=0;
            window.maxDataLength=0;window.invalidImages=0;window.selectedFiles=0;
            window.showStatus=function(){
              var result={received:window.received,cancelled:window.cancelled,maxInFlight:window.maxInFlight,
                maxDataLength:window.maxDataLength,invalidImages:window.invalidImages,selectedFiles:window.selectedFiles,
                microphones:window.microphones,liveTracks:window.liveTracks,microphoneError:window.microphoneError,
                duplexDone:window.duplexDone,duplexError:window.duplexError,duplexBytes:window.duplexBytes};
              var json=JSON.stringify(result);document.getElementById('status').textContent=json;
              window.LearnGraphNative.report(json);
            };
            document.getElementById('files').onchange=function(){window.selectedFiles=this.files.length;showStatus();};
            window.capturePhotoCallback=async function(data){
              if(data===null){window.cancelled++;showStatus();return;}
              window.inFlight++;window.maxInFlight=Math.max(window.maxInFlight,window.inFlight);
              window.maxDataLength=Math.max(window.maxDataLength,data.length);
              if(!data.startsWith('data:'+'image/jpeg;base64,'))window.invalidImages++;
              await new Promise(function(resolve){setTimeout(resolve,100);});
              window.received++;window.inFlight--;showStatus();
            };
            window.runMicrophones=async function(){
              window.microphones=0;window.liveTracks=0;window.microphoneError=null;
              try{for(var i=0;i<20;i++){
                var stream=await navigator.mediaDevices.getUserMedia({audio:true});
                if(!stream.getAudioTracks().some(function(t){return t.readyState==='live';}))throw Error('No live input');
                stream.getTracks().forEach(function(t){t.stop();});
                window.liveTracks+=stream.getTracks().filter(function(t){return t.readyState==='live';}).length;
                window.microphones++;
              }}catch(error){window.microphoneError=String(error);}
            };
            window.runDuplex=async function(){
              window.duplexDone=false;window.duplexError=null;
              var stream=null,secondStream=null;
              var peers=[new RTCPeerConnection({iceServers:[]}),new RTCPeerConnection({iceServers:[]})];
              var pending=[[],[]];
              peers.forEach(function(peer,index){peer.onicecandidate=function(event){
                if(!event.candidate)return;
                var other=1-index;
                if(peers[other].remoteDescription)peers[other].addIceCandidate(event.candidate).catch(function(){});
                else pending[other].push(event.candidate);
              };});
              try{
                stream=await navigator.mediaDevices.getUserMedia({audio:true});
                stream.getTracks().forEach(function(track){peers[0].addTrack(track,stream);});
                secondStream=new MediaStream(stream.getTracks().map(function(track){return track.clone();}));
                secondStream.getTracks().forEach(function(track){peers[1].addTrack(track,secondStream);});
                await peers[0].setLocalDescription(await peers[0].createOffer());
                await peers[1].setRemoteDescription(peers[0].localDescription);
                await peers[1].setLocalDescription(await peers[1].createAnswer());
                await peers[0].setRemoteDescription(peers[1].localDescription);
                for(var side=0;side<2;side++)for(var candidate of pending[side])await peers[side].addIceCandidate(candidate);
                for(var wait=0;wait<200&&!peers.every(function(peer){return peer.connectionState==='connected';});wait++)
                  await new Promise(function(resolve){setTimeout(resolve,50);});
                if(!peers.every(function(peer){return peer.connectionState==='connected';}))throw Error('Local peers did not connect');
                await new Promise(function(resolve){setTimeout(resolve,5000);});
                var received=[];
                for(var peer of peers){var bytes=0;(await peer.getStats()).forEach(function(report){
                  if(report.type==='inbound-rtp'&&(report.kind==='audio'||report.mediaType==='audio'))bytes+=report.bytesReceived||0;
                });received.push(bytes);}
                window.duplexBytes=received;
                if(received.some(function(bytes){return bytes<=0;}))throw Error('Missing bidirectional audio');
              }catch(error){window.duplexError=String(error);}
              finally{
                peers.forEach(function(peer){peer.close();});
                if(stream)stream.getTracks().forEach(function(track){track.stop();});
                if(secondStream)secondStream.getTracks().forEach(function(track){track.stop();});
                window.duplexDone=true;
              }
            };
            showStatus();
            </script>
        """.trimIndent(), "text/html", "UTF-8", null)
    }

    override fun onResume() {
        super.onResume()
        PermissionGate.activate(this)
    }

    override fun onDestroy() {
        galleryFixture?.close()
        zoomProbe?.let { application.unregisterActivityLifecycleCallbacks(it) }
        mic.dispose()
        PhotoCapture.detach(page)
        PhotoCapture.release(this)
        PermissionGate.release(this)
        page.destroy()
        super.onDestroy()
    }
}
