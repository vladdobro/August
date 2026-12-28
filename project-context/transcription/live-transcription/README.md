# Live Transcription Domain

## TL;DR
- Live transcription streams real-time audio chunks over a WebSocket at /api/live-transcribe; the server transcribes them with local whisper only. There is no engine choice (Groq was removed in AUG-220; why: See: architecture, Groq removal decision).
- During Live one whisper-server process keeps the model loaded (AUG-219); whisper-cli is the fallback for single chunks.
- With System audio source = Browser, the browser taps mic (Me) and system (Them) MediaStreams via ScriptProcessorNode, resamples to 16kHz, and sends 4-second chunks.
- With System audio source = System (AUG-113), the server tees its own capture into the live pipeline as Them; the browser sends only mic chunks.
- Live mode with a server capture shows no screen picker; the client binds the capture with an attach-capture control frame.
- Start Live Text again (AUG-188): during any recording without an active Live client (after Stop Live Text, or a recording started in Default mode) FileUpload.handleLiveRestart starts Live with an empty window, reusing the recording's mic stream, browser system stream or server captureId kept in recordingLiveSourceRef; the recording and audio are not interrupted. With a server capture it binds through attach-capture, the same path as Retry.
- A binary WebSocket protocol encodes speaker identity, language, and Float32 PCM in each frame.
- ChunkAccumulator uses 4 s windows with 1 s overlap and a frame-based speech gate (hasEnoughSpeech) before sending (AUG-127).
- Failed chunks are skipped and never stop Live; the user sees a short warning until the next successful chunk (AUG-218).
- The server queues at most 6 chunks per connection, or 40 while a just-loaded model works through its backlog. Every failed or dropped chunk is logged with the reason, never with transcript text.
- Key files: server/src/services/liveTranscription.ts, server/src/services/liveWhisperServer.ts, client/src/services/liveTranscriptionClient.ts.
- Key files also include server/src/services/liveChunking.ts (server ChunkAccumulator, LivePcmFeeder, control-frame parser) and attachLiveSink in server/src/services/systemCapture.ts.
- Post-recording transcription is separate: it runs whisper-cli on the full files and never uses the live whisper-server.
- Live action items (AUG-165): an Action items column next to the live transcript collects agreements and tasks with an owner.
- The local language model (AUG-162) extracts new action items behind a cheap gate and merges duplicates by id. When it is off or not downloaded, the panel says so and only manual and Assistant items exist (AUG-220).
- User edits of action items are locked, so model operations never overwrite them (AUG-165).
- Live whisper has priority on the GPU: action-item calls wait while Live is behind, and a running call is cancelled when Live falls behind (AUG-220).
- Action items and participants are the only live data that is saved: per recording liveKey on the server, moved to the session folder as action-items.json on upload. Each item may carry a source anchor with a verbatim quote of at most 400 chars of live text and a one-sentence context (AUG-213).
- Default-mode recordings (AUG-200): every recording has a liveKey; without a Live client a meeting-only socket (`action-items-init {meetingOnly: true}`) keeps the store open for manual and Assistant items only — no audio or extraction; Start Live Text takes over the same liveKey and extraction starts from that moment. See: ai-assistants (AUG-200 decision).
- Export (AUG-166): selected action items go to a Praxis project as separate cards or one checklist card, live or from a saved session; sent items show the created task id. The session's transcript.md ends with a "## Action items" section kept in step with the list.
- Also known as: action items, agreements, tasks from meeting, participants, liveKey, action-items.json, dedup, merge/delete operations (AUG-165), export to Praxis, Separate tasks, One task, Action items section in transcript.md (AUG-166), live stops, too many consecutive failures, chunk failed log, live-health, TEXT GAPS (AUG-218), whisper-server, loaded whisper model, liveWhisperServer, LIVE_WHISPER_IDLE_MS (AUG-219), local extraction, liveLocalSlot, llama-server action items (AUG-168), liveBehind, offReason, model-off, model-missing (AUG-220), Copy & Clear, Clear (was Clear All), hold to stop, HoldToStopButton, useHoldToStop, Stop Live Text, End Meeting, skipClearConfirmation wired, skipStopConfirmation removed (AUG-182), Start Live Text again, handleLiveRestart, recordingLiveSourceRef, liveKeyHolder, server capture always live (AUG-188), action item context, source anchor, quote, atMs, lineIds, anchor.line, recordingStartedAt, said_at, numbered lines in the extraction prompt, resolveAnchorLines, buildSaidAnchor (AUG-213).
- Live transcript fills the whole main area while visible (AUG-154): a 48px top bar holds the rec dot + timer, status, Pause/Resume (yellow), Mute mic, Copy All (green), Copy & Clear (green), Clear (red frame), Stop Live Text (red frame, 1.5 s hold, AUG-182), End Meeting (red filled, 1.5 s hold) and × hide; the circuit diagram is hidden (not unmounted) behind it.
- Clear asks for an inline confirmation unless skipClearConfirmation is on; Copy & Clear never asks; every stop control (Stop Live Text, End Meeting) is a 1.5 s hold with no dialog (HoldToStopButton / useHoldToStop, AUG-182).
- Live chunks are decoded with Silero VAD on both paths (whisper-server and whisper-cli); a chunk with no detected speech emits no line (AUG-127, AUG-219).
- Live text has no overlap dedup, so words in the 1 s overlap appear twice in consecutive lines (AUG-126).
- Fix proposals live in project-context/transcription/phantom-lines-research/.

