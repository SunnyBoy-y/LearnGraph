# English Learning: Incremental Improvements

## Scope And Compatibility

- Study CETPath's interaction patterns, then adapt only where LearnGraph already has a natural entry point.
- Preserve current navigation, study records, storage formats, review scheduling and non-English workflows.
- Keep new learning modes opt-in. Do not add a separate exam system, copy a word bank, or import copyrighted study material.
- Keep implementation, component-preview verification and deployment verification distinct.

## Reference Snapshot

- Repository: https://github.com/luohui1/CETPath
- Inspected on: 2026-12-11
- Commit: `5913b42672cbf6fb182552d3c2395803d0e1a5fd`
- Primary entrypoints inspected: `README.md`, `src/studio/SentenceAudioBar.tsx`, `src/pages/ListeningDrill.tsx` (the text/blind mode boundary and explicit reveal action), `src/exam/WordCard.tsx` (word/sentence question actions), and `src/lib/contextSense.ts` (sense tied to a word and its sentence).
- Useful patterns: context-preserving vocabulary explanations, focused repeat listening, hidden-answer self-testing, and revisiting mistakes instead of treating one correct guess as mastery.
- These iterations implement LearnGraph-native behavior, not copied CETPath source or data.
- Continued reference inspection on 2026-12-12: `src/lib/db.ts` (`VocabSource` keeps sentence, source title and contextual sense) and `src/pages/Review.tsx` (source-context examples in review), at the same pinned commit.

## Iteration 1: A/B Audio Repeat

Existing path: document/file audio preview -> `AudioLearningPlayer`.

- Mark the current playback position as A, then B. B must be at least 0.5 seconds after A.
- Completing a range enables repeat without starting a paused recording.
- Repeat can be switched off while retaining the markers, or cleared entirely.
- Seeking outside the marked range exits repeat, leaving ordinary seeking and the existing restart control intact.
- Marking a new A starts a new range. Changing the source clears both markers.
- Native media playback remains authoritative; the existing global/visibility preview-pause controller is respected.
- Playback speed and volume remain available. No backend request, migration, account preference or learning-record write is added.
- Constrain the existing filename heading to the player width; a long filename previously overflowed at 320px.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/components/resources/audio-learning-player.test.tsx
npm run typecheck
npm run build
node scripts/test-audio-study-browser.mjs
```

The browser check expects a Vite server on `http://127.0.0.1:5338`, overridable with `LEARNGRAPH_AUDIO_STUDY_URL`.
Open `/scripts/fixtures/audio-study.html` for the actual player with locally generated WAV test tones, or choose a personal audio file.
The `before` state reconstructs the previous appearance by hiding the added repeat controls and undoing the local filename width constraint. It is not an old deployed application.
The fixture is not a new application route and is not included in the production entry bundle.

### Verification On 2026-12-11

- Red/green check: the original player passed its existing test and failed all six new repeat tests before implementation; all seven player tests now pass.
- Focused player, file-preview loading/content and preview-pause controller suites: 27 tests passed across four files.
- `npm run typecheck`: passed.
- `npm run build`: passed; Vite reported plugin timing and large dependency-chunk warnings.
- Browser: 1440px, 390px and 320px, each in light and dark themes. All six combinations passed real WAV playback, repeated A/B returns at 1.5x, pause/resume, seeking out, clear, source replacement and English-control checks. No page errors or post-change horizontal overflow.
- Screenshots and browser results: `artifacts/english-audio-study/`.
- Preview origin: `http://127.0.0.1:5338`. This is the LearnGraph checkout's dedicated Vite preview, not another project's existing port.
- Not verified: deployed-service end-to-end behavior, the full application test suite, remote long-file playback and platform-specific mobile WebViews.
- No database migration, production service restart, commit or push was performed.

## Iteration 2: Blind Listening And An Independent Dictation Draft

Existing path: document learning page -> audio preview -> ASR transcript.

- Extract the existing transcript rendering into `AudioTranscriptPanel` without changing the transcription API or persisted record schema.
- Keep the existing transcript visible by default. Opt into blind listening through a two-mode control.
- In blind mode, remove the reference text from the DOM, not merely blur or recolor it.
- Keep an independent, temporary dictation draft. Checking and hiding the reference, switching modes and switching the mobile reader/chat pane preserve that draft.
- Explicitly checking the transcript reveals the saved ASR text without modifying it or the draft. It is an ASR reference, not a guaranteed answer key; no automatic score or mastery update is invented.
- A changed ASR result does not silently reveal new reference text during blind practice. A different file/workspace resets temporary practice state through the existing keyed workspace boundary.
- Saved completed transcripts remain readable and usable for practice when the ASR Provider is missing or realtime-only. Provider configuration controls creating a new transcription, not access to an existing result.
- Queued transcription jobs disable duplicate submissions and continue the existing polling lifecycle until the status changes.
- Practice mode does not make ASR/model calls, save drafts, write learning records or change playback authority. The existing player and its A/B loop remain in place.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/components/resources/audio-transcript-panel.test.tsx src/features/resources/document-learning-page.test.tsx src/components/resources/audio-learning-player.test.tsx src/components/resources/file-preview-loading.test.tsx src/components/resources/file-preview-content.test.tsx src/lib/preview-pause-controller.test.tsx
npm run typecheck
npm run build
node node_modules/vite/bin/vite.js --config scripts/fixtures/audio-transcript-study.vite.config.mjs
node scripts/test-audio-transcript-study-browser.mjs
```

The dedicated fixture server listens on `http://127.0.0.1:5339`. Open `/scripts/fixtures/audio-transcript-study.html`.
It renders the actual `DocumentLearningPage`, `FilePreviewContent`, audio player and transcript panel with isolated, read-only API fixtures and a local synthetic WAV stream. It does not contact the production backend or an ASR Provider.
The audio is generated test tones and the transcript is authored test text; they are not a real transcription pair.
The `before` comparison reconstructs the prior visible transcript layout by hiding the newly added mode control and its layout gap; it is not an old deployment.
Screenshots and browser results are in `artifacts/english-blind-listening/`.

### Verification On 2026-12-11

- Red/green: both new page-level regressions first failed because saved transcripts were hidden without a usable stored-ASR Provider. Both now pass.
- Transcript panel plus document-page tests: 16 passed. Expanded player, preview loading/content and pause-controller regression run: 43 passed across six files.
- `npm run typecheck`, focused `oxlint`, and `npm run build`: passed. The build retains Vite plugin-timing and large dependency-chunk warnings.
- Real-page browser checks: desktop 1440px and mobile 390px/320px, light/dark, with English controls exercised. All six combinations passed native audio repeat, independent draft/reveal flow, mobile pane switching, different-file isolation, no page errors and no horizontal overflow.
- Six additional browser scenarios passed: missing Provider, realtime-only Provider, queued-to-completed polling, read-error reload, empty transcript and failed transcription.
- All practice flows produced zero transcription requests and zero other API writes in the read-only fixture.
- Not verified: deployed-service behavior, actual remote-ASR quality/latency, the full application test suite and native mobile WebViews. Temporary drafts are intentionally not persisted across page reloads.
- No database migration, learning-scheduler change, production restart, commit or push was performed.

## Iteration 3: Context-First English Reading Questions

Existing path: indexed document -> native text selection -> selection toolbar -> existing document chat.

- Add a compact English-reading menu to likely-English selections of up to 2,000 characters. This is a conservative UI heuristic, not a language classifier. Non-English selections keep the original toolbar.
- Offer two explicit actions: meaning in context and sentence structure. The actions prepare an editable question; they do not send it or create a chat session automatically.
- Keep the exact selected text as the main source target and retain file, revision, chunk, locator and selection-hash handling in the existing document chat pipeline.
- Where a selected target occurs uniquely in its indexed chunk, include a bounded neighboring excerpt in the draft. Label it as index-derived context still requiring source verification. Do not choose a sentence when the target occurs multiple times or does not match.
- Keep prior references when promoting the new reading target to the primary selection. Do not discard a learner's existing question: English-reading seeds append once, and provider changes or equivalent prop refreshes do not overwrite later edits.
- Suppress the generic selection question when a focused reading question is supplied. Original translation seeds retain their replace behavior; existing explicit auto-submit consumers remain supported.
- Require a source revision, either from the revision list or an indexed chunk, before enabling the new menu. Do not bypass the original resolver or backend verification/fallback behavior.
- Keep Escape dismissal and focus restoration native to the menu; closing and reopening it retains the selection toolbar.
- Existing copy, ordinary AI question, translation, annotation, bookmark and independent explanation actions remain available. No dictionary corpus, new storage schema, review scheduler or automatic learning-record write is introduced.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/english-reading.test.ts src/features/resources/document-chat-panel.test.tsx src/features/resources/document-learning-page.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build
node scripts/test-english-reading-browser.mjs
```

The browser fixture uses the LearnGraph Vite server on `http://127.0.0.1:5338`, overridable through `LEARNGRAPH_ENGLISH_READING_URL`.
Open `/scripts/fixtures/english-reading.html` for the actual document page and PDF.js renderer with authored two-page PDF text and isolated API responses.
The `before` mode reconstructs the former toolbar appearance by hiding only the new English-reading trigger. It is not an old deployment.
The fixture captures outgoing message requests and returns an explicitly synthetic response; it does not call a model or production service. Existing reading-position writes are accepted only inside the fixture.
Screenshots and request-shape results are saved under `artifacts/english-close-reading/`.

### Verification On 2026-12-11

- Red/green: append-mode draft preservation failed before the seed change; Escape focus restoration failed while close autofocus was suppressed. Both regressions now pass.
- Expanded regression run: 74 tests passed across eight files, including context-question helpers, reader integration, document chat, both listening additions, preview loading/content and preview-pause control. Tests were run serially with a 20-second per-test timeout on this Windows host.
- Final `npm run typecheck`, focused `oxlint` and `npm run build` passed after the last source change. Vite still reports plugin timing and large dependency-chunk warnings.
- Six complete browser flows passed at 1440px, 390px and 320px, in light and dark themes. They use actual PDF.js text-layer ranges, the real selection handler, native dropdown menus and the real document composer.
- Each complete flow checked context-focused draft preparation, preserved prior questions/references, provider switching without draft replacement, Escape/reopen, explicit message send, correct source identity, and SHA-256 of the exact selection. Menus/toolbars stayed in the viewport with no horizontal overflow or page errors.
- Each viewport also checked disabled actions before indexing and English action labels/questions. Preparing either action caused zero model requests and zero session creations; the explicit send caused exactly one synthetic model request.
- Browser request checks are fixture-level client evidence. No production service, real model or user learning records were modified, and no commit or push was performed.

### Acceptance Boundaries

Source identity and SHA-256 checks in this fixture validate the client request payload, not a deployed server's acceptance of the source.
The existing backend verification/degradation path was inspected and left unchanged. Actual remote-model explanation quality, deployed-service behavior, native mobile WebViews and the full application suite require separate validation.

## Iteration 4: Source-Bearing Vocabulary Notes And Manual Self-Review

Existing path: indexed PDF selection -> English-reading menu -> shared reading-note editor -> existing reading marks panel.

- Add an explicit vocabulary-note action for PDF selections with real page/rectangle geometry. Opening or cancelling the editor does not save anything.
- Keep the selected text, page and coordinates unchanged. Where unique indexed context exists, retain a bounded excerpt and its source title/revision/chunk identity; omit ambiguous context instead of guessing a sentence or chunk anchor.
- The learner supplies the contextual meaning in an initially empty editor. Save remains explicit and uses the existing note length limits and write-failure behavior.
- Persist vocabulary as `kind: "note"` with optional versioned `vocabulary` metadata. The meaning stays in the existing `note` field. Existing keys, accounts/workspaces/files, ordinary notes, long legacy annotations, bookmarks, highlights and unknown metadata remain supported without a migration or rewrite-on-read.
- Unrecognized vocabulary metadata falls back to an ordinary note, rather than invalidating or dropping its base record.
- Add a vocabulary filter and an optional self-review action to the shared marks panel. It appears only when vocabulary notes exist, respects the current search/filter, and keeps source-page ordering.
- Manual self-review shows the target and original context, hiding the meaning in the review dialog until explicitly revealed. Previous/next navigation hides the next answer, and an externally edited meaning is not silently revealed.
- Source navigation returns to the stored page and rectangle. Editing changes only the meaning; original selection, context and coordinates are retained. Reloading the page preserves explicitly saved notes in the current browser.
- Both the full document page and library quick reader use the same marks panel and editor. The creation action is in the full document page's English-reading menu; both readers can review and edit saved vocabulary notes.
- This is a local manual recall aid, not a new spaced-repetition scheduler. It does not grade answers, mark mastery, create model requests or modify existing practice/review evidence.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/reader-vocabulary.test.tsx src/features/resources/reader-marks-panel.test.tsx src/features/resources/reader-marks.test.tsx src/features/resources/document-learning-page.test.tsx src/features/resources/file-workspace.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build
node scripts/test-reader-vocabulary-browser.mjs
```

The browser check reuses the real-PDF fixture on `http://127.0.0.1:5338/scripts/fixtures/english-reading.html?vocabulary`.
`beforeVocabulary` reconstructs the previous appearance by hiding only the added creation/review controls, not by loading an old deployment.
The browser exercises actual local-storage saves for a synthetic file in an isolated browser context. Its authored PDF and API responses are fixtures; no production service or model is contacted.
Screenshots and results are saved under `artifacts/english-vocabulary-notes/`.

