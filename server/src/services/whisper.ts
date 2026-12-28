import { execFile, type ChildProcess, type ExecFileException } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { config, AUDIO_BOOST, WHISPER_DECODING } from '../config.js';
import { getModelStatus } from './modelDownloader.js';
import type { TranscriptionLanguage, TranscriptSegment, WhisperJsonOutput } from '../types.js';
import {
  classifyWhisperFailure,
  countCudaDevices,
  countVulkanDevices,
  describeExit,
  gpuState,
  isNativeGpuBinary,
  isProcessLoadFailure,
  NO_CUDA_DEVICE_REASON,
  NO_VULKAN_DEVICE_REASON,
  ranOnCpuWithoutCudaDevice,
  ranOnCpuWithoutVulkanDevice,
  runWithGpuFallback,
  type GpuBackend,
  type WhisperExit,
} from './gpuBackend.js';
import { isVideoContainer, classifyVideoProbe, VIDEO_NO_AUDIO_MESSAGE, VIDEO_UNREADABLE_MESSAGE } from './mediaFormats.js';

export class WhisperError extends Error {
  /// Set only when whisper-cli itself ran and exited abnormally (not for pre-flight or output-file errors).
  exit?: WhisperExit;
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'WhisperError';
  }
}

const WAV_EXTENSIONS = new Set(['.wav']);

export const FFMPEG_MISSING_MESSAGE = [
  '❌ ffmpeg not found. Run `npm run setup` — it downloads a bundled ffmpeg into whisper/bin/<platform>/ next to whisper-cli.',
  '   Alternatively set FFMPEG_PATH to an ffmpeg executable, or install one manually as a fallback:',
  '   macOS:   brew install ffmpeg',
  '   Windows: winget install ffmpeg',
].join('\n');

/// User-facing (session error) text when whisper-cli cannot even be loaded. With the Windows Vulkan build that is a
/// missing/broken vulkan-1.dll, which --no-gpu cannot work around (static import). `npm run setup` bundles the loader
/// (AUG-117), so on a complete install this is unreachable — reaching it means the bin folder is incomplete. Details go
/// to the server log only.
export const WHISPER_RUNTIME_MISSING_MESSAGE =
  'Transcription engine could not start: a required component is missing from the whisper install. Run `npm run setup` again (desktop app: reinstall August), then try again.';

/// Log-only line for the no-Vulkan-device case (plain language in the UI comes from /api/health gpuBackend = cpu).
const NO_VULKAN_DEVICE_LOG =
  'whisper-cli found no Vulkan device on this computer (no GPU driver with Vulkan support); transcription runs on CPU for this server run';