One-sentence description: Real-time audio-to-transcript streaming during a live call via WebSocket, transcribed by local whisper (a loaded whisper-server, whisper-cli as fallback).

## Purpose

Document the mechanics of the live transcription mode — how audio is captured in the browser, transported to the server, transcribed chunk-by-chunk, and displayed in a real-time panel alongside the existing recording UI.

## Core Concepts

- Recording mode selection: when the user clicks Record, a RecordingModePicker modal offers Default (post-recording transcription) or Live Transcription mode.
- No engine step: choosing Live in RecordingModePicker starts the recording at once (AUG-220).
- LiveTranscriptionClient: an imperative class (not a React hook) in client/src/services/liveTranscriptionClient.ts that owns the WebSocket connection and Web Audio graph.
- Audio capture: ScriptProcessorNode taps raw PCM from mic and system MediaStreams without modifying the MediaRecorder pipeline.
- Resampling: linear interpolation from the browser's native sample rate (typically 48kHz) down to 16kHz, because browsers do not reliably honor AudioContext sampleRate for graphs connected to existing MediaStreamTracks.
- ChunkAccumulator: accumulates resampled samples into fixed 64000-sample (4s) windows with 16000-sample (1s) overlap carried into the next window.
- Speech gate (AUG-127): a window is sent only when it holds at least 200 ms of speech; otherwise it is discarded before any engine sees it.
- Speech gate frames: 20 ms (320 samples); a frame is loud when its RMS exceeds 0.006.
- Speech gate runs: only contiguous loud runs of at least 160 ms count as speech; shorter runs are transients (clicks, thumps, keystrokes).
- Speech gate why: whole-window RMS let one transient in a silent 4 s mic window through, and whisper hallucinated "Okay." on it (AUG-126).
- Speech gate thresholds come from session e1ebe18a: phantom window 1330 s has 440 ms of scattered transients (longest run 140 ms); real word window 1876 s has one 220 ms run.
- Do not raise the RMS level instead: quiet speech near window RMS 0.006–0.01 would be lost; the frame gate keeps a quiet 1.5 s utterance at window RMS 0.005.
- Do not blacklist "okay"/"so" to fight phantoms: real short replies are valid; the fix judges audio, not words.
- The gate exists twice and must stay identical: client/src/services/liveTranscriptionClient.ts (browser mic/system) and server/src/services/liveChunking.ts (server-captured system, unit-tested).
- ChunkAccumulator.flush (server only) applies the same speech gate to the partial tail window.
- Silero VAD on live chunks: a missing VAD model logs one warning per process and live keeps transcribing without VAD.
- The speech gate cannot reject loud non-speech events (~1 s breath/noise); Silero VAD in whisper removes them.
- Replay result (AUG-127, mic 1300–1900 s): zero emitted "Okay." lines; real speech windows 1864–1879 s all produce text.
- Chunk rate after the speech gate on e1ebe18a (both tracks, 197 min): mean 19.7 → 19.1 chunks/min, max 34 → 31. This is the load local whisper has to keep up with.
- Silent gain node: ScriptProcessorNode is routed through a GainNode with gain=0 to the AudioContext destination — required for onaudioprocess to fire reliably, but produces no audible output.
- Binary WebSocket frame format: byte 0 = speaker (0=Them, 1=Me), byte 1 = language string length (L), bytes 2..2+L = UTF-8 language code, remainder = Float32 PCM samples in little-endian.
- Server WebSocket handler: server/src/services/liveTranscription.ts upgrades HTTP connections at /api/live-transcribe using the ws library.
- Server-side transcription: each chunk is written as a temporary 16kHz mono 16-bit WAV file in server/data/live-tmp/, transcribed by whisper-server (whisper-cli as fallback), then deleted.
- Filler and hallucination filtering: the server reuses FILLER_ONLY_TEXTS, isHallucination, and normalize from transcriptMerger.ts to filter live chunks identically to the batch pipeline.
- JSON control messages: the client sends {type: "pause"}, {type: "resume"}, {type: "stop"}, {type: "action-items-init", liveKey, participants, recordingStartedAt?} (recordingStartedAt added by AUG-213), {type: "participants", me, them}, {type: "action-item-edit", id, text?, owner?, context?}, {type: "action-item-delete", id} (AUG-165) as text frames; the server sends {type: "transcript", id, speaker, text}, {type: "action-items", enabled, offReason, participants, items} (AUG-165, AUG-220), {type: "live-health", failing} (AUG-218) and {type: "warning", message} back.
- attach-capture control frame (AUG-113): the client sends {type: "attach-capture", captureId, language} as a text frame when the socket opens, if the recording uses a server capture; the server replies {type: "capture-attached", captureId} or a {type: "warning"} ("System audio not attached (...) — live transcript continues with the microphone only") when the captureId is unknown, already stopped, not started with live: true, or already attached.
- Server PCM tee: POST /api/capture/start { live: true } adds a second ffmpeg output (-f s16le -ac 1 -ar 16000 pipe:1) next to the unchanged WAV; systemCapture.ts drains stdout from spawn and forwards bytes to at most one CaptureLiveSink.
- Since AUG-188 the client starts every server capture with { live: true }, Default recordings included, so Start Live Text can attach later; with no sink attached the tee is drained and dropped, and the WAV output is unchanged. Same ffmpeg args on Windows (WASAPI helper / dshow) and macOS (avfoundation).
- LivePcmFeeder (server/src/services/liveChunking.ts) converts the s16le bytes to Float32 (carrying an odd trailing byte between chunks) and feeds a server-side ChunkAccumulator with the same 64000/16000/0.006 constants as the browser one; full windows are queued as speaker Them on the same per-connection queue as mic chunks.
- LiveTranscriptPanel (client/src/components/LiveTranscriptPanel.tsx): an in-flow flex panel inside FileUpload's `.circuit-layout.live-open` that takes the full main area, with a 48px top bar and a scan-lined transcript canvas of interleaved Me/Them lines (15px, max-width 860px, accent left border on the latest line) with auto-scroll. FileUpload adds `live-open` only when liveActive && !liveHidden, and CSS hides every other circuit child except `.mic-notice` and `.upload-error`.
- Top bar button order (AUG-182): Pause/Resume, Mute mic, Copy All, Copy & Clear, Clear, Stop Live Text, End Meeting. Stop Live Text calls handleLiveStop after 1.5 s of continuous press (ends live transcription, recording continues); End Meeting calls FileUpload's stopRecording after a 1.5 s hold (same as the circuit center node). FileUpload passes `elapsed={formatTime(elapsedSeconds)}` and `onEndRecording={stopRecording}`.
- Button color scheme: Pause = yellow frame default / yellow fill on hover; Copy All = green frame default / green fill on hover; Copy & Clear = green like Copy All; Stop Live Text and Clear = red frame, Stop Live Text with a red progress fill while held; End Meeting = red filled with a darker red progress fill (dark theme has explicit overrides so the generic dark .live-panel-btn reset does not drop the red).
- Clear confirmation (AUG-182): with skipClearConfirmation false, Clear shows the inline bar "Clear live transcript?" with "Yes, clear" (red) and "No, return" (green); with it true Clear runs at once. Stop controls never show a confirmation.
- Clear action (renamed from Clear All, AUG-182): clears the displayed lines (setLiveLines([])) without touching the WebSocket, audio capture, action items or participants; the post-recording transcript is still made from the audio.
- Copy & Clear (AUG-182): writes the Copy All text (liveLinesToText, gap lines plain) and only after writeText resolves removes the copied line objects by identity, so a chunk arriving or merging into the last line during the write is kept; a rejected write removes nothing; it never confirms.
- HoldToStopButton (client/src/components/HoldToStopButton.tsx, AUG-182): the one stop mechanic — every Stop Live Text / End Meeting control in the live panel, circuit center node, Dock Strip, Dock Square, Ghost Caption and Ghost Coin. The useHoldToStop hook (ref, hintVisible, handlers) drives it; the circuit node uses the hook directly with an SVG progress ring. 1.5 s press (HOLD_TO_STOP_MS) runs onComplete; progress is a CSS var (--hold-p) driving an inner fill span; pointerup/pointerleave/pointercancel/blur/window blur/disable cancel; Space or Enter held works, keyup cancels; no pointer capture so leaving the button cancels; a hold released early shows a "Hold" hint in place of the label for 1.5 s. AUG-176 (Ghost Stop Meeting protection) is covered by it. The global hotkey and the tray still stop recording instantly.
- Circuit center node (AUG-182): while recording it reads END; a click does nothing, a 1.5 s hold fills a red ring (.hold-stop-ring) and calls stopRecording; an early release shows HOLD.
- Panel hide/reopen: closing the panel (×) sets liveHidden=true, hiding it without stopping the WebSocket or clearing lines. A pulsing LIVE badge appears in the recording info bar; clicking it sets liveHidden=false, reopening the panel with all accumulated lines intact. The Stop Live Text button in the top bar calls handleLiveStop to fully terminate the live client.
- Line coalescing: consecutive transcript results from the same speaker append to the previous line rather than creating a new line. The line keeps its chunks as parts[] with the server's chunk id, which the action item jump uses (AUG-214).
- HTTP server upgrade: server/src/index.ts creates an http.Server wrapping the Express app, passes it to setupLiveTranscription() for WebSocket upgrade handling, then calls httpServer.listen().