### Verification On 2026-12-12

- Red/green: the two new panel/editor tests failed before implementation while the six existing tests passed. The shared vocabulary editor and recall flow now pass.
- Focused vocabulary, mark storage, panel/editor, full-reader and library-reader suites: 46 tests passed across five files.
- Expanded regression run: 111 tests passed across 12 files, including all prior listening and English-reading additions. Final typecheck, scoped lint and production build passed. Vite retains plugin-timing and large dependency-chunk warnings.
- Real-PDF browser flows passed at 1440px, 390px and 320px in light/dark themes: explicit save/cancel, immutable selection and source geometry, preserved legacy custom metadata, edit and reload, hidden/revealed meanings, next-card hiding and source-page navigation.
- All six flows also injected a local-storage quota failure: the dialog and draft stayed open, with saved records unchanged. Self-review/reveal did not write notes; no model requests or sessions were created.
- Each viewport separately passed English controls and saving without any configured model Provider. No page errors or horizontal overflow were observed; review dialogs and content fit the viewport.
- Existing tests also cover account/workspace/file isolation, cross-view storage updates, malformed old storage, long legacy notes and stale edits after deletion. Optional unrecognized vocabulary metadata falls back to ordinary-note behavior and is not discarded.
- Browser fixtures do not validate deployment, cloud synchronization, real model output quality, native mobile WebViews or global mastery/scheduling behavior. No migration, production restart, commit or push was performed.

### Verification Boundaries

Notes are local to the current browser/origin and the existing account/workspace/file namespace. No cloud synchronization or global learning progress is claimed.
The saved context is a client index snapshot, not proof that a deployed backend has verified the quote. The selected original text and physical source location remain separate from the learner's editable meaning.
Native mobile WebViews, deployed-service behavior, full-suite acceptance and scheduling practice from these notes require separate validation.

## Iteration 5: Provider-Supplied Segment Timeline And Repeat

Existing path: compatible stored-ASR response -> existing transcription record -> audio document preview -> existing A/B player.

- The compatible ASR client already requests `verbose_json`. Retain its optional `segments` instead of discarding supplied timing; do not change the outgoing request or ask a model to estimate alignment.
- The inspected official OpenAI Python SDK `TranscriptionSegment` contract defines `start` and `end` in seconds: `https://raw.githubusercontent.com/openai/openai-python/main/src/openai/types/audio/transcription_segment.py`.
- Add an optional immutable segment tuple to the internal result port, preserving existing positional fields/defaults. Text-only and input-audio chat responses continue to work without segment metadata.
- Validate numeric finite nonnegative intervals, positive length, nonblank text and known source duration. Ignore invalid optional rows, including integers too large for float conversion, without losing valid transcript text. Sort provided intervals, but do not merge, stretch, split or infer them from prose.
- Persist normalized data under optional `provider_trace.transcript_timeline` (`version: 1`, `source: "provider"`, `segments: [{start, end, text}]`). No table, top-level response-schema, billing or transcription-lifecycle migration is introduced. Existing trace metadata and legacy rows remain readable.
- Keep the full original transcript and add a collapsed segment timeline only when explicit compatible timing data exists. Unknown versions or absent timing remain ordinary text; no automatic retranscription or backfill occurs.
- Timeline controls use the native player in their own preview. Locate preserves pause/play state; explicit repeat sets the existing A/B range and starts playback only when the preview-pause policy permits it. Global suspension cannot be bypassed through a segment action.
- Validate against native media duration again. Out-of-bounds controls are disabled rather than clamping data into a seemingly valid range. Segments shorter than the player's existing 0.5-second loop minimum remain locatable, but are not lengthened for repeat.
- Paginate long timelines 25 segments at a time and highlight the active segment from native media time. Playback rate, volume, manual A/B controls and source-change reset behavior remain authoritative.
- Blind listening removes timeline text with the other reference content until explicitly revealed. A changed reference trace hides newly supplied reference content again without replacing the learner's draft.

### Reproducible Checks

From `backend`:

```powershell
.venv/Scripts/python.exe -m pytest tests/unit/test_transcription_timeline.py tests/api/test_audio_timeline_http.py tests/api/test_files_http.py -q --junitxml=test-results/transcription-timeline-regression.xml
```

From `frontend`:

```powershell
npm test -- src/lib/audio-timeline.test.ts src/components/resources/audio-study-player.test.tsx src/components/resources/audio-transcript-timeline.test.tsx src/components/resources/audio-learning-player.test.tsx src/components/resources/audio-transcript-panel.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build
node scripts/test-audio-timeline-browser.mjs
```

Preview: `http://127.0.0.1:5339/scripts/fixtures/audio-transcript-study.html?timed`.
`beforeTimeline` reconstructs the earlier view by hiding only the added timeline. The preview uses authored text, supplied fixture intervals and locally generated WAV tones, not a real ASR/audio alignment example or production service.
Screenshots and browser results are in `artifacts/english-audio-timeline/`; backend test results are in `backend/test-results/transcription-timeline-regression.xml`.

### Verification On 2026-12-12

- Red/green: a verbose-JSON provider response lost all supplied segments before the port/parser change; the new provider test now retains them while preserving text and request shape. A separate probe reproduced an overflowing optional integer raising `OverflowError`; this is now filtered safely and covered by regression tests.
- Backend: 28 tests passed across segment normalization/provider parsing, optional trace persistence, authenticated response compatibility, workspace isolation and existing file HTTP endpoints. The tests used the repository's scratch-database isolation, not the real database. Existing dependency deprecation warnings remain.
- Frontend: 120 tests passed across 15 suites, including the prior listening, reading and vocabulary additions, plus timeline parsing, pagination, playback ownership and blind-reference boundaries. Scoped lint, typecheck and production build passed; Vite retains plugin-timing and large dependency-chunk warnings.
- Final browser checks passed at 1440px, 390px and 320px in light/dark themes: native 1.5x repeat, locate without autoplay, active segment, manual A/B synchronization, global pause, blind/draft flow, source reset and explicit first repeat from the new source's one-second cue.
- Each viewport also checked English controls, cached timing without an ASR Provider, invalid native-duration ranges, absent metadata and unknown-version fallback. No page errors, horizontal overflow, model requests or API writes were observed in these playback flows.
- The original no-timeline/ordinary A/B browser suite also passed all 12 scenarios. Its first run exposed a fixture's rapid-seek race, independently reproduced with a bare HTML audio element. The harness now waits for native seek completion instead of dispatching premature time updates; no production playback workaround was added for that harness issue.
- The preview uses synthetic WAV tones and authored timing data. Real remote-ASR accuracy, timing quality and production deployment are not established by these tests. No production restart, migration, commit or push was performed.

### Acceptance Boundaries

Only the inspected compatible verbose-JSON segment contract is normalized by the current provider adapter. Other providers/transports remain text-only unless their implementation supplies this normalized port data; no undocumented timestamp converter was invented.
The browser checks use synthetic timing fixtures. Actual remote-ASR alignment accuracy, provider-specific formats, deployed-service behavior, native mobile WebViews and full-suite acceptance require separate validation.
No model is called by locating, repeating or revealing a saved timeline. No production restart, data migration, mastery update, commit or push is part of this iteration.

## Iteration 6: Explicit Source-Material Practice Handoff And Scoped Batch Reuse

Reference: CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/pages/Review.tsx` (personal source sentences take priority in contextual recall) and `src/exam/WordCard.tsx` (explicit source-bearing saves). The adaptation keeps source context connected to later practice without importing CETPath's scheduler, exam content or implementation.

Existing path: saved vocabulary note -> existing graph/node association dialog -> existing free-practice page -> existing exercise generation/session endpoints.

- Preserve the ordinary "confirm link" action. Add a separate "link and practice with source" command only for recognized vocabulary notes. The user chooses the graph/node; navigation happens only after the existing resource-link request succeeds. Opening, cancelling or a failed link does not change the note or start practice.
- Pass only the chosen node and source file identity in the practice-page query. The learner's personal meaning is not sent as an answer key, and no unsupported vocabulary-focus field is invented. Existing resource-link metadata remains user-authored context, not grading evidence.
- Preselect a source only after the workspace-scoped file list confirms that it is indexed. Apply this preset once, retaining the user's subsequent removal. Missing/unindexed sources require another selection or an explicit dismissal instead of quietly turning into ordinary practice. A failed file-list request has a retry path.
- With explicit reference materials, generation and session creation remain separate user commands. Starting is disabled until a batch matches the current selected nodes, files, question type, difficulty and count. Configuration changes cannot reuse a differently scoped batch.
- Retain all generated batch IDs across nodes through optional `generation_batch_ids`; keep the existing scalar `generation_batch_id` supported. No schema migration is required.
- On the server, a requested batch cannot silently fall back to the question bank. Missing/foreign batches, mismatched nodes/type/difficulty/materials and incompatible practice modes are rejected before session writes or generation. Explicit file/collection scope is resolved and current source-file availability is checked again.
- A valid saved batch requires no model call, including when no model Provider is configured. A short batch produces an honest shortage warning and uses only its available questions; it is not refilled with unrelated questions or newly generated questions.
- Ordinary unscoped, scheduled, wrong-book and node-practice selection/generation remain on their existing paths. Requests that combine material scope with no generated batch now receive an explicit "generate first" conflict instead of potentially serving unrelated cached questions.
- Keep the existing per-action generation budget: at most five nodes and ten questions. Reject larger configurations with a concrete message instead of silently slicing nodes/counts. Distribute the requested count exactly across selected nodes, with at least one question per node, without adding extra model calls.
- Resource linking, batch-session creation, session reads and an unanswered reveal do not create answer records or mastery evidence, change mastery state/stars, or reschedule review. Genuine answers continue through the unchanged evaluation/evidence flow.

### Reproducible Checks

From `backend`:

```powershell
.venv/Scripts/python.exe -m pytest tests/api/test_practice_batches.py tests/api/test_practice_http.py tests/api/test_practice_audit_fixes.py tests/api/test_practice_plan_generation.py -q --junitxml=test-results/practice-source-batches.xml
```

From `frontend`:

```powershell
npm test -- src/features/practice/practice-free-tab.test.tsx src/features/resources/document-learning-page.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-source-practice-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?practiceHandoff`.
Add `practiceOnly` for the already-preselected free-practice screen. The fixture supplies authored vocabulary, a synthetic PDF and isolated API responses. It mounts the actual document and practice-center components; the post-create destination is a labelled simulated session response, not a live practice session.
`beforeHandoff` reconstructs the prior association dialog by hiding only the added command. The before/after screenshots use the same viewport and note. Screenshots and browser checks are in `artifacts/english-source-practice/`.

### Verification On 2026-12-12

- Red/green: nonexistent and foreign batch IDs initially returned HTTP 201 with unrelated existing questions. Both now return HTTP 409 with unchanged exercise/session/learning-state snapshots. The preselection, all-batch retention, configuration invalidation and honest-generation-limit tests also failed before the frontend implementation.
- Backend: 35 tests passed across new batch/material/link-read checks and the existing practice HTTP, audit-fix and plan-generation suites. Tests use the repository's process-local scratch database, not user data. Existing dependency deprecation warnings remain.
- Frontend: 132 tests passed across 17 suites, including all prior listening/reading/vocabulary additions, the new practice handoff/configuration behavior and the existing model-setting link. Scoped lint, typecheck and production build passed. Vite retains plugin-timing and large dependency-chunk warnings.
- Browser: all six complete flows passed at 1440px, 390px and 320px, in light/dark themes. Checks cover cancel/no writes, preserved ordinary association, explicit handoff, exact cross-node generation counts, reference/config changes, all-batch reuse, explicit session creation, unchanged notes and no page errors or horizontal overflow.
- Each viewport also passed English controls, a failed association retaining the dialog/note, unavailable-source dismissal requiring a choice and generation failure creating no session. These are isolated client fixture checks; backend batch/auth behavior is covered separately by the HTTP tests.
- The existing vocabulary browser suite also passed at all three widths in light/dark themes, including explicit save/cancel, legacy metadata preservation, edit/reload, manual recall/reveal, source navigation and injected storage-write failure. Its English and no-Provider checks passed as well, with no model requests.
- The first browser attempt encountered a stale module path on the old preview server. A dedicated cache/server with hot reload disabled was introduced for deterministic inspection. A subsequent native-select locator mismatch was fixed in the test harness; no product workaround was added.
- No generation/grading prompt, scheduler rule, production service, database migration, commit or push was changed or executed in this iteration. The continuous learning goal remains active.

### Acceptance Boundaries

This is source-material practice, not validated target-word question generation. Existing generation may combine explicitly chosen files with resources already linked to the node/graph. The UI does not claim that all questions exclusively test the saved word or use only that file.
Actual remote-model question quality, deployed-service behavior, full-suite acceptance and native mobile WebViews remain outside this iteration's validation. The preview's generation/session responses are synthetic, and no production restart is implied by the successful build.

## Iteration 7: Optional Source-Spelling Recall In Vocabulary Self-Review

Reference: CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, verified again locally, especially `src/review/SpellCard.tsx` and the recognize/spell/dictation modes in `src/pages/Review.tsx`. The useful interaction is typed recall before explicit comparison, with correction and answer reveal treated separately. LearnGraph does not import CETPath's automatic FSRS grading or automatic audio playback.

Existing path: saved source-bearing vocabulary notes -> existing shared manual self-review dialog. Both full-document and quick-reader surfaces keep using this same dialog.

- Keep meaning recall as the default, including the existing hidden-meaning behavior, previous/next controls and original-source navigation. Add an optional spelling-recall tab using the existing accessible tab components; no page redesign or new review scheduler is introduced.
- In spelling mode, hide the target and its original context until explicit reveal. Use the learner's saved meaning as a labelled personal clue, not a dictionary definition or a model answer.
- Mask every literal case/spacing/typographic variant of the target in that clue. Keep surrounding personal text unchanged. If Unicode compatibility or combining-character differences prevent safe span masking, hide the entire clue rather than leave the normalized target visible. No replacement meaning is invented or persisted.
- Typed comparison is local and deterministic: normalize Unicode compatibility typography, whitespace and common apostrophe/hyphen variants. Distinguish a case-only difference from a full match. Preserve accents, word forms and ordinary punctuation differences instead of stemming or silently dropping them.
- A wrong attempt keeps the learner's draft for correction. Editing removes stale feedback. Neither a wrong attempt nor a successful comparison advances the note or reveals the source automatically.
- Viewing the source is an explicit separate command. A viewed marker remains when the source is hidden again within the mounted spelling panel; it is not an independent-recall score or durable attempt ledger.
- Drafts, comparison feedback and source reveal are temporary component state. Moving to a different note, changing the source revision/context or reopening the dialog resets them. Changing modes starts a fresh panel. No answer, grade, note edit, practice session, mastery evidence or review schedule is written.
- Disable spelling assistance from browser capitalization, correction, completion and spellcheck. Composition-aware Enter/submit handling prevents a Chinese IME confirmation from checking an unfinished draft. Native tabs retain keyboard navigation, and existing source-page/rectangle navigation remains authoritative.
- The existing account/workspace/file note namespace, legacy metadata handling, explicit saves, storage-failure behavior and source geometry remain unchanged. There are no new dependencies, backend endpoints, model requests, schemas or migrations.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/reader-spelling.test.tsx src/features/resources/reader-vocabulary.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-reader-spelling-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?spellingRecall`.
The preview supplies authored vocabulary notes and a synthetic PDF in the existing isolated fixture. `beforeSpelling` reconstructs the prior default self-review appearance by hiding only the new mode selector; screenshots use the same note and viewport. The optional preview seed does not overwrite existing notes.
Screenshots and browser results are in `artifacts/english-spelling-recall/`. `compact-*` images use a 520px-high viewport to approximate reduced keyboard space; this is not a real native keyboard/WebView certification.