/// Turns an execFile ffmpeg failure into a WhisperError, using the friendlier
/// FFMPEG_MISSING_MESSAGE when the failure is the resolved ffmpeg executable not being found (ENOENT).
function ffmpegError(error: ExecFileException, stderr: string, fallbackMessage: string): WhisperError {
  if (error.code === 'ENOENT') return new WhisperError(FFMPEG_MISSING_MESSAGE, error);
  const meaningful = stderr
    .split(/\r?\n/)
    .filter(l => /^\[|^Error |error:/i.test(l.trim()))
    .join('\n')
    .trim();
  return new WhisperError(`${fallbackMessage}${meaningful || error.message}`, error);
}

const activeProcesses = new Map<string, ChildProcess[]>();

/// Bumped by cancelTranscription so a job that is queued or between its two tracks notices the cancel (AUG-125).
const cancelGenerations = new Map<string, number>();

/// Post-recording jobs run one whisper-cli at a time (AUG-125): two GPU-backed processes fight over one Metal/Vulkan
/// device and 2×(N-1) CPU threads. Live chunks call runWhisper directly and never wait here.
let batchTail: Promise<void> = Promise.resolve();

function acquireBatchSlot(): Promise<() => void> {
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const previous = batchTail;
  batchTail = previous.then(() => done);
  return previous.then(() => release);
}

/// Call once when a background transcription job starts; the returned check turns true after cancelTranscription(key).
export function beginTranscriptionJob(key: string): () => boolean {
  const generation = cancelGenerations.get(key) ?? 0;
  return () => (cancelGenerations.get(key) ?? 0) !== generation;
}

export function cancelTranscription(key: string): boolean {
  cancelGenerations.set(key, (cancelGenerations.get(key) ?? 0) + 1);
  const procs = activeProcesses.get(key);
  if (!procs || procs.length === 0) return false;
  for (const child of procs) {
    child.kill();
  }
  activeProcesses.delete(key);
  return true;
}

export function isTranscribing(key: string): boolean {
  const procs = activeProcesses.get(key);
  return !!procs && procs.length > 0;
}

export function getActiveTrackingKeys(): string[] {
  return Array.from(activeProcesses.keys());
}

/// Registers a child process under a session key in the shared process map, so cancelTranscription kills it and
/// isTranscribing / orphan recovery see it (AUG-149: yt-dlp). Returns the untrack callback (call once the child exits).
export function trackChildProcess(key: string, child: ChildProcess): () => void {
  if (!activeProcesses.has(key)) activeProcesses.set(key, []);
  activeProcesses.get(key)!.push(child);
  return () => {
    const procs = activeProcesses.get(key);
    if (!procs) return;
    const idx = procs.indexOf(child);
    if (idx >= 0) procs.splice(idx, 1);
    if (procs.length === 0) activeProcesses.delete(key);
  };
}

/// Probes the audio streams of a video container before conversion (AUG-144): no audio track or an unreadable file get a
/// plain-language WhisperError instead of ffmpeg's raw output.
async function assertVideoHasAudio(videoPath: string, sessionKey?: string): Promise<void> {
  const result = await new Promise<{ kind: ReturnType<typeof classifyVideoProbe>; error: ExecFileException | null; stderr: string }>((resolve) => {
    const child = execFile(
      config.ffprobePath,
      ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', videoPath],
      { timeout: 30_000 },
      (error, stdout, stderr) => {
        if (sessionKey) {
          const procs = activeProcesses.get(sessionKey);
          if (procs) {
            const idx = procs.indexOf(child);
            if (idx >= 0) procs.splice(idx, 1);
            if (procs.length === 0) activeProcesses.delete(sessionKey);
          }
        }
        resolve({ kind: classifyVideoProbe(error, String(stdout ?? '')), error, stderr: String(stderr ?? '') });
      },
    );
    if (sessionKey) {
      if (!activeProcesses.has(sessionKey)) activeProcesses.set(sessionKey, []);
      activeProcesses.get(sessionKey)!.push(child);
    }
  });
  if (result.kind === 'missing-ffprobe') throw new WhisperError(FFMPEG_MISSING_MESSAGE, result.error);
  if (result.kind === 'no-audio') throw new WhisperError(VIDEO_NO_AUDIO_MESSAGE);
  if (result.kind === 'unreadable') {
    console.warn(`[ensureWav] ffprobe could not read ${path.basename(videoPath)}: ${result.stderr.trim() || result.error?.message}`);
    throw new WhisperError(VIDEO_UNREADABLE_MESSAGE, result.error);
  }
}

/// Converts any non-WAV input to a 16 kHz mono WAV next to it. Video containers (.mp4/.mov, AUG-144) go through the same
/// path with the video stream dropped (-vn) after an audio-track probe. The source file is never modified or deleted;
/// the WAV is a derivative beside it.
export async function ensureWav(audioPath: string, sessionKey?: string): Promise<string> {
  const ext = path.extname(audioPath).toLowerCase();
  if (WAV_EXTENSIONS.has(ext)) return audioPath;

  const stat = await fs.stat(audioPath);
  if (stat.size === 0) {
    throw new WhisperError(`Audio file is empty (0 bytes): ${path.basename(audioPath)}`);
  }

  if (ext === '.webm') {
    const fh = await fs.open(audioPath, 'r');
    const buf = Buffer.alloc(4);
    await fh.read(buf, 0, 4, 0);
    await fh.close();
    if (buf[0] !== 0x1A || buf[1] !== 0x45 || buf[2] !== 0xDF || buf[3] !== 0xA3) {
      throw new WhisperError(
        'Audio file is corrupted (invalid WebM header). This can happen when a recording is recovered after a crash — please re-record.',
      );
    }
  }

  // ext is lowercased for matching; strip the real extension so `audio.MOV` -> `audio`.
  const baseName = path.basename(audioPath, path.extname(audioPath));
  const wavPath = path.join(path.dirname(audioPath), `${baseName}.wav`);
  if (await isFreshDerivative(wavPath, audioPath)) return wavPath;

  const video = isVideoContainer(audioPath);
  if (video) await assertVideoHasAudio(audioPath, sessionKey);

  const partialPath = path.join(path.dirname(audioPath), `${baseName}-partial.wav`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        config.ffmpegPath,
        ['-i', audioPath, ...(video ? ['-vn', '-sn', '-dn'] : []), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', '-y', partialPath],
        // demuxing an hour of 1080p video takes longer than an audio decode
        { timeout: video ? 600_000 : 120_000 },
        (error, _stdout, stderr) => {
          if (sessionKey) {
            const procs = activeProcesses.get(sessionKey);
            if (procs) {
              const idx = procs.indexOf(child);
              if (idx >= 0) procs.splice(idx, 1);
              if (procs.length === 0) activeProcesses.delete(sessionKey);
            }
          }
          if (error && video) {
            if (error.code !== 'ENOENT') console.warn(`[ensureWav] ffmpeg failed on ${path.basename(audioPath)}: ${String(stderr ?? '').trim()}`);
            reject(error.code === 'ENOENT'
              ? ffmpegError(error, stderr, 'ffmpeg conversion failed: ')
              : new WhisperError(VIDEO_UNREADABLE_MESSAGE, error));
          } else if (error) reject(ffmpegError(error, stderr, 'ffmpeg conversion failed: '));
          else resolve();
        },
      );
      if (sessionKey) {
        if (!activeProcesses.has(sessionKey)) activeProcesses.set(sessionKey, []);
        activeProcesses.get(sessionKey)!.push(child);
      }
    });
    await fs.rename(partialPath, wavPath);
  } catch (err) {
    await fs.unlink(partialPath).catch(() => {});
    throw err;
  }
  return wavPath;
}