### Loaded whisper model (AUG-219)

- Why: whisper-cli loads the 834 MB model on every call. On the user's PC (RTX 4060, CUDA) loading took 3.0–3.3 s and a 4 s chunk took 4.2–9.6 s in total, so local Live could not keep up with speech.
- liveWhisperServer.ts owns one whisper-server per August process, shared by all Live connections. Loading starts when the Live socket opens its action-items store, attaches a capture or sends its first chunk; a meeting-only socket never loads it.
- The process stops 15 s after the last Live session ends (LIVE_WHISPER_IDLE_MS). The time is short on purpose: the post-meeting whisper-cli job loads its own copy of the model, and llama-server may hold GPU memory too.
- Fallback: when whisper-server is missing, cannot start, crashes or answers with an error, the chunk goes to whisper-cli. The next start attempt waits 30 s per failure in a row, at most 300 s.
- A chunk that times out (20 s) is not repeated on whisper-cli, because whisper-cli is slower and the queue would only grow. After 2 timeouts in a row the process is stopped, and the next chunk loads it again.
- Text quality: whisper-server gets the same decoding and VAD flags as runWhisper(), plus --max-len -1. Without it whisper-server cuts segments in the middle of words.
- The process is restarted when the whisper binary, the model, the VAD model or the GPU mode changes. GPU problems are not classified here: the whisper-cli fallback switches GpuState to CPU, and the next start passes --no-gpu.
- Security: it listens on 127.0.0.1 on a free port behind a random URL prefix, because upstream whisper-server answers every web origin and has a /load endpoint.
- Windows CUDA only: 4 threads and above-normal process priority, because a busy CPU stretched single chunks from 0.6 s to seconds. CPU builds use every thread at normal priority; macOS needs root to raise priority.
- Cleanup: the process is killed when August closes. A pid file <dataDir>/whisper-server-<August pid>.pid lets the next start kill an orphan, but only when the August process that owned it is gone.