### Verification On 2026-12-12

- Red/green: six new interaction tests initially failed because spelling recall did not exist, while fifteen pure normalization/masking checks passed. The final spelling suite has 22 passing tests, including a source-only revision change and IME protection.
- Expanded frontend regression: 154 tests passed across 18 suites, covering prior listening, reading, vocabulary, source-practice handoff and model-setting behavior. Typecheck, scoped lint and production build passed. Existing Vite plugin-timing and large dependency-chunk warnings remain.
- Browser: six complete flows passed at 1440px, 390px and 320px in light/dark themes, including keyboard tab switching, target/clue hiding, wrong-draft retention, separate capitalization feedback, IME submit protection, explicit reveal/hide, source-revision invalidation, phrase recall, original-page navigation and reset on reopening.
- Dialogs, English mode labels and content fit the tested widths with no horizontal overflow or page errors. At all three widths, a focused input stayed in the 520px-high viewport. Each width also passed English controls and comparison with no configured Provider.
- Browser probes observed zero note-storage writes, model requests, chat/practice session creation or non-reading-state API writes during the self-review flow. A deliberately simulated external source-revision update was applied separately and checked exactly; existing bookmark/custom metadata remained intact.
- The existing vocabulary and source-practice browser suites also passed again across all three widths in light/dark themes, preserving explicit saves, legacy records, storage-failure recovery, the ordinary association action and strict generated-batch handoff. Their existing English/no-Provider and failure checks passed as well.
- No production restart, backend/model prompt change, migration, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

This checks the selected source spelling, not the truth of a personal definition, general vocabulary mastery or answer quality. The ordinary reading/meaning view can show the word, so no independent-recall or exam-security claim is made. No model, speech synthesis, automatic pronunciation, semantic similarity or progress score is involved.
The browser uses synthetic authored materials in a desktop Edge engine. Native mobile keyboard behavior, deployed-service behavior and the full application suite remain outside this iteration's certification.

## Iteration 8: Original-Audio Segment Dictation And Playback Ownership

Reference: CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/pages/ListeningDrill.tsx` (timed source segments, typed practice and separately revealed references), with `src/lib/speech.ts` inspected for pronunciation behavior.
The pronunciation implementation describes an unofficial external endpoint and requests an authorized replacement before redistribution. LearnGraph's existing browser TTS player also controls a shared system-speech queue for real-time voice. This iteration does not copy that endpoint, distribute its recordings, download/warm a speech model or attach a second uncoordinated TTS player. Pronunciation remains a separate follow-up, not a delivered feature.

Existing path: stored Provider-supplied segment timing -> audio document's existing transcript panel -> existing native player and A/B repeat controls.

- Add optional "segment dictation" beside the unchanged default transcript and whole-audio blind-listening modes. Expose it only when supported Provider timing exists; do not estimate sentence/word timing or automatically retranscribe old records.
- Display the current segment's number and exact supplied interval, with explicit locate/repeat controls. Navigation does not seek or start playback. Existing rate, volume, A/B controls and global preview suspension remain authoritative.
- Keep a separate temporary draft per workspace/file/transcription/index/interval. Previous/next navigation restores that segment's draft, and switching modes preserves these drafts separately from the existing whole-audio draft. A different source/transcription cannot display another source's answer. Refreshing/unmounting the owning panel discards temporary practice state.
- Hide both segment text and the full transcript in this mode until the learner explicitly reveals the current ASR reference. Changing segments/modes or updating reference metadata hides it again. A reference correction at the same scoped interval does not overwrite the learner's draft.
- If optional timing disappears during practice, keep the selected practice mode and a truthful unavailable message rather than exposing the full transcript. Restoring compatible timing can restore the corresponding temporary draft, without automatically revealing the reference.
- Treat the ASR segment as a reference, not a verified answer key. There is no automatic correctness score, semantic comparison, completion counter, mastery evidence or scheduling write. Opening, typing, navigation or reveal does not create a practice session, call a model or submit a new transcription job.
- Reuse the native player's half-second minimum: shorter segments remain locatable but are not stretched for repeat; out-of-duration and suspended playback actions are disabled. Cached segments remain usable without a currently configured ASR Provider.
- Add an optional client-only repeat owner identity and a scoped stop command. Changing segments or exiting releases only this practice component's repeat. A later owner, even at the same time interval, or manual A/B takeover cannot be stopped by its stale cleanup. Existing timeline callers do not need an owner or a changed request shape.
- An explicit stop clears that exact medium from containing previews' pending-resume sets without changing any pause reason or neighboring media. Therefore resuming global previews cannot resurrect a practice repeat the learner already stopped.
- Guard native play-promise outcomes by the current play attempt/source. A stopped delayed attempt cannot revive audio, an old rejection cannot overwrite a newer repeat/source, and unmount explicitly stops the captured previous audio element and cancels its pending resume.
- No backend endpoint, data model, migration, external package or learning-evidence flow is changed. Existing explicit retranscription behavior and persisted ASR text/timing are retained.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/components/resources/audio-segment-dictation.test.tsx src/components/resources/audio-study-player.test.tsx src/components/resources/audio-transcript-panel.test.tsx src/components/resources/audio-transcript-timeline.test.tsx src/lib/preview-pause-controller.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/audio-transcript-study.vite.config.mjs
node scripts/test-audio-segment-dictation-browser.mjs
node scripts/test-audio-timeline-browser.mjs
node scripts/test-audio-transcript-study-browser.mjs
```

Preview: `http://127.0.0.1:5339/scripts/fixtures/audio-transcript-study.html?timed&segmentDictation`.
The preview mounts the actual audio document/player/panel with synthetic WAV tones, authored text and supplied fixture intervals. `beforeDictation` reconstructs the prior transcript view by hiding only the new mode trigger; before/after screenshots use the same viewport and material. A labelled close-preview fixture route is used only to verify that the exact previously playing media element is paused after unmount.
Screenshots/results are in `artifacts/english-segment-dictation/`; existing timeline and whole-audio browser results remain in their respective artifact directories.

### Verification On 2026-12-12

- Red/green: nine new interaction cases and the initial scoped-stop case failed before implementation. Additional failing tests reproduced stale global resume, a delayed stopped play completing, an old repeat's late failure and an audio element remaining unpaused after unmount. The final implementation passes these checks, including source replacement and nested preview controllers that still resume neighboring media.
- Final expanded frontend regression: 172 tests passed across 19 suites, including all prior reading, vocabulary, spelling, audio, source-practice and model-setting cases. Typecheck, scoped lint and production build passed after the final source change. Existing plugin-timing and large dependency-chunk build warnings remain.
- Final new browser matrix: six complete native-media flows passed at 1440px, 390px and 320px in light/dark themes. Checks include no autoplay on entry/locate, per-segment/whole-audio draft separation, manual ASR reveal, 1.5x playback, scoped release on navigation, manual A/B takeover, stopped media staying stopped after global resume, short segments, source reset and exact-media unmount pause. No horizontal overflow or page errors were observed.
- Each width also passed English controls with no ASR Provider, invalid native-duration intervals disabled, and no invented controls for legacy/unknown timing. All new fixture flows observed zero API writes: no model calls, new transcription jobs or session creations. Reading cached records and streaming the source audio remain ordinary GET requests.
- The existing timeline browser matrix passed again across all three widths in light/dark themes, including native looping, global pause, manual A/B synchronization, blind references and source boundaries. The existing whole-audio/blind-listening browser suite also passed all 12 scenarios after the final source change.
- One final browser attempt timed out before DOM loading. The same live preview process was then checked by HTTP, its module response and a fresh browser title/12-second native duration probe; subsequent complete browser matrices passed without a product workaround or server restart. The timeout was not counted as acceptance evidence.
- No production restart, data migration, backend/model prompt change, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

Provider segments are not necessarily grammatical sentences, and their text/timing can be wrong. This is manual source-audio practice, not validated listening assessment or pronunciation scoring. The synthetic tones cannot establish ASR alignment quality, intelligibility, real speech quality or learning outcomes.
The tested renderer is desktop Edge. Native mobile WebViews/keyboards, deployed-service behavior and the full application suite remain uncertified. TTS pronunciation and speech-model downloads were deliberately not integrated in this iteration.

## Iteration 9: Explicit Source-Bearing Vocabulary Export

