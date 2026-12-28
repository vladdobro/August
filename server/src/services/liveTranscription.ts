// WebSocket endpoint for live (in-progress) transcription. This is an
// additive layer on top of the existing record-then-upload-then-transcribe
// pipeline (routes/sessions.ts + services/whisper.ts) — it does not touch
// that pipeline. The client streams short raw-PCM windows (captured
// alongside, not instead of, the existing MediaRecorder capture) over this
// socket; each window is decoded independently with local whisper and the
// resulting text is pushed straight back to the client for a live transcript
// panel. Nothing here is persisted to disk beyond the lifetime of a chunk.
//
// AUG-113: when the system track is captured server-side (systemCapture.ts,
// started with { live: true }), the client sends a text control frame
// { type: 'attach-capture', captureId, language } right after connect. The
// server binds that capture's PCM tee to this connection: raw s16le bytes go
// through LivePcmFeeder → ChunkAccumulator (same 4 s / 1 s / RMS 0.006 rules as
// the browser tap) and are queued as speaker Them. Detach never stops the
// capture; stopCapture() ends the tee, whose onEnd flushes the last partial
// window here before the WAV is finalized.
//
// AUG-220: local whisper is the only live engine.
//
// AUG-199: with the Active session on (or a copilot mode on) the connection also fills a per-liveKey LiveFeed (in memory only) and, with the session on, joins the meeting assistant (assistant-* frames, services/assistantSession.ts).
//
// AUG-200: action-items-init with meetingOnly (a recording without Live Text) joins only the action-items store and the meeting assistant: no audio, capture, extractor, LiveFeed or copilot.
//
// AUG-165: with an action-items-init frame (liveKey per recording) the connection joins that recording's action-items store; a LiveActionItemsExtractor collects items with the local model when it is enabled and downloaded. Items and participants are persisted (pending file -> session folder on upload); live text still is not, except the short quote kept in an item's anchor (AUG-213).
//
// AUG-218: failed chunks never end the connection; { type: 'live-health', failing } is sent when a run of failures starts and when the next chunk succeeds. Reasons go to the log only.
//
// AUG-219: local chunks go to one whisper-server that keeps the model loaded while a Live session is open (liveWhisperServer.ts); whisper-cli is the fallback.

import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer, WebSocket, type RawData } from 'ws';

import { config } from '../config.js';
import { runWhisper, WhisperError } from './whisper.js';
import { holdLiveWhisper, liveWhisperState, transcribeWithLiveWhisper } from './liveWhisperServer.js';
import { describeExit, gpuState } from './gpuBackend.js';
import { FILLER_ONLY_TEXTS, isHallucination, normalize, stripCreditHallucination } from './transcriptMerger.js';
import { attachLiveSink, CaptureError, type LiveSinkHandle } from './systemCapture.js';
import { LivePcmFeeder, chunkStartMs, parseLiveControlFrame, SAMPLE_RATE } from './liveChunking.js';
import { openLiveActionItems, releaseLiveActionItems, localModelState, LiveActionItemsExtractor, type LiveActionItemsStore, type LocalModelState } from './liveActionItems.js';
import { acquireLiveFeed, releaseLiveFeed, type LiveFeed } from './liveFeed.js';
import { attachAssistantSocket, type AssistantSocketHandle } from './assistantSession.js';
import { attachCopilotSocket, type CopilotSocketHandle } from './copilotEngine.js';
import { AI_SESSION_CONSENT_VERSION, readConsent } from './assistantState.js';
import { readPreferences } from './preferencesStore.js';
import type { ActionItemsFile } from '../types.js';

type Speaker = 'Me' | 'Them';

interface DecodedChunk {
  speaker: Speaker;
  language: string;
  samples: Float32Array;
}

const MAX_QUEUE_LENGTH = 6;
// AUG-219: the first model load can take over 10 s on a cold disk, longer than MAX_QUEUE_LENGTH covers with two speakers. A loaded model
// works through that backlog several times faster than speech, so those chunks are kept instead of dropped.
const MAX_LOAD_BACKLOG = 40;
const LIVE_BEHIND_CHUNKS = 3; // AUG-220: two speakers normally leave at most one or two chunks waiting; from here action items give the GPU back to whisper
const CHUNK_TIMEOUT_MS = 20_000;

