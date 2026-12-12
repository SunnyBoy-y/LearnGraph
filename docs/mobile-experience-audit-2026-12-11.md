# LearnGraph mobile experience comparison, 2026-12-11

## Integration update

The concurrent Android integration has superseded the initial toolbar-only fix in the shared worktree. `WebAppScreen.kt` now omits both the extra server toolbar and the floating download control. `ConnectionSettingsBridge` and `NativeConnectionMenuItem` provide server settings in the existing avatar menu; download feedback is being integrated with system/local notifications by the Android repair work.

Do not restore the interim toolbar to satisfy obsolete tests. This chat updated its regression checks to the current design and added real React menu tests:

- `node --test mobile/native/tools/web-shell-chrome.test.mjs`: 15 passed. Four are source contracts and eleven exercise the actual legacy-menu script in JSDOM, including delayed menu mounting, duplicate prevention, activation, keyboard navigation, language, and non-native pages.
- From `frontend`, `npx vitest run src/features/mobile/native-connection-menu-item.test.tsx`: six passed against the actual React/Radix component, including menu dismissal and callback order.
- The earlier 13-check, 164-JUnit and successful-APK results below belong to the initial snapshot. They are not current integrated-build acceptance.
- The linked HTML's toolbar reconstruction is retained as historical evidence, not the current integrated implementation. A current same-device capture is still required.
- The phone repair chat was confirmed active through its live status and completion-wait handle. Do not infer it has finished merely from an unchanged phone screen or a wait timeout.
- A later read-only check found the installed app has changed externally to `0.16.4`, code `42`; the shared source version and shared debug-output metadata also say `0.16.4`. The earlier `0.16.1` screenshots are baseline history, not current-phone evidence. Matching version strings alone do not prove source/APK identity, especially while concurrent builds and installations are still running.
- The active repair chat is isolating its build after reporting concurrent APK-output replacement. This chat has not built or installed another candidate during that integration; wait for the candidate identity and phone ownership to stabilize before device acceptance.

## Scope and evidence

### Follow-up: concise model selection and voice UI

The user explicitly requested disabled modes instead of explanatory paragraphs, crossed-out tool-capability icons, and less dictation/voice housekeeping text. The shared web components now implement those requests:

- Response mode selection keeps existing model-availability rules and disables unavailable choices. Web search, sandbox and file-tool permissions are shown with icons; unsupported mode/tool combinations have a slash. These are mode eligibility indicators, not sandbox provisioning/readiness claims.
- Mode and reasoning descriptions are no longer persistent paragraphs. Undeclared reasoning configuration is a compact default value; supported reasoning stops and selection behavior are preserved.
- Dictation language and vocabulary saving are in an explicit options menu. Cleanup shows a single short processing state with an accessible skip action that still calls the original keep-transcription handler.
- Routine call states are concise and localized. Model-switch, preparation/pipeline and optional-tool details are behind an explicit details action. Fatal errors, playback recovery, connection retry and degraded-mode warnings remain visible.
- Noise calibration and playback diagnostics are inside the existing advanced-diagnostics disclosure, not repeated on the default voice surface.
- Actual-component preview: `http://127.0.0.1:18016/scripts/fixtures/mobile-compact-ui.html`. Its before-text layout is explicitly reconstructed; the after view uses the production selectors and voice components. It does not request microphone access or write real settings.
- The final focused suite passed 33 tests across seven files, including compact English states and preserved error messages. TypeScript checking and the final production frontend build passed. Browser interaction checks passed at 320, 394 and 1280 pixels, including unavailable Fast mode, slashed sandbox, vocabulary menu, deferred details, visible error recovery and no horizontal overflow. The build reports large-chunk warnings; no performance improvement is claimed.
- These changes have not been installed as a new APK or deployed by this chat. Actual Android audio and same-device motion comparison remain separate acceptance gates.

- Goal: compare the actual LearnGraph and ChatGPT apps on the user's phone, then iteratively improve layout, motion, and interaction quality.
- Device observed through ADB: Android, 1280 x 2772 physical pixels, density 520.
- Initial captured LearnGraph: `com.learngraph.mobile`, version `0.16.1`, code `32`, remote WebView shell. A later read-only check found `0.16.4`/code `42` installed by other work. Do not substitute the default 0.18.x native conversation UI or the old screenshots for the current package.
- Installed ChatGPT: `com.openai.chatgpt`, version `1.2026.286`, code `2628614`.
- Valid initial captures: `lg-ui-home.png` and `chatgpt-ui-home.png` in the current chat's `mobile-ui-comparison` visualization directory.
- The LearnGraph capture has no keyboard; the ChatGPT capture has the keyboard open. They establish component organization, not a controlled viewport-height or performance comparison.
- Later recording was interrupted by another test package becoming foreground (`com.learngraph.mobile.v016repair`). That recording and its mislabeled captures are not valid ChatGPT motion evidence. Do not repeatedly bring the apps forward while another workflow is using this phone.