Reference: CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/pages/Vocab.tsx` (export the filtered vocabulary list with source sentences/contextual meanings) and `src/lib/db.ts` (keep source-specific meanings distinct). LearnGraph adapts the portability workflow without copying dictionary/exam content, merging senses or adding another review scheduler.

Existing path: the current file's scoped local vocabulary notes -> shared reading-marks panel -> explicit export confirmation -> existing native/browser save helpers.

- Add an export icon only when current file metadata and recognized vocabulary notes exist. It respects the existing type/search filter and exports the same physically ordered vocabulary subset used by self-review. Ordinary notes, bookmarks and highlights are not exported as vocabulary.
- Both the full document reader and the library quick reader pass their actual current file metadata to the shared panel. The dialog shows that file name, current filtered count, a bounded preview and a CSV/JSON format choice. Opening or cancelling does not create a Blob/download or write notes; confirmation is required.
- CSV uses the existing `d3-dsv` structured formatter, UTF-8 BOM and readable localized column labels. It retains selected text, personal meaning, stored context, source file/page and source identifiers. Quotes, commas and multiline fields are handled by the formatter rather than manual delimiter concatenation.
- Prefix potential formula/control-leading CSV text with an apostrophe, including compatibility-character variants detected without changing the underlying value. The exported JSON retains the original value exactly. Intentional control-character detection/filename guards are documented with a targeted linter-rule explanation.
- JSON is a versioned data export with an export timestamp, current file identity/metadata, and whitelisted note/text/meaning/page/rectangle/context/revision/chunk fields. Unknown fields are excluded, and same-word notes with distinct source contexts remain separate. There is no grading/mastery data, import, restore operation or cloud synchronization.
- Preserve exact note strings and rectangle numbers in JSON; do not normalize meanings, invent missing context or claim the metadata/quote has been freshly verified against the source. Current file metadata and the note's recorded source title remain separate.
- Download names are bounded leaf names with a fixed prefix and invalid/control filename characters replaced. Reuse existing native Blob saving and browser anchor downloads without changing shared download APIs. A recognized native-save failure remains visible in the dialog and does not trigger an unexpected second browser download; explicit retry remains available.
- Browser success is described as "download started", not proof that the user completed a filesystem save. Native handoff is described as submitted to device storage. Cancellation, native/browser failure and an empty/deleted current selection do not overwrite the local records or manufacture progress.
- Do not enumerate local-storage records or load other files/accounts/workspaces. Export operates only on the current reader's already-scoped marks and file metadata. No backend export endpoint, model call, new transcription, learning-evidence write, migration or package dependency is introduced.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/reader-vocabulary-export.test.tsx src/features/resources/reader-marks-panel.test.tsx src/features/resources/document-learning-page.test.tsx src/features/resources/file-workspace.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-reader-vocabulary-export-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?exportVocabulary`.
The preview mounts the actual document reader and shared marks/export UI with authored notes and a synthetic PDF. `beforeExport` reconstructs the prior panel by hiding only the new export trigger; before/after screenshots use the same viewport and records. Optional preview seeds do not overwrite existing notes.
Downloaded CSV/JSON fixtures, screenshots and browser results are in `artifacts/english-vocabulary-export/`. These are deliberately synthetic exported data, not user records or a production download service.

### Verification On 2026-12-12

- Red/green: the initial three export interaction tests failed because no export control existed, while eleven data-format checks passed. The final export suite has 18 passing tests covering filtering, exact JSON, distinct contexts, CSV quoting/prefixes, filenames, cancellation, browser retry, native handoff/failure and removal while confirmation is open.
- The quick-reader integration test verifies its actual current filename is passed, cancellation preserves the reader/notes, and changing files closes the old export dialog without invoking AI or the source-file download action. The full PDF browser path is checked separately below; no live quick-reader browser certification is implied by that unit test.
- Final expanded frontend regression: 191 tests passed across 20 suites, including all preceding listening, vocabulary, spelling, practice-handoff and reader behavior. Typecheck and production build passed. Scoped lint exited successfully; one hook-dependency warning remains in the unchanged `file-workspace.tsx` layout effect. Existing Vite plugin-timing/large-chunk warnings remain. No unrelated hook refactor was made.
- Actual browser downloads passed at 1440px, 390px and 320px in light/dark themes: filtered CSV was downloaded and parsed, filtered/unfiltered JSON was downloaded and inspected, source/context/geometry matched the scoped fixtures, and ordinary/unknown/other-account/workspace/file data was excluded.
- All six flows also checked cancel without download, injected native-save failure without browser fallback, disabled empty-filter export, unchanged legacy marks/local note data, and no page errors or horizontal overflow. Each width separately passed English controls and export without a configured Provider.
- The existing vocabulary browser suite passed again at all three widths/themes, including explicit local save, legacy metadata, edit/reload, source navigation and quota failure. The spelling-recall browser suite also passed again, including IME protection, hidden references, revision resets, compact viewports and its English/no-Provider checks.
- No production restart, data migration, backend/model prompt change, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

This is a current-file/current-filter export, not a global vocabulary index or a complete/restorable annotation backup. JSON deliberately omits unknown fields and has no import/restore UI. Source IDs, hashes and stored context are copied metadata, not fresh source verification or proof of meaning correctness.
CSV prefixing mitigates the tested formula/control-leading cases; it is not a universal safety guarantee for every spreadsheet program or after editing/re-saving. Tests parse CSV but do not execute it in a spreadsheet application. JSON is the exact-value representation.
Browser download acceptance does not prove production save completion. Native failure behavior is tested with an injected bridge, not a real mobile WebView/filesystem. Deployed-service behavior and the full application suite remain outside this iteration's certification.

## Iteration 10: Read-Only Cross-File Local Vocabulary And Verified Source Return

Reference: CETPath `src/pages/Vocab.tsx` and its per-source vocabulary context/filtering model. `git ls-remote origin HEAD` was checked again during this iteration and still returned `5913b42672cbf6fb182552d3c2395803d0e1a5fd`. LearnGraph reuses source-oriented organization while keeping existing per-file local records, manual recall and learning-evidence rules.

Existing path: the library's authorized full file response -> exact current-account/workspace/file mark keys -> a read-only collection -> the existing self-review and original-document reader.

- Add a compact "local vocabulary" command beside the library's existing source tools. It reads no per-file mark values until explicitly opened. It covers recognized saved vocabulary from stored PDFs in the supplied current-workspace file allowlist, independently of the library's visual folder/origin/name filters.
- Reuse the existing unfiltered `listFiles()` response. Its inspected backend path lists all workspace files and filters them by read authorization; it is not the bounded mention/search endpoint. Do not add a backend API, per-file network fan-out or local-storage key enumeration.
- Build exact keys from the explicit current user, workspace and allowed file IDs. Never fall back to guest records when the account ID is unresolved. Files outside the allowlist, other workspaces, non-PDF/unavailable storage and other accounts are not read. Existing orphaned local keys are not deleted or moved.
- Expose text/meaning/context/current-or-recorded-source-name search and a source-file filter, with 20 visible entries per page. Counts describe the current eligible local records, not mastery or completion. Malformed/blocked local data produces an incomplete-read notice without rewriting it; valid records from other allowed files remain available.
- Subscribe to existing mark-change/storage events for live updates. Preserve the existing key format, validation, namespace and explicit save behavior used by individual readers. The extracted key/parser/subscription helpers do not normalize or rewrite records.
- Keep duplicate words and contexts separate, including duplicate raw mark IDs across files. Shared self-review receives composite presentation identities only; raw IDs/notes are never replaced in storage. Current file labels can be shown in review without modifying recorded source metadata.
- The collection is read-only: no edit, merge, delete, import, global export, cloud synchronization, scheduling or automatic grading action is added. Existing meaning/spelling recall is reused without generating learning evidence.
- Original-source navigation passes only the raw mark ID and ordinary library-return search state. The reader resolves page/rectangle from its current scoped local marks, not from URL-supplied geometry.
- Wait for file/revision metadata reads to settle and for PDF page count before resolving a source link. Match the saved successful revision's workspace/file identity and source hash to current file metadata, and require a valid saved page. Missing/ambiguous marks, unavailable revisions, metadata errors, changed hashes or out-of-range pages produce a notice, not a guessed relocation or last-page clamp.
- Coordinates are used only when finite positive normalized geometry fits the page. Otherwise a verified source can open at the saved page with a coordinate-unavailable notice. Legacy notes lacking verifiable revision identity require manual navigation; no source identity is invented.
- Apply initial mark navigation once and yield to an explicit user pointer/wheel/key interaction or an existing competing citation request while loading. Revalidation must not jump away from a reading position the user has already chosen. Existing source-page reading-state behavior remains unchanged.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/local-vocabulary.test.tsx src/features/resources/reader-mark-link.test.ts src/features/resources/document-learning-page.test.tsx src/features/resources/reader-marks.test.tsx src/features/resources/reader-vocabulary.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-local-vocabulary-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?localVocabulary`.
It mounts the real library, collection, shared review and document reader with two authorized synthetic PDF records, authored notes and isolated API responses. `beforeCollection` reconstructs the prior library by hiding only the new command. Optional preview seeds do not overwrite existing notes. Screenshots/results are in `artifacts/english-local-vocabulary/`.

### Verification On 2026-12-12

- Read-only scope, duplicate contexts/IDs, malformed and throwing storage, source-list/account changes, pagination, search/source filtering and selected raw-source navigation are covered by the new collection tests. The three pure source-resolution cases cover normal, missing/ambiguous, stale/foreign revision, out-of-range and invalid-coordinate behavior.
- Red/green reader integration tests initially stayed on page 1 for a valid mark and omitted a stale-source notice. The implemented link now reaches the verified page/rectangle, refuses stale metadata and yields to explicit user navigation.
- A separate failing cache-race test showed that old cached file metadata could authorize a jump while its refetch was pending. The final effect waits for settled metadata; a changed returned hash leaves the normal reading location intact with an unverified-source notice.
- Final expanded frontend regression: 204 tests passed across 22 suites, including prior listening, spelling, practice-handoff, export, reader and storage behavior. Typecheck, scoped lint and production build passed. Existing Vite plugin-timing and large dependency-chunk warnings remain.
- Actual library browser flows passed at 1440px, 390px and 320px in light/dark themes. They check the real command, context/source filtering, nested shared review, duplicate raw-ID isolation, correct second-file/page-2 return, unchanged notes/legacy metadata and no model/session creation. Storage probes saw only the two exact allowed keys, zero key enumeration and zero mark writes.
- Each width also passed English/no-Provider controls, final stale-revision and out-of-range notices, and no guessed/clamped source jump. Dialogs/content fit the tested viewports without horizontal overflow or page errors.
- The existing vocabulary browser suite passed again across all three widths/themes, including save/cancel, edit/reload, source navigation, quota failure and English/no-Provider checks. The existing export matrix also passed again with actual CSV/JSON downloads, scoped filtering, immutable records and native-failure behavior.
- No production restart, data migration, backend/model prompt change, package addition, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

The collection depends on the library's supplied authorized file list and the current browser/origin's existing note namespace. It is not a cloud notebook, cross-device sync, offline authorization service or discovery of inaccessible/deleted files. An absent file is excluded, not removed from storage; huge-workspace performance has not been separately load-tested.
Source navigation checks current service metadata/revision hash and the rendered PDF's page count; it does not freshly verify quote text, definition correctness or cryptographically hash the loaded PDF bytes. Local snapshots remain learner-authored study material. Opening an original source can use the pre-existing material reading-state path; collection/review does not manufacture mastery or answer evidence.
The browser fixture uses authored materials in desktop Edge. Native mobile WebViews, deployed-service behavior, full application-suite acceptance and persistent cross-device progress remain uncertified.

## Iteration 11: Read-Only Comparison Of Saved Vocabulary Contexts

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/review/WordContext.tsx`. It presents source sentences, personal source annotations and return-to-source links. LearnGraph adapts the comparison interaction without loading its lemma/dictionary data or adopting automatic sense selection.

Existing path: the already-allowlisted local vocabulary collection -> a selected saved word/phrase -> read-only comparison -> the existing guarded source-return path.