// Live chunks are written next to the sessions dir (server/data/live-tmp),
// never os.tmpdir() — on this machine the Windows account name is Cyrillic,
// so os.tmpdir() resolves to a non-ASCII path that crashes whisper-cli
// outright (same issue documented in whisper.ts's toSafePath).
const LIVE_TMP_DIR = path.resolve(config.sessionsDir, '..', 'live-tmp');

/// Decodes one binary chunk message. Wire format (all little-endian):
///   byte 0      speaker: 0 = Them, 1 = Me
///   byte 1      language string length in bytes (L)
///   bytes 2..2+L  UTF-8 language code (e.g. "auto", "en", "ru")
///   remaining   Float32 PCM samples at 16kHz mono
/// Read via Buffer's byte-at-a-time accessors (not a Float32Array view over
/// the raw bytes) so alignment of the incoming Buffer never matters.
function decodeChunkMessage(data: Buffer): DecodedChunk {
  const speakerByte = data.readUInt8(0);
  const langLen = data.readUInt8(1);
  const language = data.toString('utf-8', 2, 2 + langLen) || 'auto';
  const headerLen = 2 + langLen;
  const sampleCount = Math.floor((data.length - headerLen) / 4);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = data.readFloatLE(headerLen + i * 4);
  }
  return { speaker: speakerByte === 1 ? 'Me' : 'Them', language, samples };
}

/// Writes a Float32 PCM buffer as a 16kHz mono 16-bit WAV file.
function writeWav(filePath: string, pcmFloat32: Float32Array): Promise<void> {
  const numSamples = pcmFloat32.length;
  const bytesPerSample = 2;
  const dataSize = numSamples * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * bytesPerSample, 28);
  buffer.writeUInt16LE(bytesPerSample, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, pcmFloat32[i]));
    const val = s < 0 ? s * 32768 : s * 32767;
    buffer.writeInt16LE(Math.round(val), 44 + i * 2);
  }

  return fs.writeFile(filePath, buffer);
}

/// True when whisper's output for a 4s chunk is empty or one of the known
/// silence/hallucination artifacts — reuses the exact same filler set and
/// hallucination blacklist the batch pipeline (transcriptMerger.ts) applies,
/// so live and post-hoc transcripts agree on what counts as "not speech".
function isLikelyFiller(text: string): boolean {
  const normalized = normalize(text);
  if (normalized.length === 0) return true;
  if (FILLER_ONLY_TEXTS.has(normalized)) return true;
  if (isHallucination(normalized)) return true;
  return false;
}

async function transcribeChunk(wavPath: string, language: string): Promise<string> {
  const kept = await transcribeWithLiveWhisper(wavPath, language, CHUNK_TIMEOUT_MS);
  if (kept !== null) return kept;
  const outputBase = wavPath.slice(0, -path.extname(wavPath).length);
  // Silero VAD (AUG-127): a chunk with no detected speech decodes to no segments, so it emits no line. Missing model → runWhisper warns once and decodes without VAD.
  const parsed = await runWhisper({
    audioPath: wavPath,
    language,
    vad: true,
    outputBase,
    timeoutMs: CHUNK_TIMEOUT_MS,
    maxBuffer: 1024 * 1024 * 16,
  });
  return (parsed.transcription ?? [])
    .map((entry) => (entry.text ?? '').trim())
    .filter((t) => t.length > 0)
    .join(' ')
    .trim();
}

/// Log-only reason of a failed chunk (AUG-218). Never contains transcript text: whisper-cli prints segments to stdout, and only
/// the exit info and stderr are used here.
function describeChunkFailure(err: unknown): string {
  // runWhisper wraps a process that could not be loaded in a second WhisperError, so the exit info may sit on the cause.
  const exit = err instanceof WhisperError
    ? err.exit ?? (err.cause instanceof WhisperError ? err.cause.exit : undefined)
    : undefined;
  // Live chunks have no trackingKey, so nothing but execFile's own timeout sets `killed` (a maxBuffer overflow carries a string code).
  if (exit?.killed && typeof exit.code !== 'string') return `timeout after ${CHUNK_TIMEOUT_MS} ms`;
  if (exit) return describeExit(exit);
  const message = err instanceof Error ? err.message : String(err);
  return message.split(/\r?\n/)[0].slice(0, 200);
}