/// A derived WAV (conversion or boost) is reused when it is non-empty and not older than its source — retranscribing
/// a failed session must not redo ffmpeg work (AUG-125). Writes go through a -partial.wav + rename, so a killed ffmpeg
/// never leaves a truncated file that looks fresh.
async function isFreshDerivative(derivedPath: string, sourcePath: string): Promise<boolean> {
  try {
    const [derived, source] = await Promise.all([fs.stat(derivedPath), fs.stat(sourcePath)]);
    return derived.size > 44 && derived.mtimeMs >= source.mtimeMs;
  } catch {
    return false;
  }
}

export async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function threadCount(): number {
  const cpuCount = os.cpus()?.length ?? 1;
  return Math.max(1, cpuCount - 1);
}

const NON_ASCII = /[^\x00-\x7F]/;

/// whisper-cli.exe (the Windows whisper.cpp build) crashes with
/// STATUS_STACK_BUFFER_OVERRUN when a path argument (e.g. --model) contains
/// non-ASCII characters — verified by hand: it reproduces on this machine
/// because the Windows account name is Cyrillic, so the default
/// whisper/models/... model path crashes the binary
/// outright. Converting to the legacy Windows short (8.3) path, which is
/// pure ASCII, avoids the crash. Only shells out to cmd.exe when the path
/// actually contains non-ASCII characters, so the common case (ASCII
/// Windows profile) pays no extra cost. This 8.3 short-path conversion is a
/// cmd.exe-only concept, so it's a passthrough on macOS/Linux, which handle
/// UTF-8 paths natively.
export async function toSafePath(filePath: string): Promise<string> {
  if (process.platform !== 'win32') return filePath;
  if (!NON_ASCII.test(filePath)) return filePath;
  try {
    const shortPath = await new Promise<string>((resolve, reject) => {
      execFile(
        'cmd.exe',
        ['/c', `for %I in ("${filePath}") do @echo %~sI`],
        { windowsVerbatimArguments: true },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout.trim());
        },
      );
    });
    return shortPath || filePath;
  } catch {
    // If short-path resolution fails for any reason, fall back to the
    // original path rather than blocking transcription entirely.
    return filePath;
  }
}

