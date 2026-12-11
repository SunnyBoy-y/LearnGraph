# Android 0.16.1

This is a scoped patch on the 0.16.0 WebView application, not a migration to the
0.18 native conversation interface. The server and its configured TTS provider
are unchanged.

## Native Speech

- If Web Speech is unavailable, the configured server's top-level document gets
  a Web Speech-compatible adapter for Android TextToSpeech. Existing working
  browser speech is preserved. The current web UI's System Voice option and
  preview use this adapter without requiring a server deployment.
- Voices, language, rate, pitch, volume, queueing, cancel and start/end/error
  callbacks are supported. Long utterances are split below Android's input limit.
- Android has no native utterance pause operation. Pause stops speech; resume
  restarts at the latest reported word boundary, or the start of the current
  chunk on engines without boundary callbacks. A short repetition is possible.
- Voice identity includes language because vendor engines can reuse voice names.
  Engine initialization preserves the first pending request. Failure is surfaced
  as an error rather than a successful playback event.
- Navigation, backgrounding and WebView disposal cancel playback. Only the
  configured origin and main frame may use the message channel. No wildcard
  origin, microphone permission or audio upload is required for this adapter.
- Voice availability and whether synthesis requires a network depend on the
  installed system engine and voice package. Cloud TTS remains selectable.

## Cache And Lifecycle

- Startup waits for persisted connection/auth state and reopens the configured
  server directly. The server-switch shortcut still opens connection settings.
- Downloads are an overlay over the retained WebView. Closing downloads restores
  the same document, draft and scroll instead of rebuilding it.
- Network reconnection dispatches an online event. Only a failed main document is
  reloaded. Existing query refresh and stream reconnection stay owned by the web UI.
- A 64 MiB HTTP disk cache reuses public, content-hashed same-origin assets. It
  also covers network misses from the app's service worker. API responses,
  token-bearing URLs, private responses and authenticated downloads are excluded.
  Server no-store directives are respected by OkHttp. Different asset hashes
  request new content. X-LearnGraph-Asset-Cache reports HIT or MISS for diagnostics.
- A bounded, seven-day last-route cache in noBackupFilesDir is isolated by origin,
  token and workspace. Logout clears the active route. It does not contain tokens
  or conversation bodies. Existing web storage owns drafts and conversation data.
- A cold process still initializes a WebView and the web application. Offline
  cold startup depends on a previously cached HTML shell and data; arbitrary
  unvisited pages and generation are not promised to work offline.
- Notification polling has a seven-second total budget, four-second per-call
  budget, interruptible network work and a single-flight guard, preventing the
  unbounded goAsync broadcast observed in 0.16.0 from repeatedly causing ANRs.

## Validation

Use JDK 21 through JAVA_HOME and configure the local Android SDK path.

```powershell
node mobile/scripts/test-native-speech.mjs
mobile/native/gradlew.bat -p mobile/native :app:testDebugUnitTest :app:assembleDebug --offline --no-daemon
```

The native policy/state/deadline tests do not need a phone. The JS adapter tests
exercise the bundled adapter with a fake native transport; these are not proof
of audible device playback. Device verification must separately check native
start/end callbacks, cancellation, public asset cache hits and retained document
identity after background/download transitions. Never bypass biometric unlock
or clear user data for verification.