- Show a compact comparison command when another eligible saved selection has matching spelling or a capitalization variant. Build candidate groups once from the current collection; do not enumerate new storage keys, request other files or expand account/workspace permissions.
- Reuse the existing source-spelling normalization for Unicode compatibility typography, common apostrophe/hyphen variants and whitespace. Expose that unchanged normalizer as a named helper rather than introducing a second normalization rule. This is orthographic matching, not a lemma, dictionary or semantic-identity operation.
- Default to case-sensitive matching. Capitalization variants are included only when the learner explicitly checks the option. Selected substrings and inflected forms such as `bank`/`banks` are not automatically grouped. The original raw selection remains visible on every record.
- Preserve all matching saved records and their personal meanings separately, including duplicate raw IDs in different files. Do not choose a common definition, merge records, infer senses, grade correctness or write mastery/review evidence.
- Show the full saved context and personal meaning, with current source filename/page and a separate original-source action. Missing context is labelled unavailable rather than reconstructed. Context text is displayed as saved, not normalized to force a match.
- Compare across all currently eligible files in the open collection, even if the background list's source/search filter is narrower. The comparison describes its accessible-source scope and never broadens the existing file allowlist. Its case option and pagination are temporary UI state.
- Use six records per comparison page, a responsive two-column layout on wider viewports and a single column on narrow screens, with bounded scrolling for long source/note text. Close only the nested comparison on Escape, preserving the underlying collection.
- Resolve the comparison target from current entries, not a stale copied record. Removing or making the target unavailable closes the comparison; restoring it later does not silently reopen the old dialog. Target-text changes remount the temporary comparison state.
- Original-source actions pass the unmodified entry to the existing source-return flow. File/revision/page validation, stale-source notices and user-navigation precedence from iteration 10 remain authoritative. No new URL geometry or automatic relocation is introduced.
- No persistence format, export contract, dependency, backend endpoint, model prompt or learning-evidence rule is changed. Comparison makes no model/session creation call and stores no grouping result.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/reader-vocabulary-contexts.test.tsx src/features/resources/reader-spelling.test.tsx src/features/resources/local-vocabulary.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-vocabulary-contexts-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?localVocabulary&compareVocabulary`.
It mounts the actual library/collection/comparison/readers. The comparison fixture uses dedicated synthetic file IDs so it does not overwrite earlier preview notes, and generates two distinct authored PDFs: financial `bank`, river `bank`/`banks`, and an uppercase `BANK` sign. Matching source/revision metadata is supplied by isolated fixture responses; no external dictionary/exam content is copied.
`beforeContexts` reconstructs the previous collection by hiding only the new comparison commands. Screenshots/results are in `artifacts/english-context-comparison/`.

### Verification On 2026-12-12

- Six new comparison tests passed: separate contexts/IDs, explicit capitalization, no lemma/substring matching, source callbacks without writes, missing-context disclosure, English controls, six-per-page pagination and closing after target removal. The first test attempt could not resolve the not-yet-created module; it is not counted as six behavioral red failures.
- Focused comparison/spelling/collection run: 34 tests passed. Final expanded regression: 210 tests passed across 23 suites, including all previous listening, source navigation, export, reader and practice-handoff behavior. Typecheck, scoped lint and production build passed. Existing Vite plugin-timing/large dependency-chunk warnings remain.
- Actual browser comparison flows passed at 1440px, 390px and 320px in light/dark themes. They show two different authored source contexts and personal meanings, exclude uppercase until explicitly requested, exclude plural `banks`, compare across a narrower background source filter and return to the correct second PDF/page 2 through the existing source guard.
- All six browser flows preserved both raw note stores, made no mark writes/model/session creation calls, and observed no page errors or horizontal overflow. Each width also passed English/no-Provider controls, nested Escape returning to the collection and final stale-source rejection rather than guessed navigation.
- The existing local-collection browser matrix passed again, including exact scoped reads/no key enumeration, duplicate-ID review isolation, fresh source return, stale/out-of-range notices and English/no-Provider controls. The existing export browser matrix also passed again with actual CSV/JSON downloads and unchanged records after the PDF-fixture generator refactor.
- No production restart, migration, backend/model prompt change, package addition, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

Matching spelling, including explicitly requested capitalization variants, does not establish that two records are the same lexical item or sense. Personal meanings and source snippets are learner-saved snapshots, not verified definitions, fresh translations or assessment evidence. Missing context remains missing.
The comparison inherits the collection's current file allowlist and browser/account/workspace scope. It is not cloud synchronization, semantic search, a global dictionary or a new scheduler. Source return checks metadata/page bounds, not quote authenticity or a freshly computed PDF hash.
The browser uses authored synthetic materials in desktop Edge. Native mobile WebViews, real dictionary/translation quality, deployed-service behavior, large-workspace load testing and the full application suite remain uncertified.

## Iteration 12: Saved-Selection Context Cloze With Explicit Hints

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/studio/cloze.ts` (`buildClozeTokens`, input matching) and its listening-practice use. LearnGraph adapts the contextual-recall interaction, not the automatic keyword ranking, British/American word mapping, inferred difficulty or score calculation.

Existing path: saved source-bearing vocabulary note -> shared manual self-review -> optional context cloze -> existing source-spelling comparison and source navigation.

- Keep meaning recall as the initial mode and retain existing spelling recall. Add a compact third mode only when the saved selection can form a safe cue. The same shared dialog is used by individual readers and the scoped local collection.
- Use only the learner's saved selection and stored context; do not generate a sentence, translate, select a keyword automatically, estimate an anchor or call a model. The resolver returns exact original prefix/matched-span/suffix strings without rewriting the note or context.
- Reuse the existing escaped spelling pattern for supported whitespace/apostrophe/hyphen formatting. Case must still match the saved selection. Lookahead detects overlapping as well as repeated occurrences. Missing/unmatched/ambiguous context and selections with no surrounding letter/number clue are not offered as fill-in questions.
- Check surrounding text conservatively for additional normalized answer variants so a compatibility-form answer is not left visible outside the gap. Unsupported span mapping is rejected rather than normalized into invented offsets. This does not infer word boundaries, lemmas, grammar or semantic equivalence.
- In an active cue, show only the saved surrounding text and a fixed blank. The target and personal meaning are hidden initially. Explicit meaning hints use the existing answer-masking behavior, and explicit source reveal shows the saved selection/full context.
- Track viewed hint/source markers only in the mounted practice component, including after a hint/reference is hidden again. No independent-recall score, durable attempt record, mastery evidence, review-scheduler update or automatic next-card action is created.
- Keep a wrong draft editable. Checking compares against the saved selection using the existing formatting/capitalization rules; feedback says it matches/differs from that selection, not that the English answer is linguistically correct/incorrect. Reuse IME-aware submit handling and disabled browser spelling assistance.
- Moving to another note, changing its saved source metadata, switching modes or reopening resets the corresponding temporary component state consistently with existing spelling recall. If an active context becomes unavailable, keep cloze selected with an appropriate reason and no answer/input, rather than silently switching into visible-answer meaning recall.
- Preserve existing source actions and underlying record identities. No persistence/API schema, package dependency, backend endpoint, model prompt, cloud sync or learning-evidence behavior is changed.
- The three-mode selector uses bounded compact controls. A measured narrow/short-viewport defect was repaired locally by restricting this self-review dialog's transition properties to opacity/transform, so its viewport-derived maximum height changes immediately. Shared dialog styles and unrelated pages were not changed.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/reader-cloze.test.tsx src/features/resources/reader-spelling.test.tsx src/features/resources/reader-vocabulary.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-reader-cloze-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?clozeStudy`.
It mounts the actual document/marks/self-review components with authored notes and a synthetic PDF. Dedicated file/revision/chunk IDs keep this optional seed separate from earlier previews; existing records are not overwritten. `beforeCloze` reconstructs the prior two-mode selector by hiding the added trigger and restoring two columns. Screenshots/results are in `artifacts/english-context-cloze/`.

### Verification On 2026-12-12

- Red/green: after the cue helper was added, ten safety/formatting checks passed while six new UI cases failed because the mode was not yet wired. The final cloze suite has 16 passing cases, including unique phrases, literal regex characters, repeated/overlapping/case/compatibility variants, missing/whole-selection context, explicit masked hints, no writes/auto-advance, IME handling, unavailable-context answer boundaries, navigation resets and English source return.
- Focused cloze/spelling/vocabulary run: 48 tests passed. Final expanded regression: 226 tests passed across 24 suites, covering prior context comparison, collection, export, spelling, audio, source return and practice handoff. Typecheck, scoped lint and production build passed. Existing Vite plugin-timing/large dependency-chunk warnings remain.
- The first browser matrix exposed a real transient overflow after resizing from a tall viewport to 390x520: computed max-height was still interpolating around 716/644px instead of immediately reaching 488px, with the dialog extending from -11px to 531px. A fresh 390x520 load fit, confirming the unwanted layout-property transition. The scoped transition-property repair fixed the resized case without a timing-only test workaround.
- Final browser flows passed at 1440px, 390px and 320px in light/dark themes: preserved default mode, safe blank/hidden target, retained wrong draft, explicit masked hint and reveal markers, composition-submit protection, phrase comparison, next-note reset, correct source page, and ambiguous external-context update staying unavailable without exposing an answer.
- All six flows also passed the 520px-height focused-input/three-tab fit checks, with no horizontal overflow or page errors. This is a reduced-viewport approximation, not a native keyboard certification. Each width separately passed English/no-Provider controls and all three labels fitting their controls.
- Raw local records/legacy bookmark metadata stayed unchanged during practice. One explicitly simulated external context edit was applied separately and compared exactly; probes observed no feature note writes, model calls or chat/session creation. Existing source-page reading-state behavior remains separate and unchanged.
- Existing spelling-recall browser flows passed again across all widths/themes, including old labels, capitalization feedback, hidden/revealed sources, source revision reset, compact viewports and English/no-Provider cases. Existing local-collection browser flows also passed again, including exact scoped reads/no enumeration, duplicate-ID review isolation, fresh/stale/out-of-range source navigation and English/no-Provider controls.
- No production restart, migration, backend/model prompt change, package addition, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

Cloze uses saved local snapshots and compares the saved selection, not all grammatically or semantically valid completions. It does not equate regional spellings, infer lemmas or validate personal meanings. A safe cue is an orthographic mapping into the stored context, not proof that a quote is current or authentic.
Learners may already have seen the word in meaning/source views; no exam-security or independent-recall claim is made. Hints, answers and comparison state are temporary, with no score or durable learning-progress write.
The preview uses authored materials in desktop Edge and simulated composition events. Native mobile keyboards/WebViews, actual translation/learning quality, deployed-service behavior, large-workspace performance and the full application suite remain uncertified.