export async function getAudioDuration(audioPath: string): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      config.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', audioPath],
      { timeout: 15_000 },
      (error, stdout) => {
        if (error) { resolve(0); return; }
        const sec = parseFloat(stdout.trim());
        resolve(Number.isFinite(sec) ? sec : 0);
      },
    );
  });
}

/// Runs `ffmpeg -version` against the resolved executable (config.ffmpegPath by default; the setup
/// script passes the freshly downloaded bundled binary explicitly because config was resolved at import time).
export async function checkFfmpegAvailable(ffmpegPath: string = config.ffmpegPath): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-version'], { timeout: 5000 }, (error) => {
      resolve(!error);
    });
  });
}

export async function boostAudio(audioPath: string): Promise<string> {
  const dir = path.dirname(audioPath);
  const ext = path.extname(audioPath);
  const baseName = path.basename(audioPath, ext);
  const boostedPath = path.join(dir, `${baseName}-boosted.wav`);
  if (await isFreshDerivative(boostedPath, audioPath)) return boostedPath;
  const partialPath = path.join(dir, `${baseName}-boosted-partial.wav`);

  const af = [
    `highpass=f=${AUDIO_BOOST.highpassFreq}`,
    `lowpass=f=${AUDIO_BOOST.lowpassFreq}`,
    `volume=${AUDIO_BOOST.volumeGain}`,
    `loudnorm=I=${AUDIO_BOOST.loudnormI}:TP=${AUDIO_BOOST.loudnormTP}:LRA=${AUDIO_BOOST.loudnormLRA}`,
  ].join(',');

  // Only the existing input goes through toSafePath: cmd.exe cannot give an 8.3 name for a file that does not exist
  // yet and returns a mangled path, so ffmpeg would write elsewhere and the rename below fails (AUG-144). ffmpeg
  // writes non-ASCII output paths natively, as ensureWav already relies on.
  const safeInput = await toSafePath(audioPath);
  const safeOutput = partialPath;

  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        config.ffmpegPath,
        ['-i', safeInput, '-af', af, '-ar', String(AUDIO_BOOST.sampleRate), '-ac', '1', '-c:a', 'pcm_s16le', '-y', safeOutput],
        { timeout: 300_000 },
        (error, _stdout, stderr) => {
          if (error) reject(ffmpegError(error, stderr, 'ffmpeg audio boost failed: '));
          else resolve();
        },
      );
    });
    await fs.rename(partialPath, boostedPath);
  } catch (err) {
    await fs.unlink(partialPath).catch(() => {});
    throw err;
  }

  return boostedPath;
}

/// One-time startup probe (AUG-116/117/130), Vulkan and CUDA builds only: runs `whisper-cli --help`, which (a) catches the
/// process-cannot-load case (missing DLL → STATUS_DLL_NOT_FOUND) and (b) initialises ggml-vulkan, so its device banner
/// on stderr tells us whether the bundled loader found a GPU. No banner = no device = whisper-cli will run on CPU by
/// itself, so the state flips to CPU right away and /api/health reports it. Device-level Vulkan failures only surface
/// once a model is loaded, so the first real transcription is the second half of the probe (runWhisper's retry).
/// Never spawns on Metal, when WHISPER_USE_GPU pins the mode, or when the binary is absent.
/// whisper-cli --help on the CUDA build loads ~200 MB of CUDA DLLs; on a loaded machine that exceeded the old 10 s
/// limit, the probe was killed and the backend stayed 'unknown' until the first job (AUG-140).
const PROBE_TIMEOUT_MS = 30_000;
const PROBE_RETRY_DELAY_MS = 5_000;