### Failures and logging (AUG-218)

- A failed chunk is skipped and the next one is transcribed, however many fail in a row. Rejected: stopping after N failures. Before AUG-218 three in a row ended Live until a manual restart and also cut off action items, Copilot and Assistant, while slow whisper runs come in bursts.
- User warning: {type: "live-health", failing: true} is sent at the first failure and failing: false at the next successful chunk. UI texts: See: frontend-design (TEXT GAPS).
- Queue: at most 6 waiting chunks (MAX_QUEUE_LENGTH), the oldest are dropped. Right after the model has loaded the limit is 40 (MAX_LOAD_BACKLOG) until the backlog is back to 6, because a loaded model works through it faster than speech.
- Failed chunk log: `[live] chunk failed: backend=…, reason=…, elapsed=… ms, queue=…, consecutive=…`; the reason is a timeout, the exit code or the first line of the error.
- Other log lines: `[live] queue full: dropped N chunk(s), …`, `[live] transcription recovered after N failed chunk(s)`, `[live] whisper model loaded in … ms`, `[live] loaded whisper model unavailable (…); using whisper-cli, next attempt in N s`, `[live] releasing the whisper model (…)` with the chunk count, average and slowest time.
- Transcript text is never logged, and reasons never reach the UI.
- The interrupted status now means a failed WebSocket connection, not failed chunks.

### Action items (AUG-165)