## Iteration 13: Measured Local Vocabulary Snapshot Reuse

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/lib/live.ts`. Its reactive-query cache avoids reconstructing unchanged query results. LearnGraph adapts the reuse/invalidation principle to the existing local collection, not its global cache, Dexie storage or application-wide priming.

Existing path: actual sources library -> current account/workspace's accessible PDF vocabulary -> existing search, source filter, self-review and guarded original-source navigation.

- Cache the aggregate snapshot only inside each mounted `useLocalVocabulary` scope. Unrelated search renders reuse it instead of rereading every allowed storage key and serializing all raw note strings. Account/workspace/file-list changes create a new scope; no cache is shared globally or retained for another account.
- Continue reading only exact keys derived from the supplied accessible PDF list. Do not enumerate storage, expand access, add a backend query or change saved-note parsing/schema/validation.
- Invalidate on matching native storage events, storage clear, existing same-window notifications and explicit reread. Recheck after subscribing to cover changes between render and subscription. Unsubscribe on unmount.
- Existing successful mark writes now include the exact changed key in their same-window `CustomEvent`. A collection ignores other scoped keys; old unscoped `Event` notifications still work. The existing reader's mutation path remains the sole product note writer.
- Add a compact bilingual reload icon beside self-review. Explicit reread can recover storage permission changes or direct external edits that emitted no event. It preserves the current search/source filters and does not write notes, start practice, call a model or claim a background sync operation.
- No layout redesign, migration, API contract, dependency, model prompt, assessment rule, mastery evidence or scheduling behavior is changed.

### Measurement And Evidence

The authored capacity fixture contains 60 accessible synthetic PDFs with 25 saved vocabulary notes each: 1,500 notes and 1,604,160 UTF-16 code units in the exact raw note strings. It opens the real library in list view and mounts the actual collection. Its source PDFs are not used to certify the synthetic notes' provenance or learning quality.

Before product edits, `artifacts/english-vocabulary-capacity/before.json` recorded source hashes and raw dataset hash `776dd6452ad7510d6538b3196896e07cc553e7f697b391262c7f7276e8440aa7`. `baseline-sources.json` preserves the three changed product modules and fixture HTML as captured source text with independently checked hashes. Baseline capture is not a repository reset or a reconstruction from a later clean commit.

- In the original three trials per viewport, ten successive query-prefix edits caused 1,200 allowed mark reads and 20 aggregate snapshot serializations before the change, versus zero of each afterward. No trial wrote notes, and the entire dataset hash stayed identical.
- Those first separate-process wall-clock runs did **not** show a consistent improvement: desktop median was about 221ms before versus 244ms after; 390px median was about 212ms versus 233ms. The serializer itself used roughly 20-23ms before and zero after. Removing duplicate operations alone was not treated as proof of overall acceleration.
- A second controlled script loaded the captured baseline modules through a test-only Vite plugin on port 5342. It verified all three captured modules were actually served and their hashes matched the original baseline. The current renderer stayed on port 5340; no working-tree source was reverted. Both used the same fixture and exact data hash.
- Paired measurements used Edge `159.0.4402.55`, one browser process, separate isolated contexts, two warmup rounds and eight alternating before/after rounds at each of 1440px and 390px. Each measured interval includes ten prefix edits, final result validation and two animation frames. CDP cumulative renderer metrics were read before/after the interval; they are not storage-only timings.
- Desktop median renderer script duration was 143.84ms before versus 117.71ms after; renderer task duration was 254.05ms versus 232.45ms. At 390px, script duration was 148.95ms versus 124.14ms and task duration 259.02ms versus 228.83ms. Median automation-inclusive wall time in this paired protocol was 279.87ms versus 258.40ms, and 286.21ms versus 255.22ms respectively.
- All paired trials retained the zero-read/zero-serialization-after result, exact filtered selection and unchanged raw note strings. Raw trials, source identities, browser version and protocol limitations are in `paired-cpu.json`. Same-viewport baseline/current screenshots accompany both viewports.

These are targeted development-renderer measurements on one synthetic dataset and machine, not a universal speed claim, production benchmark, maximum supported capacity or proof that storage was the only cost. In particular, style/layout/filter work and automation remain in the measured interval.

### Reproducible Checks

From `frontend` (the captured baseline artifact is required for the optional comparison server):

```powershell
npm test -- src/features/resources/local-vocabulary.test.tsx src/features/resources/reader-marks.test.tsx src/features/resources/file-workspace.test.tsx src/features/resources/document-learning-page.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/benchmark-local-vocabulary.mjs
node node_modules/vite/bin/vite.js --config scripts/fixtures/vocabulary-baseline.vite.config.mjs
node scripts/benchmark-local-vocabulary-paired.mjs
node scripts/test-local-vocabulary-sync-browser.mjs
node scripts/test-local-vocabulary-browser.mjs
node scripts/test-vocabulary-contexts-browser.mjs
node scripts/test-reader-cloze-browser.mjs
node scripts/test-reader-vocabulary-export-browser.mjs
```

The two Vite commands run in separate terminals; the baseline command is unnecessary for normal preview or regression tests. The benchmark defaults to the current/after stage and refuses to overwrite the original before-stage measurement.

Normal preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?localVocabulary`.
Capacity preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?vocabularyCapacity`.
Both use actual application components with isolated authored fixture responses, not a deployed backend. Capacity records use their own exact synthetic file keys and seed only absent records. Source-snapshot serving and measurement instrumentation exist only in QA scripts/configuration, not the product bundle.

### Verification On 2026-12-12

- Initial red/green coverage: three of the four new cache tests failed against the previous implementation (unrelated-render reads, foreign-event reads and missing explicit refresh); the subscription-gap check already passed and remains green. Three additional tests verify actual reader-writer invalidation, storage-clear/unmount behavior and reload preserving filters without writes.
- Final expanded regression: 233 tests passed across 24 suites, including local collection, marks, reader integration, comparison/export/cloze/spelling, earlier audio behavior and source-practice handoff. Typecheck, scoped lint of the changed source/scripts and production build passed. Existing Vite plugin-timing and large-chunk warnings remain.
- New actual-browser synchronization flows passed at 1440px, 390px and 320px: explicit reread after a direct edit, unchanged filters, ignored foreign scoped notification, **real** same-origin cross-tab storage update/removal, and storage-access failure followed by manual recovery. Test actors' edits were restored exactly; the UI made zero note writes, model requests or session creations and emitted no page errors.
- Existing collection, context-comparison, cloze and export browser matrices passed again at all three widths in light/dark themes, including English/no-Provider cases, no horizontal/dialog overflow, hidden-answer boundaries, native export failure handling and guarded fresh/stale/out-of-range source return. The new reload control is visible with both Chinese and English labels.
- No production restart, migration, backend/model change, package addition, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

The cache is a temporary read optimization, not cloud synchronization, a second source of truth or a durable index. Raw writes in the same window that bypass the existing writer do not automatically notify React; use explicit reload or the compatible notification path. A matching storage event or source-scope change invalidates the cache normally.
The capacity fixture is synthetic and the measured renderer is a local development build. Real-user workspaces, production load, native mobile WebViews, model accuracy, actual learning effectiveness and the full application suite remain uncertified.

## Iteration 14: Explicit Temporary Vocabulary Retry Round

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially the reinsertion logic in `src/pages/Review.tsx` and the subsequent-pass interaction in `src/review/ShutterSession.tsx`. LearnGraph adapts the opportunity to revisit selected material within a session, not the reference's grading, FSRS writes, inferred memory state or interval scheduling.

Existing path: individual reader or scoped local collection -> the shared vocabulary self-review dialog -> optional selected-note retry -> existing original-source navigation.

- Preserve the initial meaning-recall mode and ordinary previous/next navigation. Add a `Retry this round` toggle for the currently displayed saved note; selecting or unselecting does not advance, reveal an answer, start a new round or change the current draft.
- Expose `Retry selected (n)` only when eligible selections remain. Starting is explicit and uses the original input/source order, not selection order or a new semantic grouping. The round is a fixed list of selected snapshots; unselecting the current note does not remove it from the active round or silently jump forward.
- Keep selection separate from spelling/cloze comparison. A mismatch, match, viewed hint or revealed source never automatically selects/unselects a note, assigns a grade or completes a task.
- Identify selected snapshots from their record ID, exact text/meaning, page, geometry and saved source metadata. Preserve differing records with duplicate raw IDs and preserve identical occurrences separately. The collection's existing account/workspace/file-qualified IDs remain authoritative; do not merge words or personal meanings.
- Resolve the round against current eligible inputs. Remove edited/deleted/unavailable snapshots from both selection and round rather than applying an old choice to changed content. Once pruned, an old snapshot returning later does not automatically select or reopen it. No persistence or namespace format is changed.
- Keep an emptied retry round explicitly unavailable, with a return-to-all command, rather than falling back into visible-answer meaning recall. Return-to-all is explicit, preserves the recall mode, and returns to the current note's source-list position when it still exists.
- Each explicit start/restart/return hides the personal meaning and remounts the existing spelling/cloze input state, clearing its draft, comparison and viewed-hint/source markers. Merely toggling a choice does not reset a draft. The tool does not claim that a fresh display proves independent recall.
- Selection and round live only in the mounted self-review component. Closing and reopening clears them. There is no note write, stored attempt, mastery update, future reminder, review-plan mutation, model call or backend session creation.
- Reuse existing compact buttons and icons, with bilingual accessible names, pressed state and temporary-scope tooltip. Place controls after self-review content so the original meaning tab retains initial keyboard focus. The existing modal boundary, nested Escape behavior, source guards and interface typography are unchanged.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/resources/reader-vocabulary-retry.test.tsx src/features/resources/reader-vocabulary.test.tsx src/features/resources/reader-spelling.test.tsx src/features/resources/reader-cloze.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-reader-vocabulary-retry-browser.mjs
node scripts/test-reader-cloze-browser.mjs
node scripts/test-reader-spelling-browser.mjs
```

Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?localVocabulary` -> local vocabulary -> self-review. The same component is available through individual readers. Existing authored fixture materials, isolated responses and local-note format are reused without a new fixture material or API path.

`artifacts/english-vocabulary-retry/before.json` and six same-viewport screenshots were captured from the actual renderer **before** editing the production component. They are not a CSS-hidden reconstruction. The browser script's optional `LEARNGRAPH_VOCABULARY_RETRY_STAGE=before` mode refuses to overwrite that capture. The after run verifies matching raw note hashes at 1440px, 390px and 320px in both themes. `after.json` records the measured current component hash and scenario results; source hash changes are required, not used to substitute for behavioral assertions.

### Verification On 2026-12-12

- Seven initial tests failed against the old implementation because the retry commands did not exist. Final retry coverage contains 13 passing cases: explicit selection/source order, hidden meaning and input reset, unselection without advancing, return-to-all, differing duplicate IDs, identical occurrences, no automatic selection after comparison, pruning without resurrection, page/geometry/revision/context changes, English/reopen behavior and collection-filter isolation.
- Expanded regression: 246 tests passed across 25 suites, covering previous audio, practice handoff, source return, marks, collection, export, context comparison, spelling and cloze. After the final control-placement adjustment, the four directly affected vocabulary/spelling/cloze/retry suites passed again: 61 tests. Typecheck, scoped lint and production build passed. Existing Vite plugin-timing and large-chunk warnings remain.
- The initial browser attempt timed out because the new QA script used `查看原文` instead of the existing cloze `查看原选区` label. The selector was corrected; no product behavior was changed to satisfy it. The final browser matrix passed all six width/theme combinations, including original initial focus, user-driven subset retry, duplicate raw IDs across files, no automatic navigation, reveal/draft reset, returning to all, nested Escape, reopen clearing and correct second-file/page-2 source navigation.
- The browser also passed English/no-Provider controls and 520px-height focused-input fit. No page errors, horizontal/dialog overflow or clipped retry buttons were observed by the geometry checks. A separately simulated external meaning edit invalidated the active selection; restoring the exact original data did not resurrect it. Test-actor changes were restored and compared exactly.
- During feature interactions, raw note strings stayed unchanged, note-write probes were empty and no model/session creation requests were observed. The explicit external-edit actor is separate from those feature-write checks; existing source-page reading-state behavior remains unchanged.
- Existing spelling and cloze browser matrices passed again at all three widths/themes, including wrong-draft retention, IME handling, capitalization feedback, hidden-answer boundaries, stale/changed source handling, compact viewport controls and original-source navigation.
- No production restart, migration, backend/model change, package addition, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

A selected note is a learner's temporary choice to revisit, not evidence of an incorrect answer, uncertainty, forgetting or proficiency. This is not spaced-repetition scheduling, a new assessment algorithm, a durable queue or cross-device synchronization.
Retrying saved content does not establish linguistic correctness, authentic/current source text, hint-free recall or improved learning outcomes. The preview uses authored snapshots in desktop Edge; actual learning effectiveness, native mobile keyboards/WebViews, deployed-service behavior and the full application suite remain uncertified.

## Iteration 15: Pronunciation Investigation And Native TTS Isolation

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/lib/speech.ts`. It combines recorded audio, an endpoint its own comments identify as unofficial, and browser speech fallback. This round does not copy that endpoint, download recordings/models or add a vocabulary pronunciation button.

### Integration Findings

- LearnGraph's current `VoiceTTSSettingsPanel` explicitly scopes its saved preference to full-duplex voice. The inspected browser voice API does not expose a standalone word-pronunciation request. A configured voice preference is therefore not treated as an implicit reader pronunciation contract or permission to invoke a provider.
- `BrowserTTSPlayback` has per-instance command queues, but native instances share `window.speechSynthesis`. Its existing stop function calls the synthesizer's global cancellation operation. Without coordination, closing a second instance that is still waiting can cancel the first instance's ongoing reply as well.
- The existing system-voice chooser intentionally honors an explicitly selected voice before language matching. A controlled English-text probe with an explicitly selected Chinese fixture voice returns that Chinese voice. Existing full-duplex selection behavior is preserved; an English-learning action would need its own explicit voice-eligibility policy.
- `AudioStudyProvider` coordinates segment commands for its registered file player. The preview pause controller controls HTML media/embedded previews; it is not a shared native/cloud/PCM speech-ownership mechanism. The newly verified native-instance fix below does not fill those other coordination gaps.

### Localized Repair

- Reserve the actual `SpeechSynthesis` object for one native `BrowserTTSPlayback` instance before enqueueing its utterance, including the period before `onstart` fires. The reservation uses a private weak map and opaque token, with no account/text metadata or persistence.
- A competing native instance uses the existing failed-receipt path without enqueueing, resuming or canceling the owner. It is not silently retried, given priority or moved into another engine. The current settings panel can retry with a fresh instance after the owner releases playback.
- Stop/cancel cleanup affects the synthesizer only while its token is still owned. Normal completion, explicit stop/interrupt, synchronous synthesis errors and the existing start watchdog release ownership. Existing per-instance sentence ordering, generation/turn cancellation, playback receipts and paused-engine recovery remain covered by regression tests.
- No API/preference schema, user-selected voice policy, cloud/Kokoro path, waveform/player UI, English self-review state, note storage, mastery evidence or scheduler is changed. This addresses an existing shared-native-queue hazard before introducing another caller.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/features/voice src/components/resources/audio-learning-player.test.tsx src/components/resources/audio-study-player.test.tsx src/components/resources/audio-segment-dictation.test.tsx src/lib/preview-pause-controller.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/probe-vocabulary-pronunciation.mjs
node scripts/test-voice-tts-ownership-browser.mjs
```

The isolated contract probe imports the actual browser class and uses an authored Web Speech queue. Before/after reports and inspected source hashes are in `artifacts/english-pronunciation-audit/`. The optional `LEARNGRAPH_PRONUNCIATION_PROBE_STAGE=before` mode refuses to overwrite the captured baseline. The probe freezes its observations before cleanup so normal owner cleanup cannot be mistaken for the measured competing-instance cancellation.

Openable preview: `http://127.0.0.1:5340/scripts/fixtures/voice-tts-ownership.html`.
It mounts the actual TTS settings panel with its actual styles and an isolated preference response. Use `Start existing playback`, then the panel's sample button; the original authored reply stays active and the competing sample fails. Finish the existing playback, then sample/stop works normally. This is a simulated queue, not audible speech or a deployed voice session. Preference writes/live API routes are blocked, and model workers are disabled. No product layout was redesigned, so the before/after evidence is the queue/receipt trace rather than a reconstructed visual change.