export async function probeGpuBackend(attempt = 1): Promise<GpuBackend> {
  const state = gpuState;
  const { nativeBackend } = state.policy;
  if (state.policy.locked || (nativeBackend !== 'vulkan' && nativeBackend !== 'cuda') || !state.useGpu()) return state.backend();
  if (!isNativeGpuBinary(state, config.whisperBinPath)) {
    // cuda policy but the CPU build is what we have (CUDA download failed or missing): say so instead of "no CUDA device".
    state.markGpuUnusable('CUDA whisper-cli is not installed; running the CPU build');
    console.warn('[gpu] CUDA whisper-cli is not installed (download missing or failed) — transcription runs on CPU until it is installed');
    return state.backend();
  }
  if (!(await fileExists(config.whisperBinPath))) {
    state.markGpuUnusable(`whisper binary not found at ${config.whisperBinPath}`);
    return state.backend();
  }
  const safeBinPath = await toSafePath(config.whisperBinPath);
  const probe = await new Promise<{ exit: WhisperExit | null; stderr: string }>((resolve) => {
    execFile(safeBinPath, ['--help'], { timeout: PROBE_TIMEOUT_MS }, (error, _stdout, stderr) => {
      const text = stderr ?? '';
      resolve({
        exit: error ? { code: error.code, signal: error.signal, killed: error.killed, stderr: text } : null,
        stderr: text,
      });
    });
  });
  if (!probe.exit) {
    if (nativeBackend === 'vulkan') {
      const devices = countVulkanDevices(probe.stderr);
      if (devices === null || devices === 0) {
        state.markGpuUnusable(`startup probe: ${NO_VULKAN_DEVICE_REASON}`);
        console.log(`[gpu] ${NO_VULKAN_DEVICE_LOG}`);
      } else {
        state.markGpuConfirmed();
      }
    } else if (nativeBackend === 'cuda') {
      const devices = countCudaDevices(probe.stderr);
      if (devices === null || devices === 0) {
        state.markGpuUnusable(`startup probe: ${NO_CUDA_DEVICE_REASON}`);
        console.log(`[gpu] whisper-cli found no CUDA device on this computer (no NVIDIA GPU or driver too old); transcription runs on CPU for this server run`);
      } else {
        state.markGpuConfirmed();
      }
    }
    return state.backend();
  }
  if (classifyWhisperFailure(probe.exit) === 'gpu') {
    state.markGpuUnusable(`startup probe: ${describeExit(probe.exit)}`);
    if (isProcessLoadFailure(probe.exit)) {
      const detail = nativeBackend === 'cuda'
        ? `The CUDA variant is incomplete — try deleting the win-x64-cuda folder and restarting (the CUDA files will be re-downloaded).`
        : `npm run setup bundles vulkan-1.dll next to whisper-cli, so ${path.dirname(config.whisperBinPath)} is incomplete — re-run npm run setup (desktop app: reinstall).`;
      console.error(`[gpu] whisper-cli cannot start (${describeExit(probe.exit)}): a DLL it imports is missing. ${detail}`);
    }
  } else if (attempt < 2) {
    // Not a GPU failure (e.g. killed by the timeout under load): try once more before leaving the backend 'unknown'.
    console.warn(`[gpu] startup probe inconclusive (${describeExit(probe.exit)}); retrying once in ${PROBE_RETRY_DELAY_MS / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, PROBE_RETRY_DELAY_MS));
    return probeGpuBackend(attempt + 1);
  } else {
    console.warn(`[gpu] startup probe inconclusive (${describeExit(probe.exit)}); keeping the GPU enabled until the first job`);
  }
  return state.backend();
}

export interface RunWhisperOptions {
  audioPath: string;
  language: string;
  outputBase: string;
  trackingKey?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  /// Skip non-speech with whisper.cpp's Silero VAD (batch jobs and live chunks, AUG-127). Ignored when the VAD model is missing.
  vad?: boolean;
}

let vadMissingLogged = false;
/// VAD needs the Silero model that `npm run setup` bundles; without it whisper-cli decodes everything (slower, same output).
export async function vadModelAvailable(): Promise<boolean> {
  if (await fileExists(config.whisperVadModelPath)) return true;
  if (!vadMissingLogged) {
    vadMissingLogged = true;
    console.warn(`Silero VAD model not found at "${config.whisperVadModelPath}" — run \`npm run setup\`; transcribing without VAD.`);
  }
  return false;
}