- Manual items: "Add an item" (live panel, Dock Strip, Ghost Caption, TranscriptView) creates an item with manual: true, source Me and both fields locked, so model merge/delete operations never touch it; live sends {type: "action-item-add", text, owner?}, a saved session uses POST /api/sessions/:id/action-items {text, owner?} (creates action-items.json when missing, participants taken from session.json).
- Manual items go to the extraction prompt inside "items", so the model does not re-extract them as new.
- Assistant items (AUG-199): `addAssistantItem` / pure `addAssistantItemToList` — exact normalizeForCompare match or actionTextSimilarity ≥ 0.6 against any item → duplicate (with praxisTaskId it marks that item's `praxis`); else a manual, locked item with source Me and `assistant: {projectPath, at}`, which the tolerant reader (sanitizeActionItemsFile) keeps through upload into action-items.json. Reached by the august MCP tool add_action_item, the WebSocket frame action-item-add with `assistant` (replied with assistant-item) and POST /api/live/:liveKey/action-items.
- LiveFeed tap (AUG-199): liveTranscription pushes every sent transcript line into the liveKey's LiveFeed (acquired at action-items-init only when the Active session is on or a copilot mode is not off); assistant-* frames go to assistantSession. See: ai-assistants.
- No session exists during a live recording; it is created by POST /api/sessions/upload after stop.
- The client generates a liveKey (crypto.randomUUID) per live recording, or at the first Start Live Text in a Default recording (AUG-188); items and participants are kept server-side per liveKey. The upload reads the key from a per-recording holder object (liveKeyHolder), so a key created mid-recording still attaches its items.
- The liveKey registry is shared by reconnects, Retry and Start Live Text again, so the same store is reused; Stop Live Text keeps the items and a restart under the same liveKey gets them back (the store replays its file on subscribe, verified in liveActionItems.ts AUG-188).
- Every change is persisted atomically (tmp + rename) to <sessionsDir>/../live-action-items/<liveKey>.json.
- The upload form field liveKey moves that file to <session dir>/action-items.json and writes participants {me, them} into session.json; items attach at the End Meeting upload.
- Pending files older than 7 days are deleted when a new store opens.
- Recovery uploads (recordingRecovery) and file uploads carry no liveKey, so they get no action items.
- Extraction runs only on the local language model (AUG-220). LiveActionItemsExtractor starts with every Live connection and checks localModelState(): 'ready', 'off' (not switched on) or 'missing' (on, not downloaded). While it is not ready every 5 s tick looks again, so switching the model on in Settings works mid-meeting.
- GPU priority (AUG-220): Live counts as behind when 3 or more chunks wait (LIVE_BEHIND_CHUNKS) or the whisper model is still loading. Then extraction and dedup do not start, and a running call is cancelled on the next 5 s tick.
- The gate is checked every 5 s and never calls sooner than 45 s after the previous call (ACTION_MIN_INTERVAL_MS), a hard bound of at most 80 calls per hour.
- A call fires when at least 25 new words arrived with a trigger phrase, or when 60 s passed with at least 8 new words.
- Trigger phrases are the ACTION_TRIGGERS constant list (for example «договорил», «сделаю», «к пятнице», "I'll", "by friday").
- The model receives participants, the current items with ids (newest 15, because the local model has a 4096-token context) and only the new speech (buffer of at most 4000 chars, oldest dropped).
- It also receives "context": the last ~600 chars of already-sent speech (ACTION_CONTEXT_CHARS), because a call can fire mid-phrase — a commitment started in one call and confirmed in the next ("…давай запишем, что это моя задача") was lost without it; items must be made or confirmed in the new speech.
- The model returns only new items {text, owner, source, lines}; exact-duplicate texts are skipped. `lines` are the prompt numbers of the 1–3 source entries (AUG-213).
- Item language (AUG-183): the extraction payload carries "language" from speechLanguage(context + new speech) — Cyrillic-dominant speech (>= 20 Cyrillic letters, not fewer than Latin) gives "Russian", or "Ukrainian" when >= 3 of і/ї/є/ґ appear; Latin or too little text gives null (no hint). The prompt requires every item text in that language. Why: with only "in the transcript's language" in an English prompt, models (the small local one above all) wrote items for a Russian meeting in English (2026-11-03).
- Dedup with the local model (AUG-162): when it is enabled and downloaded, every 20 s (if the list changed and has at least 2 items) withLocalLlm returns merge(into, from) operations by id (DEDUP_SYSTEM_PROMPT asks for merges only).
- Dedup guard (AUG-183): in applyDedupOps every delete op is dropped (a model may never remove an item; only the user deletes), and a merge is applied only when actionTextSimilarity(into, from) >= ACTION_MERGE_MIN_SIMILARITY (0.6): Jaccard overlap of word stems (lowercase, ё→е, words < 3 chars dropped, each cut to 5 chars), texts equal after normalization score 1.
- Why: in a 58-min dual-track meeting (2026-11-03) the small local model merged and deleted different tasks — ~14 items were added and ~13 removed, the session kept 1. The threshold is deliberately conservative: a missed merge leaves a visible duplicate, a wrong merge silently loses an agreed task.
- Dedup never returns a new list, only operations by id.
- Locks: a user edit of text, owner or context sets locked.text, locked.owner or locked.context; model operations never delete a locked item (isLocked counts all three, so an item with a user-edited context survives a merge).
- In a merge the item with a manual edit survives; if both were edited, the merge is skipped; users may delete any item.
- Speech leaves the buffer only after a reply; a skipped or failed call keeps it for the next attempt (buffer cap 4000 chars). A timeout, a cancelled call or an unavailable model waits 120 s, then 240 s; the first success resets the wait. Nothing is surfaced to the user.
- Panel state: in the action-items frame enabled is true only while the model is ready; otherwise offReason is 'manual' (meeting-only socket), 'model-off' or 'model-missing' (AUG-220). Manual and Assistant items work in every state.
- liveLocalSlot: one live local LLM call app-wide (non-blocking try-acquire) shared by extraction and dedup of every session; a busy slot skips the call. The batch semantic pass (semanticCheck, AUG-163) is deliberately not covered — it runs after recording and keeps its own behaviour.
- The 120 s spacing between local calls (AUG-168) is gone (AUG-220): it existed because whisper reloaded its model for every chunk, and at 2000 chars per call it would lose speech from the buffer. The GPU priority rule protects Live instead.
- Local request: LOCAL_EXTRACT_SYSTEM_PROMPT (stricter: explicit promises/assignments only, never invent — small models fabricate, AUG-161), oldest speech first up to 2000 chars (takeLocalChunk), maxTokens 400, timeout 45 s, no dedup in the request. The 45 s covers the HTTP call only; a cold llama-server start inside withLocalLlm can take longer and holds the slot.
- Results go through parseExtractionResponse and store.addItems (exact-duplicate skip); the 20 s dedup merges later.
- Log lines: `[actionItems] extraction #N (trigger|timeout): +k new, T total`, `… : unparseable`, `[actionItems] extraction skipped: live is behind|live fell behind|busy|local model unavailable|timeout, next call in >= N s|error` (written only when the reason changes) and `[actionItems] local dedup: a/n op(s) applied, r rejected by guard, T total`. Transcript and item text are never logged.
- [UNVERIFIED] Quality of local extraction on a real transcript was not measured at implementation (AUG-168).
- WebSocket frames: the client sends action-items-init (on open when liveKey is set), participants, action-item-edit and action-item-delete; the server sends the full action-items list after every change.
- Editing after stop uses GET /api/sessions/:id/action-items (404 when none), PATCH /api/sessions/:id/action-items/:itemId and DELETE on the same path; PATCH locks edited fields.
- REST writes are serialized per session, or routed through the live store if it still targets that session.
- action-items.json holds version 1, participants {me, them}, items and updatedAt; an item has id ('ai_' + 8 hex), text (at most 300 chars), owner, source, createdAt and optional locked, manual, praxis (AUG-166), context (at most 240 chars) and anchor (AUG-213); the file has an optional recordingStartedAt (epoch ms). Version stays 1: files written before AUG-213 load unchanged.
- Praxis export (AUG-166): the live panel sends {liveKey, transcript} (the in-memory live lines as `Speaker: text`, attached to separate cards as context; nothing is saved by August) and TranscriptView sends {sessionId} to POST /api/praxis/action-items; marking an item in the live store notifies the WebSocket listeners, so the live panel shows the task id without a reload.
- An item's optional praxis {taskId, projectPath, sentAt} is kept by the tolerant reader; the last send wins.
- transcript.md section (AUG-166): once a session has transcript.md, every item change (live store after upload, REST PATCH/POST/DELETE) rewrites the trailing "## Action items" section; transcription writes transcript.md together with the section. Before transcription finishes there is no transcript.md, so ending a live recording adds the section when the transcript is written.
- Owner is 'Me', 'Them', a free-text name or empty; source is 'Me' or 'Them' (who said it); Me and Them owners are shown as the participant names when set.
- Action item context and anchor (AUG-213, design AUG-211: @docs/mockups/AUG-211/findings.md): every item extracted from speech gets `anchor` {kind: 'said', atMs, speaker, quote, lineIds}; an item added by hand or by the assistant during a recording gets {kind: 'added', atMs}; an item added to a saved session gets no anchor. The `context` sentence (at most 240 chars) is not written by extraction since AUG-220; it comes from the user, from the Assistant, or from items saved earlier.
- Why extraction returns no context (AUG-213): small local models invent content (AUG-161), so LOCAL_EXTRACT_SYSTEM_PROMPT asks for `lines` only. The item still gets quote, speaker and time.
- Anchor time base (AUG-213): the client sends recordingStartedAt (micStartedAtRef, the same base as muteIntervals) in action-items-init on both the Live and the meeting-only socket; the store keeps it in the file. Every queued chunk is stamped with its arrival time (QueuedChunk.at) and a live line starts at chunkStartMs = arrival minus chunk duration; anchor.atMs = line start minus recordingStartedAt. Without recordingStartedAt (older client) anchors have no atMs.
- Numbered lines (AUG-213): the extraction payload numbers the entries of `context` and `transcript` consecutively (`n`), each new item returns `lines: [n, …]`, and buildSaidAnchor maps the numbers back to the extractor's own buffer entries. Quote, speaker, atMs and lineIds always come from the buffer, never from model text. Invalid or missing numbers give {kind: 'said', atMs of the first sent line} with no quote. Later calls still send items as {id, text, owner} only — quote and context are never sent back to the model.
- Anchor survival rules (AUG-213): a merge keeps the survivor's own anchor and context and takes the removed item's only when it has none and context is not locked; no model operation writes context or anchor after creation; a user edit of text or owner leaves both untouched; a user edit of context (PATCH or action-item-edit) sets locked.context.
- Anchor after transcription (AUG-213): lineIds are removed when the store moves into the session folder. Before transcript.md is written (first transcription and re-transcription, single and dual path) resolveSessionAnchors sets anchor.line = 0-based utterance index (same key as corrections): best word-stem overlap with the quote among lines within ±45 s of atMs (same speaker when the transcript has roles; at least 2 shared stems and overlap ≥ 0.5 of the shorter side), otherwise the last line at or before atMs, otherwise no line. The dual path adds the mic shift (micShiftSec) to atMs before matching.
- Anchor output (AUG-213): transcript.md adds one indented sub-line `  - Context: <summary> ([HH:MM:SS])` under an item with context (items without context render as before); a Praxis separate card gets a `## Context` block (summary, `Said by <name> at HH:MM:SS`, quote) before the transcript, which stays attached in full; the common card lists summaries under `## Context` in the description and keeps the checklist lines. august MCP list_action_items returns context, said_at and quote; add_action_item and POST /api/live/:liveKey/action-items accept an optional context. Display times use atMs as stored (without the dual-path mic shift).
- Not verified (AUG-213): the WebSocket path in liveTranscription.ts was checked by types and unit tests only, not in a real meeting.
- Anchor on the client (AUG-214): the live column resolves `anchor.lineIds` against the ids of the `transcript` frames it still shows; the session card uses `anchor.line`. Clearing the live window therefore disables the jump but never the summary or the quote, which live in the item. The `action-item-edit` frame and the session PATCH carry `context` from the summary editor. UI rules: See: frontend-design (Action items panel, AUG-214).

## Components

- liveWhisperServer (component): used by liveTranscription; depends on whisper.ts, gpuBackend and llmServer helpers (AUG-219).
- liveActionItems (component): part of liveTranscription; depends on llmServer (AUG-165, AUG-220).
- ActionItemsPanel (component): part of LiveTranscriptPanel; used by TranscriptView (AUG-165).
- transcriptActionItems (component): used by liveActionItems (AUG-166).
- HoldToStopButton (component): shared 1.5 s hold-to-stop control (AUG-182).
- LiveTranscriptPanel uses HoldToStopButton (AUG-182).

## Invariants

- Live transcription never modifies the MediaRecorder streams or the existing upload/transcription pipeline.
- The WebSocket endpoint is /api/live-transcribe — it handles upgrade requests on the shared HTTP server.
- Live and batch decode with the same settings: whisper-server gets the same decoding and VAD flags as runWhisper(), and the fallback is runWhisper() itself (AUG-219).
- Live chunks use the same process-wide GPU mode as batch jobs (GpuState in services/gpuBackend.ts); after a Vulkan failure flips the mode, every later chunk runs --no-gpu directly with no per-chunk retry.
- Filler and hallucination filtering runs identically on whisper-server and whisper-cli output.
- Path safety (Windows 8.3 short paths) is handled inside runWhisper and liveWhisperServer, not in liveTranscription.ts.
- Temporary WAV files are written to server/data/live-tmp/ (ASCII-safe), not os.tmpdir() which may resolve to a Cyrillic path.
- The server drops queued chunks beyond MAX_QUEUE_LENGTH (6), or MAX_LOAD_BACKLOG (40) right after the model has loaded, to prevent backpressure buildup.
- Failed chunks never end a Live connection, however many occur in a row (AUG-218).
- {type: "warning"} is sent only for problems with attaching system audio; failing chunks use {type: "live-health"}.
- The client reports onMicUnavailable when the mic stream is null or has no audio tracks — the panel shows "Them only" notice.
- Pause/resume is bidirectional: the client stops feeding chunks to the accumulator AND sends a JSON control message so the server can skip any queued work.
- LiveTranscriptionClient.stop() disconnects all Web Audio nodes, closes the AudioContext, sends a stop control message, and closes the WebSocket.
- The live panel closes automatically when recording stops (stopRecording sets liveActive and liveHidden to false).
- Closing the panel (×) hides it without stopping transcription — only Stop Live Text (1.5 s hold) or stopRecording (End Meeting / circuit center node, both 1.5 s hold; global hotkey and tray instant) terminates the live client.
- Clear and Copy & Clear remove only displayed lines; transcription, audio capture, the WebSocket, action items and participants are untouched.
- confirmAction is 'clearAll' | null (AUG-182): only Clear can confirm; stop controls are protected by the 1.5 s hold, not a dialog.
- Copy & Clear never removes a line before the clipboard write resolves.
- The Vite dev proxy must have ws: true on the /api proxy config for WebSocket upgrade forwarding.
- The binary WebSocket audio frame format is unchanged by AUG-113; attach-capture is a separate JSON text frame parsed by parseLiveControlFrame (malformed frames are ignored).
- Detach/flush order on stop: stopCapture() ends the tee first (sink.onEnd('stop') flushes the accumulator's partial window into the transcription queue when ≥0.5 s of fresh audio arrived), then stops ffmpeg and finalizes the WAV, so the post-recording dual-track transcript is produced exactly as for a non-live capture.
- Closing the WebSocket or sending stop only detaches the sink — the server capture keeps recording until POST /api/capture/stop; a WAV from a live-attached capture is format-identical (16 kHz mono pcm_s16le, 44-byte header) to a non-live one.
- One sink per capture: a second attach-capture for the same captureId gets a warning and the first binding stays.
- Live action items never change a field the user edited: model operations are only merges by id and skip locked items (AUG-165).
- A model never removes a distinct item: delete ops from any model are dropped, and a merge needs actionTextSimilarity >= ACTION_MERGE_MIN_SIMILARITY on the server (AUG-183). Do not trust the model's judgement of "same task" without this check.
- Action-item extraction is never called more often than once per 45 s per connection (at most 80 calls per hour) (AUG-165).

## Route-Specific Constraints

- Live audio, transcript text, participant names and action items stay on the machine, except what Copilot and Assistant send to Claude after the user opts in (See: ai-assistants).
- transcript.md is built only by the batch path, apart from the trailing Action items section (AUG-166). Live text is never saved as a transcript; only action items and participants are (AUG-165). Exception accepted by the user on 2026-11-16 (AUG-211, implemented in AUG-213): an action item's anchor keeps a verbatim quote of at most 400 chars of the 1–3 live lines it came from, in the pending file and then in action-items.json.
- Post-recording transcription always runs whisper-cli on the full files, never the live whisper-server (AUG-219).
- The binary frame format is alignment-sensitive: Float32 samples are written sample-by-sample via DataView to avoid TypedArray 4-byte alignment issues with variable-length headers.
- The ws npm package is a server dependency (server/package.json); the client uses the browser's native WebSocket API.
- RecordingModePicker is shown only when starting a new recording, never during an active recording.
- A failed WebSocket connection sets the panel to interrupted status; whisper failures only show the missing-text warning. Neither stops or affects the underlying MediaRecorder recording.

## Key Files

- server/src/services/liveTranscription.ts — WebSocket server, chunk decoding, WAV writing, chunk queue, filtering, live-health; chunks go to liveWhisperServer with runWhisper() as fallback.
- server/src/services/liveWhisperServer.ts — the whisper-server process that keeps the model loaded during Live: start, hold / idle stop, requests, fallback back-off, orphan cleanup (AUG-219).
- client/src/services/liveTranscriptionClient.ts — LiveTranscriptionClient class, ChunkAccumulator, resampling, binary encoding, control messages.
- client/src/components/LiveTranscriptPanel.tsx — real-time transcript display panel with auto-scroll, controls, and warning display.
- client/src/components/RecordingModePicker.tsx — one-step ring modal: Default / Live.
- client/src/components/FileUpload.tsx — integration point: mode selection, live client lifecycle, state management.
- server/src/index.ts — HTTP server creation and WebSocket upgrade setup.
- server/src/services/liveChunking.ts — ChunkAccumulator, speech gate (speechDurationMs/hasEnoughSpeech), PCM feeder, control-frame parser; tests in liveChunking.test.ts.
- server/src/services/systemCapture.ts — live PCM tee (LIVE_TEE_ARGS, CaptureLiveSink, attachLiveSink) for server-fed Them audio.
- server/src/services/liveActionItems.ts — action items store/registry per liveKey, gate, local extraction and dedup, liveLocalSlot (AUG-168), lock rules, session attach and REST helpers (AUG-165).
- client/src/components/ActionItemsPanel.tsx — Action items panel shared by the live panel and TranscriptView (AUG-165).
- server/src/services/transcriptActionItems.ts — transcript.md Action items section and Praxis card drafts (AUG-166).
- client/src/components/HoldToStopButton.tsx — shared hold-to-stop button (AUG-182).