### Verification On 2026-12-12

- The actual-class probe reproduced the original hazard: closing the waiting second instance made one global cancellation, emptied both utterances and sent the first instance a failed receipt. After the repair, the same probe records zero global cancellations, no queued second utterance, the first reply still active and only the competing candidate failed. Raw note strings stayed unchanged; model/session creation counters remained zero.
- Five new unit cases were added. The two competing-instance cases failed before the repair, both before and after the owner's `onstart`. The three ownership-release regression cases already passed before and remain green. The complete browser-TTS suite now has ten passing cases, including existing PCM cancellation and receipt behavior.
- Expanded voice/audio/pause regression: 347 tests passed across 42 suites. JSDOM emitted canvas-not-implemented warnings in voice UI tests; this is not a canvas rendering certification and no dependency was installed to suppress them. Typecheck, scoped lint and production build passed. Existing Vite plugin-timing and large-chunk warnings remain.
- The first settings-preview attempt installed its fetch stub after module imports, while `ApiClient` had already captured `fetch` in its constructor. The mock was moved before application imports; the API client itself was not changed. A fixture-only fast-refresh export warning was also removed.
- Actual settings-component browser flows passed at 1440px, 390px and 320px in light/dark themes, with both Chinese and English controls: competing sample cannot cancel the owner, owner completion permits a new sample, and explicit stop cancels that owned sample. No page errors or horizontal overflow were observed. These tests use authored native-speech callbacks, not real audio.
- No production restart, migration, new dependency, provider/model request, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

The repair arbitrates only native `BrowserTTSPlayback` instances sharing the same synthesizer object in this module. It does not coordinate cloud speech, Kokoro PCM, HTML media, other tabs/apps or unrelated direct Web Speech users, and it does not define global playback priority. Competing native commands fail honestly rather than automatically waiting or preempting.
Vocabulary pronunciation remains unimplemented. It still requires authorized source/engine selection, explicit English-voice eligibility, cross-engine/media ownership and real-device playback/quality validation. The existing full-duplex preference must not be silently repurposed for that feature. The full application suite, deployed voice services and native-device audio remain uncertified.

## Iteration 16: Optional Device-Local English Reading

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially the explicit word-reading interaction in `src/lib/speech.ts`. LearnGraph uses only browser-reported local English voices here, not the reference's unofficial endpoint, downloaded recordings, automatic model warmup or an assumed dictionary-quality pronunciation.

Existing path: individual reader or scoped local collection -> shared vocabulary self-review -> already-visible selection in meaning recall -> explicit local reading/stop.

### Behavior And Boundaries

- Add a compact, labelled speaker control beside the existing selection heading. Nothing speaks on opening, revealing, navigating, gaining voices or resuming playback availability. The heading remains readable when speech is unsupported.
- Offer it only in meaning recall, where the saved selection is already visible. Switching into spelling or cloze unmounts/stops the reader; no undisclosed audio clue is added to those modes. Source-snapshot changes, next/previous, explicit retry and dialog close also dispose the old output.
- Read only the selected text, with surrounding whitespace trimmed for playback. Never send the context, personal meaning or draft to speech, and never truncate a long selection into a different one. Reuse the existing 360-code-unit speech limit. Allow ordinary tabs/line breaks, but reject markup-like selections and other control/format characters rather than interpreting SSML or stripping saved source content.
- Require `localService === true` and an English language tag. Recheck the allowed voice list inside the actual native playback path; if no eligible voice remains, fail without falling back to a remote or non-English voice. The new optional voice constraint does not change unconstrained full-duplex callers or their explicit voice choices.
- Use fixed local-reader options, not the full-duplex preference API. There is no preference/note write, provider request, model download, chat/session creation, score, mastery update or scheduling change. Playback notices describe pending/started/ended/failed native events, not learning quality.
- Disable unavailable/busy controls with a device/scope explanation. The tooltip distinguishes device synthesis from an original recording. Do not claim an accent, authentic source audio, dictionary validation or offline capability beyond the browser's own voice metadata.

### Non-Destructive Playback Coordination

- Add a small read-only, in-memory activity registry using opaque object identities. It has no text/account metadata and cannot pause, seek or resume another output. Its subscribers may yield only their own playback.
- Existing browser TTS publishes pending/playing activity before native speech or PCM synthesis starts and releases it on completion, failure, cancellation and close. The full-duplex controller publishes connecting/connected/reconnecting call activity, including before microphone acquisition. Default queue/receipt behavior and iteration 15's native ownership guard remain in place.
- The local reader declines playback while another wired output/call is active. If another output starts afterward, the local reader closes itself before that output proceeds. It does not cancel the incoming command or resume itself later.
- Observe document HTML media play/pause/end and relevant media-node addition/removal. If media starts, stop only local speech; leave the media's position, loop, volume and playback rate alone. Global preview pause, document hiding and page hiding also stop local reading without automatic replay.
- The browser run exposed a real removal edge case: a media element removed before its queued pause event could leave the control permanently disabled. A targeted media-node observer repairs availability without polling, changing the player or extending the test timeout. Non-media DOM changes do not trigger a media rescan.
- This is a yielding policy for the new reader, not a new global scheduler or a rewrite of existing audio controls. No A/B repeat ownership, native player controls, voice preference schema, backend endpoint or cloud/Kokoro synthesis policy is changed.

### Reproducible Checks

From `frontend`:

```powershell
npm test -- src/lib/audio-playback-activity.test.ts src/features/voice/voice-browser-tts.test.ts src/features/voice/voice-session-controller.lifecycle.test.ts src/features/resources/reader-pronunciation.test.tsx src/features/resources/reader-vocabulary.test.tsx src/features/resources/reader-vocabulary-retry.test.tsx src/features/resources/reader-spelling.test.tsx src/features/resources/reader-cloze.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs
node scripts/test-reader-pronunciation-browser.mjs
node scripts/test-reader-cloze-browser.mjs
node scripts/test-reader-spelling-browser.mjs
node scripts/test-reader-vocabulary-retry-browser.mjs
node scripts/test-voice-tts-ownership-browser.mjs
```

Interactive control preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?localVocabulary&pronunciationFixture` -> local vocabulary -> self-review. Its header identifies the authored speech queue; it produces no real voice. The normal `?localVocabulary` preview uses the device's reported speech capabilities instead. Both mount actual application components with authored PDF/note fixtures, not deployed services.

Six actual before screenshots were captured before mounting the new control in the shared review component, after preparing the isolated speech fixture. They are not a reconstructed pre-feature view or a claim that every prerequisite module was still unchanged. The after run verifies matching note-data hashes and records all touched runtime-source hashes in `artifacts/english-local-pronunciation/after.json`. The original HTML/data fixture stays unchanged; the optional speech mock is installed only by the preview TSX entrypoint for its explicit query flag. Before capture is protected against overwriting.

### Verification On 2026-12-12

- Three native/PCM contract tests failed before their wiring: pending activity, playback-time voice filtering and notification before PCM synthesis. They passed after the shared activity/voice-constraint changes. Two registry checks and a call-lifecycle check cover independent ownership, safe self-release and releasing a canceled connection before microphone use.
- The initial local-reader suite had 16 passing cases with one shared-dialog integration failure before mounting the control. Final local-reader coverage has 18 passing cases, including markup/control rejection, no automatic reading, local-English-only selection, voice removal, other speech/call/media activity, global pause, visibility, late callbacks, source/mode/retry cleanup and no preference/note/API writes.
- The first real-browser flow found the removed-media availability defect described above. Its additional regression failed before the observer fix and passed afterward. The final browser matrix passed 1440px, 390px and 320px in light/dark themes, English/no-Provider controls and 520px-height fit checks, with no page errors or horizontal/dialog overflow.
- That matrix uses actual reader/TTS code with authored Web Speech callbacks. Its media-interruption branch also plays a real silent WAV in an HTML audio element, observes time advancing, and verifies it remains playing with its loop, 0.4 volume and 1.25 rate unchanged while local speech yields. This is not an audible English-voice quality test.
- A separate non-mocked Edge capability snapshot reported the speech API but zero local English voices; the actual control was disabled and no speech was attempted. This snapshot describes the automation browser, not every installed browser or device. Real-device audible output, voice quality/accent and native mobile keyboards/WebViews remain uncertified.
- Expanded regression: 590 tests passed across 66 suites, covering voice, preview pause, prior listening/timelines, reader marks, local vocabulary, export, comparison, spelling/cloze/retry and source-practice handoff. JSDOM canvas limitations were reported in voice UI tests. Typecheck passed after explicitly typing a defaulted callback parameter; scoped lint had no errors and reported the voice controller's six mixed-export warnings. Production build passed with the existing plugin-timing/large-chunk warnings. No unrelated export/style refactor or dependency installation was made to suppress warnings.
- Existing spelling, cloze, retry and actual TTS-settings browser matrices passed again. Source-note strings remained unchanged in the new study flow, and model/session creation counters stayed zero. No production restart, migration, new dependency, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

Voice eligibility relies on browser-reported language/local-service metadata; it is not an independent network, pronunciation or licensing audit of an operating-system voice. The application does not invoke a remote speech provider for this action, load a speech model or redistribute a recording.
Activity coordination covers the wired application TTS/call paths and document media. It does not inspect unrelated apps/tabs, arbitrary direct speech users, detached unregistered audio, shadow/iframe media or host-native speech. It does not redefine priorities among pre-existing outputs. The normal reading/self-review experience remains available when local English speech is absent.
No independent-recall, pronunciation-accuracy, learning-effectiveness or production end-to-end claim is made. The full application suite and actual-device audio remain uncertified.

## Iteration 17: Saved-Selection Emphasis In Read-Only Context

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially `src/review/WordContext.tsx` and `src/components/HighlightSentence.tsx`. LearnGraph adapts the contextual emphasis, not the reference's dictionary/lemma loading, inflection expansion or any assumption that matching text establishes a source anchor.

Existing paths: meaning self-review -> saved context; explicitly revealed spelling/cloze source -> source context; scoped local vocabulary -> context comparison. The editable note form, original PDF marks, exports and source-return guards are unchanged.

- Reuse `createSourceCloze` as the existing conservative span resolver. Render its original before/selected/after slices with one native `mark` element only when it returns a usable unique match. No new matching algorithm, normalized display text, dictionary request or global cache is introduced.
- Keep every source character in the DOM, including supported typography and internal whitespace. Do not add a prefix, replacement string, copied annotation label or inferred translation. Native text-selection copying is checked separately from the emphasis styling.
- Preserve plain context when the resolver reports missing, unmatched, ambiguous or insufficient surrounding context. Its existing case, overlap and compatibility-form safeguards remain authoritative. This is literal/orthographic matching, not whole-word, lemma, sense or grammatical analysis; a saved substring can remain a substring.
- In comparison, resolve each record against its own saved selection, including explicitly included capitalization variants. Keep records, personal meanings, source order and six-record pagination separate. A repeated `bank`/`banks` context is left un-emphasized rather than choosing one occurrence implicitly.
- Keep spelling/cloze answers hidden until the existing explicit source-reveal action. The blank cue does not use the emphasis component. Revealing/hiding, editable drafts, temporary viewed markers, retry choices and next/previous behavior are unchanged.
- Use the existing theme's restrained background/foreground and medium-weight text. The native mark has a bilingual explanation identifying a unique text match, not a verified quote location. It is not a lookup button, hyperlink, assessment result or saved PDF annotation.
- Give comparison-record titles native fourth-level heading semantics while preserving their size/weight classes. Label read-only quote containers for source-context access. Test selectors now distinguish the selection heading from its repeated inline emphasis and verify complete quote `textContent`, rather than treating a split DOM text node as missing content. Hidden-source checks remain in place.
- No note/preference/schema write, source-coordinate update, API endpoint, package, model/prompt, learning score, mastery evidence or scheduler change is made.

### Localized Short-Viewport Repair

The first 390x520 browser flow found the comparison dialog temporarily outside the viewport after resizing. A native-style probe reported `transition-property: all`, duration `0.26s`, and a `max-height` transition: immediate bounds were about -14.52px to 534.52px with a 549.04px height, while the settled bounds were 16px to 504px with the correct 488px maximum height.

Changing only the transition property on that same rendered dialog to opacity/transform immediately applied the 488px limit. The product repair therefore mirrors the existing self-review dialog's scoped `transition-[opacity,transform]` class. It does not change shared dialog styles, margins, source text, or add a timing delay to the test. The final matrix keeps the immediate short-viewport fit assertion.

### Reproducible Checks

From `frontend`, with the existing preview server started separately:

```powershell
$env:LEARNGRAPH_ENGLISH_READING_URL='http://127.0.0.1:5340'
npm test -- src/features/resources/reader-saved-context.test.tsx src/features/resources/reader-vocabulary.test.tsx src/features/resources/reader-vocabulary-retry.test.tsx src/features/resources/reader-marks-panel.test.tsx src/features/resources/reader-spelling.test.tsx src/features/resources/reader-cloze.test.tsx src/features/resources/reader-vocabulary-contexts.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node scripts/test-reader-context-emphasis-browser.mjs
node scripts/test-vocabulary-contexts-browser.mjs
node scripts/test-local-vocabulary-browser.mjs
node scripts/test-reader-vocabulary-browser.mjs
node scripts/test-reader-spelling-browser.mjs
node scripts/test-reader-cloze-browser.mjs
node scripts/test-reader-vocabulary-retry-browser.mjs
node scripts/test-reader-pronunciation-browser.mjs
```

Server command: `node node_modules/vite/bin/vite.js --config scripts/fixtures/source-practice.vite.config.mjs`.
Preview: `http://127.0.0.1:5340/scripts/fixtures/english-reading.html?localVocabulary&compareVocabulary` -> local vocabulary -> self-review or context comparison. It uses the existing authored financial/river PDFs and stored-note fixtures with actual application components, not a deployed backend or dictionary service.