/// Single entry point for every whisper-cli invocation (batch transcription
/// and live chunk transcription both go through this). Handles bin/model/
/// audio existence checks, Windows short-path conversion, spawning
/// whisper-cli with the shared flag set, process tracking (for cancellation)
/// and reading + parsing + cleaning up the JSON output file. Flags mirror
/// SplitVox's WhisperTranscriber.cs: max-context 0 (anti-loop defense), GPU per
/// gpuBackend.ts (Metal on Apple Silicon, CUDA on Windows x64 with GPU-NVIDIA, one-shot
/// --no-gpu retry + process-wide CPU fallback, WHISPER_USE_GPU override), full JSON output for timestamps.
/// Decoding is greedy (WHISPER_DECODING, AUG-125) and batch jobs and live chunks add whisper.cpp's Silero VAD (`vad`); timestamps
/// stay on the original timeline because whisper.cpp maps VAD segments back. Note:
/// this whisper-cli build's --output-json-full does not actually emit a
/// per-segment no_speech_prob field (verified by inspecting the binary), so
/// noSpeechProb in transcribe()'s output will typically be undefined —
/// WhisperTranscriber's "layer 2" no-speech gate degrades gracefully to a
/// no-op in that case; the hallucination blacklist and dedup logic in
/// transcriptMerger.ts are the primary defenses and are unaffected. Upstream master still writes no segment-level no_speech_prob/avg_logprob (checked for AUG-152), so confidenceScore.ts works from per-token p instead.
export async function runWhisper(opts: RunWhisperOptions): Promise<WhisperJsonOutput> {
  const { audioPath, language, outputBase, trackingKey } = opts;
  // Snapshot the binary and the GPU-state epoch at spawn time: the engine may switch or the CUDA variant may finish
  // downloading while this job runs, and the result must then be judged against what was actually spawned (AUG-140).
  const spawnBinPath = config.whisperBinPath;
  const binName = path.basename(spawnBinPath);
  const epoch = gpuState.epoch();
  const outcomeApplies = () => gpuState.epoch() === epoch && isNativeGpuBinary(gpuState, spawnBinPath);

  if (!(await fileExists(spawnBinPath))) {
    throw new WhisperError(
      `${binName} not found at "${spawnBinPath}". Run \`npm run setup\` to download it (see whisper/README.md).`,
    );
  }
  if (!(await fileExists(config.whisperModelPath))) {
    const status = getModelStatus();
    if (status.state === 'downloading') {
      throw new WhisperError(`Whisper model is still downloading (${status.percent}%). Try again when it finishes.`);
    }
    throw new WhisperError(
      `Whisper model not found at "${config.whisperModelPath}". Restart the server to auto-download it (see whisper/README.md).`,
    );
  }
  if (!(await fileExists(audioPath))) {
    throw new WhisperError(`Audio file not found at "${audioPath}".`);
  }

  const outputJsonPath = `${outputBase}.json`;

  const useVad = !!opts.vad && (await vadModelAvailable());

  const [safeModelPath, safeBinPath, safeAudioPath, safeOutputBase, safeVadPath] = await Promise.all([
    toSafePath(config.whisperModelPath),
    toSafePath(spawnBinPath),
    toSafePath(audioPath),
    toSafePath(outputBase),
    toSafePath(config.whisperVadModelPath),
  ]);

  const attempt = async (useGpu: boolean): Promise<string> => {
    const args = [
      '--model', safeModelPath,
      '--language', language || 'auto',
      '--max-context', '0',
      '--beam-size', String(WHISPER_DECODING.beamSize),
      '--best-of', String(WHISPER_DECODING.bestOf),
      ...(useVad ? ['--vad', '--vad-model', safeVadPath] : []),
      ...(useGpu ? [] : ['--no-gpu']),
      '--output-json-full',
      '--output-file', safeOutputBase,
      '--no-prints',
      '--threads', String(threadCount()),
      safeAudioPath,
    ];
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        safeBinPath,
        args,
        { timeout: opts.timeoutMs, maxBuffer: opts.maxBuffer ?? 1024 * 1024 * 64 },
        (error, _stdout, stderr) => {
          if (trackingKey) {
            const procs = activeProcesses.get(trackingKey);
            if (procs) {
              const idx = procs.indexOf(child);
              if (idx !== -1) procs.splice(idx, 1);
              if (procs.length === 0) activeProcesses.delete(trackingKey);
            }
          }
          if (error) {
            const failure = new WhisperError(`${binName} failed: ${stderr || error.message}`, error);
            failure.exit = { code: error.code, signal: error.signal, killed: error.killed, stderr: stderr ?? '' };
            reject(failure);
            return;
          }
          resolve(stderr ?? '');
        },
      );
      if (trackingKey) {
        const existing = activeProcesses.get(trackingKey) ?? [];
        existing.push(child);
        activeProcesses.set(trackingKey, existing);
      }
    });
  };

  try {
    // GPU-class failures (Vulkan) are retried once with --no-gpu and flip the process to CPU — see gpuBackend.ts.
    const stderr = await runWithGpuFallback(gpuState, attempt, {
      exitOf: (err) => (err instanceof WhisperError ? err.exit ?? null : null),
      log: (message) => console.warn(`[gpu] ${message}`),
      label: path.basename(audioPath),
      outcomeApplies,
    });
    // A Vulkan-build GPU-mode run that printed no ggml-vulkan device banner ran on CPU inside whisper-cli (bundled
    // loader, no driver). Flip the state so /api/health says so and later jobs pass --no-gpu directly (AUG-117).
    // Vulkan builds only: Metal / CPU-only runs never print the banner.
    if (outcomeApplies()) {
      if (ranOnCpuWithoutVulkanDevice(gpuState, stderr)) {
        if (gpuState.markGpuUnusable(NO_VULKAN_DEVICE_REASON)) console.warn(`[gpu] ${NO_VULKAN_DEVICE_LOG}`);
      }
      if (ranOnCpuWithoutCudaDevice(gpuState, stderr)) {
        if (gpuState.markGpuUnusable(NO_CUDA_DEVICE_REASON)) console.warn(`[gpu] whisper-cli found no CUDA device; transcription runs on CPU for this server run`);
      }
    }
  } catch (err) {
    if (err instanceof WhisperError) {
      if (err.exit && isProcessLoadFailure(err.exit)) {
        console.error(
          `[gpu] ${binName} could not be loaded (${describeExit(err.exit)}): a DLL it imports is missing. ` +
          `npm run setup bundles vulkan-1.dll next to ${binName}, so ${path.dirname(spawnBinPath)} is incomplete — re-run npm run setup (desktop app: reinstall).`,
        );
        throw new WhisperError(WHISPER_RUNTIME_MISSING_MESSAGE, err);
      }
      throw err;
    }
    throw new WhisperError(`Failed to run ${binName}`, err);
  }

  try {
    const raw = await fs.readFile(outputJsonPath, 'utf-8');
    try {
      return JSON.parse(raw) as WhisperJsonOutput;
    } catch (err) {
      throw new WhisperError(`Failed to parse ${binName} JSON output`, err);
    }
  } catch (err) {
    if (err instanceof WhisperError) throw err;
    throw new WhisperError(`${binName} did not produce output at "${outputJsonPath}"`, err);
  } finally {
    // Best-effort cleanup of the temp output file; ignore failures.
    fs.unlink(outputJsonPath).catch(() => {});
  }
}