## Findings and iteration status

### P0: Download overlay blocks composer actions

- [x] Observe the native floating download entry overlapping the right-hand voice actions in the real LearnGraph screenshot.
- [x] Initial snapshot: move downloads to the existing toolbar, keeping draft handoff and a capped task-count badge. This interim design and its 48dp toolbar were subsequently superseded by the integrated no-extra-toolbar design.
- [x] Current source: remove the bottom-end overlay and the duplicate toolbar, and preserve draft handoff when opening connection settings.
- [x] Replace obsolete toolbar-presence assertions with no-obstruction, connection-access, main-frame-origin and IME-avoidance contracts; add behavioral menu coverage.
- [ ] Install and exercise the candidate on the phone when it is available. Verify completed and active downloads, an empty download store, returning with a draft, and tapping both voice actions with the keyboard open and closed.

### P1: Duplicate navigation chrome

- [x] Observe a persistent server-address/settings row above the webpage's own navigation.
- [x] Integrated source moves connection settings into the existing avatar menu and removes the native server-address row.
- [x] Check both the React menu item and the old-server injection path at the DOM/component level.
- [ ] Verify recovery and server-switch discoverability on the phone, including an offline or incompatible server. Source and DOM tests are not device acceptance.

### P1: Composer hierarchy

- [x] Observe photo, goal, web-search status, attachment, sticker, and voice actions sharing the main input area.
- [ ] Compare identical idle, focused, populated, generating, and stopped states before changing visibility.
- [ ] Consider context-dependent status chips and progressive disclosure through the existing plus menu. Preserve LearnGraph's goal/progress identity instead of copying ChatGPT's full feature structure.

### P1: Motion continuity

- [x] Check current source, not older README constants: `frontend/src/styles/motion.css` and `WebMotionContract.kt` currently use 150ms menus, 240ms panels, and 260ms dialogs, with reduced-motion handling.
- [ ] Record matched keyboard open/close, sidebar open/close/reversal, and menu open/dismiss operations at least three times per app without other foreground activity.
- [ ] Inspect finger following, reversal from the current position, IME/composer synchronization, reading-anchor preservation, and reduced-motion behavior.
- [ ] Measure timing from the controlled recordings. Source constants are not device measurements, and screenshots do not establish springs, frame rate, or haptics.

### P2: Message feedback and scrolling

- [ ] Compare streaming, stop, copy, error, and retry states using explicitly approved test messages.
- [ ] Check that reading older content is not interrupted by forced scrolling and that activity labels represent real execution events.

## Initial snapshot verification (historical)

- `node --test mobile/native/tools/web-shell-chrome.test.mjs mobile/native/tools/native-download.test.mjs`: 13 passed, 0 failed. Five are new structural contracts; eight cover the existing download bridge.
- From `mobile/native`, with process-local `JAVA_HOME=C:\Program Files\Java\jdk-21`: `gradlew.bat :app:testDebugUnitTest :app:assembleDebug -PwebShell=true --no-daemon` succeeded.
- JUnit result XML: 164 tests, 0 failures, 0 errors, 0 skipped. Existing deprecation and Kotlin warnings remain.
- Initial build with the machine's JDK 25 failed before compilation; using JDK 21 fixed that environment issue without changing global settings.
- The current worktree produces the web-shell 0.16.2/code-40 APK. That version setting was already present and was not changed for this UI fix.
- Local comparison HTML includes actual screenshots and a clearly labeled after-layout reconstruction. Browser checks passed at 1280px and 390px, across eight theme/keyboard states, with no page errors or horizontal overflow. These checks do not prove native rendering or keyboard animation.
- No APK was installed, no production deployment was changed, and no chat messages were sent in this iteration.

## Remaining acceptance gate

The overall goal is not complete. Completion requires controlled same-device motion comparison, real Android acceptance of the code change, and subsequent layout/interaction improvements based on those observations. Compiling the APK and checking a reconstruction are not substitutes for that gate.

### Verified device blocker

The latest read-only check still finds `com.learngraph.mobile.v016repair/BatchPhotoActivity` in the foreground. The regular installed app remains LearnGraph `0.16.4` / code `42`, and the chat titled `修复LearnGraph拍照闪退与语音连接` is still active. This device/build ownership conflict has persisted across multiple goal turns.

This chat is not interrupting that work, switching the phone, rebuilding an APK, or installing another candidate. The goal is blocked on an exclusive, stable phone-testing window, not complete and not paused at the user's request. Resume when the repair/installation workflow has finished or the user has explicitly arranged that exclusive window.

Remaining work includes confirming the deployed UI/candidate identity, recording matched LearnGraph/ChatGPT keyboard and panel interactions, and exercising the concise model/voice controls on the actual device. The local component preview and its passing checks do not discharge these requirements.