`artifacts/english-context-emphasis/` contains actual pre-integration and current screenshots at matching 1440px, 390px and 320px viewports in both themes, for self-review and comparison. Before capture is protected against overwriting. It was taken after the standalone resolver component was prepared but before these views imported it; it is not a CSS-hidden reconstruction. Before/after reports verify matching raw note hashes and record the runtime source hashes.

An optional diagnostic, `node scripts/check-context-emphasis-baseline.mjs`, requires that captured before report. It reconstructs and verifies the exact three pre-integration reader source hashes, overlays them only in the compiler host, and reports diagnostics against the rest of the current workspace. It does not restore files, reproduce a historical whole-workspace state, or replace a fresh normal typecheck.

### Verification On 2026-12-12

- Fourteen standalone checks passed initially; the shared-dialog integration check failed because the views did not yet render the new component. Final new coverage has 15 passing cases: exact/raw spans, punctuation and whitespace, literal substrings, overlap/repetition, case and compatibility safeguards, unchanged fallback text, literal HTML safety, no actions/writes, stale-span removal, English explanation and hidden-cloze boundaries. The focused seven-suite run passed 90 tests.
- Expanded regression passed 605 tests across 67 suites, covering the existing English/audio/source/practice flows and voice behavior. JSDOM emitted its canvas-not-implemented warnings in voice UI tests; no dependency was installed to suppress them. Scoped lint had no errors and production build passed with the existing plugin-timing/large-chunk warnings.
- The first normal typecheck reported four `configuration_error` property diagnostics in extension/MCP settings. By the diagnostic follow-up, the shared type definition contained that optional field and the exact pre-integration in-memory reader view had zero diagnostics. A fresh normal workspace typecheck also passed. This round made no extension/MCP or type-configuration edits and does not claim to have fixed those transient workspace diagnostics.
- The new browser matrix passed all widths/themes, English/no-Provider controls and 520px-height fit. It verifies unchanged full quote text, native selection-copy output for the authored example, unique emphasis in meaning/revealed source, no emphasis/answer in hidden recall, per-record capitalization, no guessed repeated occurrence, removing stale emphasis after a simulated external context edit, no navigation on mark click, and exact restoration of actor-edited note stores. Model/session creation counters remained zero.
- Older comparison and collection browser matrices passed again. The older word-creation script initially used its early default port 5338 and encountered a module-loading failure; it was rerun with the verified 5340 origin. One additional `loan` selector was scoped to the current heading for the same inline-emphasis reason as `bank`.
- Word creation/edit/reload, quota-failure draft retention, original-source navigation, spelling, cloze, retry and local-reading browser flows then passed again across their width/theme matrices. They preserved the no-write and hidden-answer checks rather than weakening them to accept duplicate source text. The local-reading matrix still reports no native English voice in this automation browser; no new audible-voice or acoustic-quality claim is made.
- No production restart, migration, new dependency, model/provider request, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

Emphasis identifies a supported unique text match inside a learner-saved snapshot. It is not proof of the original selection's exact PDF position, current quote authenticity, dictionary sense, morphology or a correct personal meaning. Unsupported/ambiguous matches remain plain text; no anchor is guessed and no new PDF mark is saved.
DOM text and the tested browser selection-copy result are preserved, not every platform's rich clipboard serialization. No learning-outcome, independent-recall, native-mobile or production end-to-end claim is made. Actual-device English audio and the other prior acceptance boundaries remain pending.

## Iteration 18: Explicit Segment-Dictation Draft Comparison

Reference: the locally inspected CETPath commit `5913b42672cbf6fb182552d3c2395803d0e1a5fd`, especially the `diffSpokenWords` call in `src/pages/ListeningDrill.tsx` and implementation in `src/studio/cloze.ts`. LearnGraph adapts the explicit comparison interaction, not that implementation's normalization, LCS score or learning-statistic updates. This is a pinned source inspection, not a claim about the latest upstream revision.

Existing path: audio document -> stored timed ASR transcript -> segment dictation -> optional Compare draft. The existing manual reveal/hide action, temporary per-segment drafts, whole-audio blind listening, timeline and playback-ownership commands remain available. No new route, practice system or automatic answer reveal is introduced.

- Add a bilingual Compare draft action beside the existing reference control. It explicitly reveals both the current temporary draft and that segment's stored ASR reference, with neutral dotted-underlined differing spans and a warning that this is text alignment only, not a score; the ASR reference may be inaccurate. Identical strings explicitly do not establish correctness.
- Preserve case, punctuation, whitespace and Unicode in both displayed versions. Use native `Intl.Segmenter` word segmentation and jsdiff `diffArrays`, then verify exact reconstruction of both original strings before rendering any result. Literal markup remains ordinary React text. There is no lowercasing, normalization, translation, model judge, percentage or inferred acoustic error location.
- Bound comparison to 4,000 UTF-16 code units per input, a jsdiff edit-length limit of 256 and a 25 ms cooperative diff timeout. Unsupported segmentation, errors or an exhausted edit budget fall back to the unchanged plain reference with an explicit incomplete-comparison notice. The draft textarea has no new length cap; a 4,001-character draft remains intact and editable. These limits are not a hard real-time guarantee.
- Capture the reference text, timestamp and provider-trace identity rather than retaining the mutable record as a version marker. Editing invalidates the comparison and offers explicit re-comparison; undoing to the old text does not resurrect the old result. Navigation, file/workspace/record boundaries and reference-version changes hide/reset comparison. Drafts retain the existing temporary scoped behavior.
- Comparing, hiding or editing does not issue any media command. Existing repeat ownership, playback speed, volume, loop flags, locate-without-autoplay, global-pause and manual-takeover rules are unchanged.
- Use the existing theme and a container-responsive one/two-column layout. Both comparison text regions have automatic text direction, preserved whitespace, wrapping and bounded vertical scrolling. Keep the learner's editable draft separate from the read-only comparison snapshot.
- Add direct exact dependency `diff@8.0.4`, already installed and transitively locked in this checkout. At the dependency-addition check, the package and lockfile diffs each added only the direct dependency line; no package version upgrades or unrelated lockfile churn were introduced by this iteration. Later concurrent workspace changes removed the native-renderer build script and its lint configuration argument in `package.json`; those unrelated edits were preserved, not attributed to this feature.
- No transcription/provider/model request, learning score, mastery evidence, note/preference/schema write or scheduler update is introduced.

### Reproducible Checks

From `frontend`, with the preview server started separately:

```powershell
$env:LEARNGRAPH_TRANSCRIPT_STUDY_URL='http://127.0.0.1:5339'
npm test -- src/lib/audio-dictation-comparison.test.ts src/components/resources/audio-dictation-comparison.test.tsx src/components/resources/audio-segment-dictation.test.tsx --maxWorkers=1 --testTimeout=20000
npm run typecheck
npm run build -- --logLevel warn
node scripts/test-audio-dictation-comparison-browser.mjs
node scripts/test-audio-segment-dictation-browser.mjs
node scripts/test-audio-timeline-browser.mjs
node scripts/test-audio-transcript-study-browser.mjs
```

Server command: `node node_modules/vite/bin/vite.js --config scripts/fixtures/audio-transcript-study.vite.config.mjs`. The dedicated fixture uses an isolated Vite cache and strict loopback port 5339.
Preview: `http://127.0.0.1:5339/scripts/fixtures/audio-transcript-study.html?timed&segmentDictation&provider=missing` -> segment dictation -> enter a draft -> Compare draft. It mounts actual application components with generated synthetic tones and authored stored-ASR fixtures, not deployed services or a real speech-transcription provider.

`artifacts/english-dictation-comparison/` contains actual pre-integration and current screenshots at matching 1440px, 390px and 320px viewports in both themes. Before capture was taken after preparing the standalone helper/view and direct dependency, but before wiring the new UI into segment dictation; it is not a reconstructed old screen or an unchanged whole-workspace baseline. Both stages use `The library open at nine` against `The library opens at nine.`. Before capture is guarded against overwriting. Reports record the helper, view, dictation component and package-file hashes; all five current hashes matched the final after report on recheck.

### Verification On 2026-12-12

- New coverage has 10 helper cases and 14 UI cases. The focused helper/new UI/existing segment-dictation run passed 35 tests across three suites, including a fresh resumed run. The expanded regression passed 629 tests across 69 suites, covering existing English/source/practice flows and the complete voice test directory.
- Scoped lint, normal workspace typecheck and production build passed, including fresh resumed runs. Build still reports the existing plugin-timing and greater-than-800-kB chunk warnings. No unrelated type configuration, extension/MCP setting or build-warning suppression was added.
- The final new browser matrix passed all six width/theme combinations, English/no-Provider controls and 520px-height fit. It verifies both full raw strings and native text-selection copy, edit/undo invalidation, an unchanged native 1.5x repeat with preserved volume/loop state, navigation hiding, a complete over-limit draft, non-graded exact equality, file isolation and zero transcription/other API writes.
- An earlier legacy segment-dictation browser batch passed its first desktop scenario, then failed dynamically importing the fixture entrypoint; the remaining legacy scripts did not run in that batch. At resume there was no listener or old server process on 5339. Starting the same dedicated fixture configuration restored a 200 JavaScript module response. The earlier failure's root cause was not established; no product workaround or test relaxation was applied.
- After recovery, the complete legacy segment-dictation matrix passed six scenarios, the timeline matrix passed six, and transcript-study passed 12. The new comparison matrix then passed all six scenarios again. These checks retain hidden-reference, no-autoplay, global-pause, exact-media cleanup, short-segment, manual-takeover and zero-write assertions, with no page errors or horizontal overflow in the checked viewports.
- Matching 390px light before/after and 1440px dark after screenshots were visually inspected. The preview-opening request was submitted to the application, which reported it queued; the actual fixture itself was opened and exercised by the browser tests.
- No production restart, migration, commit or push was performed. The continuous learning goal remains active.

### Acceptance Boundaries

This comparison shows aligned literal-text differences, not missing-word diagnoses, grammar correction, pronunciation assessment, independently recalled knowledge or listening accuracy. Repeated words can admit alternative alignments. The reference remains stored ASR text that may itself be wrong.

Synthetic tones and authored reference text validate UI and native playback behavior, not actual dictation correctness or ASR quality. DOM strings and the tested native text-selection copy are preserved; every platform's rich clipboard serialization, real-device acoustics, learning outcomes, the full application suite and deployed end-to-end behavior remain uncertified. Earlier local-English-voice/device limitations also remain unchanged.

## Follow-Up Candidates, Not Implemented

1. Evaluate a supported, auditable vocabulary-focus contract before claiming that generated questions specifically test a saved word or personal meaning. Keep source identity separate from learner-authored definitions and grading evidence.
2. Verify other providers' actual timing contracts before adding more normalizers or a user-supplied subtitle path. Never estimate missing word or sentence timestamps.
3. Validate actual-device local English output and acoustics before broadening pronunciation support. Cloud/recorded sources, accent guarantees, spoken dictation/assessment and unregistered/embedded/native-host playback coordination remain separate work; do not silently repurpose full-duplex preferences or add an unofficial fallback.

Each follow-up needs its own source inspection, focused regression tests and an openable UI preview before acceptance.