const SPECIAL_TOKEN = /^\[_/;

/// whisper's avg_logprob is the mean token log-probability of a segment; whisper-cli 1.8.4 does not write it to JSON but
/// does write each token's p with --output-json-full, so it is rebuilt here (AUG-152). Special tokens ([_BEG_], [_TT_n])
/// are skipped. undefined when the segment has no scored tokens.
export function avgLogProbFromTokens(tokens: Array<{ text: string; p: number }> | undefined): number | undefined {
  if (!tokens || tokens.length === 0) return undefined;
  let sum = 0;
  let n = 0;
  for (const token of tokens) {
    if (typeof token.p !== 'number' || !Number.isFinite(token.p)) continue;
    if (SPECIAL_TOKEN.test(token.text ?? '')) continue;
    sum += Math.log(Math.min(1, Math.max(1e-9, token.p)));
    n += 1;
  }
  return n > 0 ? sum / n : undefined;
}

/// AUG-163: p of each non-special token in order (same filtering as avgLogProbFromTokens), clamped to [1e-9, 1].
export function tokenProbsFromTokens(tokens: Array<{ text: string; p: number }> | undefined): number[] | undefined {
  if (!tokens || tokens.length === 0) return undefined;
  const probs: number[] = [];
  for (const token of tokens) {
    if (typeof token.p !== 'number' || !Number.isFinite(token.p)) continue;
    if (SPECIAL_TOKEN.test(token.text ?? '')) continue;
    probs.push(Math.min(1, Math.max(1e-9, token.p)));
  }
  return probs.length > 0 ? probs : undefined;
}

/// AUG-163: runs `fn` while holding the shared batch slot, so the post-whisper semantic pass (local LLM) never overlaps
/// the next queued whisper-cli job on the GPU.
export async function withBatchSlot<T>(fn: () => Promise<T>): Promise<T> {
  const release = await acquireBatchSlot();
  try { return await fn(); } finally { release(); }
}

/// Runs whisper-cli against `audioPath` and returns the parsed, per-segment
/// transcript with numeric start/end times in seconds and (when whisper
/// reports it) each segment's no_speech_prob. GPU mode comes from
/// services/gpuBackend.ts (see runWhisper).
export async function transcribe(
  audioPath: string,
  language: TranscriptionLanguage,
  trackingKey?: string,
  isCancelled?: () => boolean,
): Promise<TranscriptSegment[]> {
  // Write whisper's output next to the audio file (always inside our own,
  // ASCII-only, repo-rooted data dir) rather than os.tmpdir() — on a machine
  // with a non-ASCII Windows account name, os.tmpdir() resolves under
  // %TEMP%\<username>\..., which would crash whisper-cli.exe just like the
  // model path issue above.
  const outputBase = path.join(path.dirname(audioPath), `.whisper-output-${randomUUID()}`);

  const release = await acquireBatchSlot();
  try {
    if (isCancelled?.()) throw new WhisperError('Transcription cancelled');
    const parsed = await runWhisper({ audioPath, language, outputBase, trackingKey, vad: true });
    const transcription = parsed.transcription ?? [];

    return transcription.map((entry) => ({
      // Verified against this whisper-cli build's actual --output-json-full
      // output: offsets.from/to are in MILLISECONDS (matching the SRT-style
      // "HH:MM:SS,mmm" timestamps strings alongside them), not centiseconds —
      // a 2.000s clip produced offsets.to === 2000. Divide by 1000 for seconds.
      start: entry.offsets.from / 1000,
      end: entry.offsets.to / 1000,
      text: (entry.text ?? '').trim(),
      // This build's JSON writer does not include a per-segment no_speech_prob
      // field even though the underlying whisper.dll API supports it, so this
      // is normally undefined — see the runWhisper() doc comment above.
      noSpeechProb: entry.no_speech_prob,
      avgLogProb: typeof entry.avg_logprob === 'number' ? entry.avg_logprob : avgLogProbFromTokens(entry.tokens),
      tokenProbs: tokenProbsFromTokens(entry.tokens),
    }));
  } finally {
    release();
  }
}