interface QueuedChunk {
  speaker: Speaker;
  language: string;
  samples: Float32Array;
  at: number; // AUG-213: arrival time (epoch ms)
}

export function setupLiveTranscription(server: HttpServer): void {
  const wss = new WebSocketServer({ server, path: '/api/live-transcribe' });

  wss.on('connection', (ws: WebSocket) => {
    const queue: QueuedChunk[] = [];
    let processing = false;
    let stopped = false;
    let paused = false;
    let consecutiveFailures = 0;
    let droppedChunks = 0;
    let catchingUp = false;
    let captureSink: LiveSinkHandle | null = null;

    const detachCapture = () => {
      captureSink?.detach();
      captureSink = null;
    };

    const send = (payload: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    };

    // AUG-165: action items of this recording (shared store per liveKey) and their extractor.
    let modelState: LocalModelState = 'off';
    let actionKey: string | null = null;
    let meetingOnly = false;
    // AUG-219: loads the model before the first chunk; not for meeting-only sockets.
    let releaseModel: (() => void) | null = null;
    const holdModel = () => {
      if (!releaseModel && !stopped && !meetingOnly) releaseModel = holdLiveWhisper();
    };
    const dropModel = () => {
      releaseModel?.();
      releaseModel = null;
    };
    let actionStore: LiveActionItemsStore | null = null;
    let actionExtractor: LiveActionItemsExtractor | null = null;
    let unsubscribeActions: (() => void) | null = null;
    const sendActionItems = (file: ActionItemsFile) => {
      const offReason = meetingOnly ? 'manual' : modelState === 'off' ? 'model-off' : modelState === 'missing' ? 'model-missing' : null;
      send({ type: 'action-items', enabled: offReason === null, offReason, participants: file.participants, items: file.items });
    };
    // Runs even while the model is off: it notices when the user switches it on.
    const maybeStartExtractor = () => {
      if (stopped || meetingOnly || !actionStore || actionExtractor) return;
      actionExtractor = new LiveActionItemsExtractor(actionStore, undefined, {
        liveBehind: () => queue.length >= LIVE_BEHIND_CHUNKS || liveWhisperState() === 'loading',
        onModelState: (s) => {
          if (s === modelState) return;
          modelState = s;
          if (actionStore) sendActionItems(actionStore.file);
        },
      });
      actionExtractor.start();
    };
    // AUG-199: live feed + meeting assistant. Default off: no feed, no assistant, no child unless the user turned the session on (consent current).
    let feed: LiveFeed | null = null;
    let assistant: AssistantSocketHandle | null = null;
    let assistantInit: Promise<void> | null = null;
    let copilot: CopilotSocketHandle | null = null;
    const setupAssistant = async () => {
      if (stopped || !actionKey) return;
      const prefs = await readPreferences();
      const consent = readConsent(prefs.aiConsent);
      const sessionOn = prefs.aiSessionEnabled === true && !!consent && consent.version >= AI_SESSION_CONSENT_VERSION;
      const copilotOn = prefs.aiCopilotMode === 'local' || prefs.aiCopilotMode === 'claude' || prefs.aiCopilotMode === 'always';
      if (stopped || !actionKey) return;
      if (!meetingOnly && (sessionOn || copilotOn) && !feed) feed = acquireLiveFeed(actionKey);
      if (sessionOn && !assistant) assistant = attachAssistantSocket(actionKey, send);
      if (!meetingOnly && copilotOn && !copilot) copilot = attachCopilotSocket(actionKey, send);
    };
    const handleAssistantFrame = async (frame: Parameters<AssistantSocketHandle['handleFrame']>[0]) => {
      if (!assistant) {
        await assistantInit;
        if (!assistant) {
          assistantInit = setupAssistant().catch(() => {});
          await assistantInit;
        }
      }
      if (assistant) assistant.handleFrame(frame);
      else send({ type: 'assistant-status', projectPath: frame.projectPath, state: 'session-off', praxis: false, spentUsd: 0, limitUsd: 0 });
    };
    // AUG-197: meeting copilot frames. A mode switched on mid-meeting re-reads the preferences (and acquires the feed) here.
    const handleCopilotFrame = async (frame: Parameters<CopilotSocketHandle['handleFrame']>[0]) => {
      if (!copilot) {
        await assistantInit;
        if (!copilot) {
          assistantInit = setupAssistant().catch(() => {});
          await assistantInit;
        }
      }
      if (copilot) copilot.handleFrame(frame);
      else if (frame.type === 'copilot-open') {
        send({ type: 'copilot-status', projectPath: frame.projectPath, mode: 'off', savedMode: 'off', model: 'sonnet', state: 'paused', counts: { shown: 0, silent: 0, dismissed: 0 } });
      }
    };
    const stopActionItems = () => {
      actionExtractor?.stop(); actionExtractor = null;
      unsubscribeActions?.(); unsubscribeActions = null;
      if (actionStore) { releaseLiveActionItems(actionStore.liveKey); actionStore = null; }
      assistant?.detach(); assistant = null;
      copilot?.detach(); copilot = null;
      if (feed && actionKey) releaseLiveFeed(actionKey);
      feed = null;
    };

    const processQueue = async () => {
      if (processing) return;
      processing = true;

      while (queue.length > 0 && !stopped) {
        if (queue.length <= MAX_QUEUE_LENGTH) catchingUp = false;
        const limit = catchingUp && liveWhisperState() === 'ready' ? MAX_LOAD_BACKLOG : MAX_QUEUE_LENGTH;
        const overflow = queue.length - limit;
        if (overflow > 0) {
          queue.splice(0, overflow);
          droppedChunks += overflow;
          console.warn(`[live] queue full: dropped ${overflow} chunk(s), ${droppedChunks} since connect, queue=${queue.length}`);
        }

        const chunk = queue.shift()!;
        if (paused) continue;

        const wavPath = path.join(LIVE_TMP_DIR, `chunk-${randomUUID()}.wav`);
        const startedAt = Date.now();
        const modelWasReady = liveWhisperState() === 'ready';

        try {
          // Inside the try: a throw out of this loop would leave `processing` set and silently end Live (AUG-218).
          await fs.mkdir(LIVE_TMP_DIR, { recursive: true });
          await writeWav(wavPath, chunk.samples);
          const text = await transcribeChunk(wavPath, chunk.language);

          if (consecutiveFailures > 0) {
            console.log(`[live] transcription recovered after ${consecutiveFailures} failed chunk(s)`);
            consecutiveFailures = 0;
            send({ type: 'live-health', failing: false });
          }

          if (!isLikelyFiller(text)) {
            const cleaned = stripCreditHallucination(text);
            if (cleaned.length > 0 && !isLikelyFiller(cleaned)) {
              const id = randomUUID();
              send({ type: 'transcript', id, speaker: chunk.speaker, text: cleaned });
              actionExtractor?.addTranscript(id, chunk.speaker, cleaned, chunkStartMs(chunk.at, chunk.samples.length));
              feed?.push({ id, speaker: chunk.speaker, text: cleaned });
            }
          }
        } catch (err) {
          // AUG-218: a failed chunk is skipped and Live goes on. Stopping after N failures was rejected: slow whisper runs come in
          // bursts, and a stop also cut off action items, Copilot and Assistant until the user restarted Live by hand.
          consecutiveFailures++;
          console.warn(`[live] chunk failed: backend=${gpuState.backend()}, reason=${describeChunkFailure(err)}, elapsed=${Date.now() - startedAt} ms, queue=${queue.length}, consecutive=${consecutiveFailures}`);
          if (consecutiveFailures === 1) send({ type: 'live-health', failing: true });
        } finally {
          fs.unlink(wavPath).catch(() => {});
          if (!modelWasReady && liveWhisperState() === 'ready') catchingUp = true;
        }
      }

      processing = false;
    };

    /// AUG-113: bind a server-side capture's PCM tee to this connection as Them.
    const attachCapture = (captureId: string, language: string) => {
      if (captureSink) {
        send({ type: 'warning', message: 'System audio is already attached to this live session' });
        return;
      }
      const feeder = new LivePcmFeeder((samples) => {
        if (stopped) return;
        holdModel();
        queue.push({ speaker: 'Them', language, samples, at: Date.now() });
        void processQueue();
      });
      try {
        captureSink = attachLiveSink(captureId, {
          onPcm: (pcm) => { if (!paused && !stopped) feeder.feed(pcm); },
          onEnd: () => {
            // Capture stopped (or ffmpeg exited): push the last partial window
            // through transcription; the queue drains on its own.
            captureSink = null;
            if (!stopped) feeder.flush();
          },
        });
        send({ type: 'capture-attached', captureId });
      } catch (err) {
        const reason = err instanceof CaptureError ? err.message : 'unknown error';
        send({ type: 'warning', message: `System audio not attached (${reason}) — live transcript continues with the microphone only` });
      }
    };

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (stopped) return;

      if (isBinary && Buffer.isBuffer(data)) {
        if (meetingOnly) return;
        try {
          const chunk = decodeChunkMessage(data);
          if (chunk.samples.length > 0) {
            holdModel();
            queue.push({ ...chunk, at: Date.now() });
            void processQueue();
          }
        } catch {
          // malformed binary frame; ignore
        }
        return;
      }

      const frame = parseLiveControlFrame(data.toString());
      if (!frame) return; // malformed control message; ignore
      switch (frame.type) {
        case 'stop':
          stopped = true;
          queue.length = 0;
          detachCapture();
          dropModel();
          stopActionItems();
          break;
        case 'pause':
          paused = true;
          break;
        case 'resume':
          paused = false;
          if (queue.length > 0) void processQueue();
          break;
        case 'attach-capture':
          if (meetingOnly) break;
          holdModel();
          attachCapture(frame.captureId, frame.language);
          break;
        case 'action-items-init':
          if (actionKey) break; // one store per connection
          actionKey = frame.liveKey;
          if (frame.meetingOnly) { meetingOnly = true; queue.length = 0; detachCapture(); dropModel(); }
          if (!meetingOnly) holdModel();
          void Promise.all([openLiveActionItems(frame.liveKey), localModelState()]).then(([store, state]) => {
            if (stopped) { releaseLiveActionItems(frame.liveKey); return; }
            actionStore = store;
            modelState = state; // before subscribe, so the first frame is right
            if (frame.recordingStartedAt) store.setRecordingStartedAt(frame.recordingStartedAt);
            if (frame.participants) store.setParticipants(frame.participants);
            unsubscribeActions = store.subscribe(sendActionItems);
            maybeStartExtractor();
            assistantInit = setupAssistant().catch(() => {});
          }).catch((err) => console.warn(`[actionItems] could not open store: ${(err as Error).message}`));
          break;
        case 'participants':
          actionStore?.setParticipants({ me: frame.me, them: frame.them });
          break;
        case 'action-item-edit':
          actionStore?.editItem(frame.id, { text: frame.text, owner: frame.owner, context: frame.context });
          break;
        case 'action-item-delete':
          actionStore?.removeItem(frame.id);
          break;
        case 'action-item-add':
          if (frame.assistant) {
            const r = actionStore?.addAssistantItem({ text: frame.text, owner: frame.owner, projectPath: frame.assistant.projectPath });
            if (r) send({ type: 'assistant-item', projectPath: frame.assistant.projectPath, messageId: frame.assistant.messageId ?? '', status: r.status, id: r.id });
          } else {
            actionStore?.addManualItem({ text: frame.text, owner: frame.owner });
          }
          break;
        case 'assistant-open':
        case 'assistant-ask':
        case 'assistant-task':
        case 'assistant-stop':
          void handleAssistantFrame(frame);
          break;
        case 'copilot-open':
        case 'copilot-close':
        case 'copilot-dismiss':
        case 'copilot-mode':
          void handleCopilotFrame(frame);
          break;
      }
    });

    ws.on('close', () => {
      stopped = true;
      queue.length = 0;
      detachCapture();
      dropModel();
      stopActionItems();
    });
  });
}
