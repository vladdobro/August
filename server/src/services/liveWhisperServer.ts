import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { config, LIVE_WHISPER_IDLE_MS, WHISPER_BIN_ROOT, WHISPER_DECODING, whisperServerBinName } from '../config.js';
import { describeExit, gpuState, isNativeGpuBinary, type WhisperExit } from './gpuBackend.js';
import { findFreePort, isProcessNamed } from './llmServer.js';
import { fileExists, threadCount, toSafePath, vadModelAvailable, WhisperError } from './whisper.js';

/// Keeps one whisper-server process with the model loaded while a Live session runs (AUG-219). whisper-cli loads the 834 MB
/// model on every call, which alone took about 3 s of each 4 s chunk. Batch jobs stay on whisper-cli. Every failure here ends in
/// `null`, and the caller transcribes that chunk with whisper-cli, so this process can never stop Live.
/// GPU problems are deliberately not classified here: the whisper-cli fallback does that and flips gpuState to CPU, and the
/// next start then passes --no-gpu.

const START_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 100;
const RETRY_STEP_MS = 30_000;
const RETRY_MAX_MS = 300_000;
const MAX_CONSECUTIVE_TIMEOUTS = 2;
const LOG_TAIL_LINES = 20;
const CUDA_THREADS = 4;
const PID_FILE_PATTERN = /^whisper-server-(\d+)\.pid$/;

interface LiveServer {
  proc: ChildProcess;
  port: number;
  /// Random URL prefix: upstream answers every origin (CORS *) and has a /load endpoint, so without a secret any web page
  /// open on this computer could reach it on 127.0.0.1.
  prefix: string;
  key: string;
  ready: boolean;
  stopping: boolean;
  exit: WhisperExit | null;
  ended: Promise<void>;
  stats: { chunks: number; totalMs: number; maxMs: number };
}

class LiveWhisperStoppedError extends Error {}
class RequestTimeoutError extends Error {}

let current: LiveServer | null = null;
let startPromise: Promise<LiveServer> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let holders = 0;
let inFlight = 0;
let failures = 0;
let retryAt = 0;
let consecutiveTimeouts = 0;
let closed = false;

/// One file per August process: several dev servers may share a data dir, and cleaning up must not kill a live neighbour's model.
function pidFilePath(): string {
  return path.join(config.dataDir, `whisper-server-${process.pid}.pid`);
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0].slice(0, 200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordFailure(reason: string): void {
  failures += 1;
  const waitMs = Math.min(RETRY_STEP_MS * failures, RETRY_MAX_MS);
  retryAt = Date.now() + waitMs;
  console.warn(`[live] loaded whisper model unavailable (${reason}); using whisper-cli, next attempt in ${waitMs / 1000} s`);
}

export function liveWhisperState(): 'off' | 'loading' | 'ready' {
  if (startPromise) return 'loading';
  return current?.ready ? 'ready' : 'off';
}

/// A running process is reused only while all of this is unchanged (engine switch, CUDA download finished, GPU fallback).
function wantedKey(): string {
  return JSON.stringify([config.whisperBinPath, config.whisperModelPath, config.whisperVadModelPath, gpuState.useGpu()]);
}

/// The CUDA folder is a separate download that older installs already have without whisper-server. Listing the exe in
/// WHISPER_CUDA_BUILD.entries would make those installs count as incomplete and download 457 MB again. The exe itself has no
/// GPU code (it links the ggml/whisper DLLs next to it), so the one bundled with the CPU build of the same version is copied in.
async function resolveServerBin(): Promise<string> {
  const name = whisperServerBinName();
  const target = path.join(path.dirname(config.whisperBinPath), name);
  const cudaBin = config.whisperCudaBinPath;
  if (process.platform === 'win32' && cudaBin && path.resolve(config.whisperBinPath) === path.resolve(cudaBin)) {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    const sources = [
      ...(resourcesPath ? [path.join(resourcesPath, 'whisper', 'bin', 'win-x64', name)] : []),
      path.join(WHISPER_BIN_ROOT, 'win-x64', name),
    ];
    for (const source of sources) {
      if (!(await fileExists(source))) continue;
      const wanted = await fs.promises.readFile(source);
      const installed = await fs.promises.readFile(target).catch(() => null);
      if (!installed || !installed.equals(wanted)) await fs.promises.writeFile(target, wanted);
      break;
    }
  }
  if (!(await fileExists(target))) throw new Error(`${name} is not installed next to whisper-cli`);
  return target;
}

/// node:http with a private agent instead of fetch: a dev server may route global requests through HTTP_PROXY, and httplib closes
/// kept-alive sockets after a few requests, which would look like a crash.
function request(server: LiveServer, route: string, timeoutMs: number, body?: Buffer, headers?: http.OutgoingHttpHeaders): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: `${server.prefix}${route}`,
      method: body ? 'POST' : 'GET',
      agent: false,
      headers: { ...headers, ...(body ? { 'Content-Length': body.length } : {}) },
    }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('connection closed before the reply was complete')));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString('utf-8') });
      });
    });
    const fail = (err: Error) => { clearTimeout(timer); reject(err); };
    // Closing the socket also makes whisper-server abort the decode, so a timed-out chunk does not delay the next one.
    const timer = setTimeout(() => req.destroy(new RequestTimeoutError(`no reply in ${timeoutMs} ms`)), timeoutMs);
    req.on('error', fail);
    req.end(body);
  });
}

function inferenceBody(wav: Buffer, language: string): { body: Buffer; headers: http.OutgoingHttpHeaders } {
  const boundary = `august-${randomUUID()}`;
  const field = (name: string, value: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const head = field('language', language || 'auto') + field('response_format', 'json')
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="chunk.wav"\r\nContent-Type: audio/wav\r\n\r\n`;
  return {
    body: Buffer.concat([Buffer.from(head, 'utf-8'), wav, Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8')]),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function launch(key: string): Promise<LiveServer> {
  const startedAt = Date.now();
  const bin = await resolveServerBin();
  if (!(await fileExists(config.whisperModelPath))) throw new Error('the whisper model is not installed yet');
  const useVad = await vadModelAvailable();
  const useGpu = gpuState.useGpu();
  // On CUDA the CPU side is small but its threads wait for each other, so a busy computer (90 % CPU) stretched single chunks from
  // 0.6 s to seconds. Above-normal priority removed that, and with it 4 threads are as fast as all of them and leave the rest of the
  // computer responsive. A CPU build needs every thread, and raising those would freeze the UI. macOS needs root to raise priority.
  const onCuda = process.platform === 'win32' && useGpu && gpuState.policy.nativeBackend === 'cuda' && isNativeGpuBinary(gpuState, config.whisperBinPath);
  const [safeBin, safeModel, safeVad, port] = await Promise.all([
    toSafePath(bin),
    toSafePath(config.whisperModelPath),
    toSafePath(config.whisperVadModelPath),
    findFreePort(),
  ]);
  if (closed) throw new LiveWhisperStoppedError('August is closing');

  const prefix = `/${randomUUID()}`;
  // Same decoding and VAD flags as runWhisper(). --max-len -1 is needed for the same text: whisper-server turns the default 0
  // into 60 and then cuts segments in the middle of words, while whisper-cli does not cut at all.
  const args = [
    '--model', safeModel,
    '--language', 'auto',
    '--max-context', '0',
    '--beam-size', String(WHISPER_DECODING.beamSize),
    '--best-of', String(WHISPER_DECODING.bestOf),
    '--max-len', '-1',
    ...(useVad ? ['--vad', '--vad-model', safeVad] : []),
    ...(useGpu ? [] : ['--no-gpu']),
    '--threads', String(onCuda ? Math.min(CUDA_THREADS, threadCount()) : threadCount()),
    '--host', '127.0.0.1',
    '--port', String(port),
    '--request-path', prefix,
  ];
  const proc = spawn(safeBin, args, { cwd: path.dirname(safeBin), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });

  const tail: string[] = [];
  proc.stderr?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString('utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > LOG_TAIL_LINES) tail.shift();
    }
  });

  let markEnded!: () => void;
  const server: LiveServer = {
    proc, port, prefix, key, ready: false, stopping: false, exit: null,
    ended: new Promise<void>((resolve) => { markEnded = resolve; }),
    stats: { chunks: 0, totalMs: 0, maxMs: 0 },
  };
  const onEnd = (exit: Omit<WhisperExit, 'stderr'>, detail?: string) => {
    if (server.exit) return;
    server.exit = { ...exit, stderr: detail ?? tail.join('\n') };
    if (current === server) current = null;
    fs.rmSync(pidFilePath(), { force: true });
    if (server.ready && !server.stopping) recordFailure(`process ended: ${describeExit(server.exit)}`);
    markEnded();
  };
  proc.once('exit', (code, signal) => onEnd({ code, signal }));
  proc.once('error', (err: NodeJS.ErrnoException) => onEnd({ code: err.code ?? 'spawn error' }, err.message));
  current = server;
  if (onCuda && proc.pid) {
    try {
      os.setPriority(proc.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {
      // normal priority still works, only slower on a busy computer
    }
  }
  try {
    fs.writeFileSync(pidFilePath(), String(proc.pid ?? ''), 'utf-8');
  } catch {
    // best effort: only used to clean up after a hard crash
  }

  const deadline = startedAt + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.stopping) throw new LiveWhisperStoppedError('stopped while loading');
    if (server.exit) {
      for (const line of tail) console.error(`[live]   ${line}`);
      throw new Error(`could not start: ${describeExit(server.exit)}`);
    }
    // The port opens only after the model is loaded; until then the connection is refused.
    const health = await request(server, '/health', 2_000).catch(() => null);
    if (health?.status === 200) {
      server.ready = true;
      console.log(`[live] whisper model loaded in ${Date.now() - startedAt} ms (pid=${proc.pid}, port=${port}, ${useGpu ? gpuState.backend() : 'cpu'})`);
      return server;
    }
    await sleep(READY_POLL_MS);
  }
  await stopLiveWhisper('model load timed out');
  throw new Error(`the model did not load in ${START_TIMEOUT_MS / 1000} s`);
}

async function ensureRunning(): Promise<LiveServer> {
  const key = wantedKey();
  if (startPromise) {
    const started = await startPromise;
    if (started.key === key) return started;
  }
  if (current && current.key !== key) await stopLiveWhisper('whisper settings changed');
  if (current?.ready) return current;
  startPromise ??= launch(key)
    .catch((err: unknown) => {
      if (!(err instanceof LiveWhisperStoppedError)) recordFailure(errorText(err));
      throw err;
    })
    .finally(() => { startPromise = null; });
  return startPromise;
}

function clearIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function scheduleIdleStop(): void {
  clearIdleTimer();
  if (holders > 0 || closed) return;
  idleTimer = setTimeout(() => {
    if (inFlight > 0 || startPromise) scheduleIdleStop();
    else void stopLiveWhisper('Live ended');
  }, LIVE_WHISPER_IDLE_MS);
  idleTimer.unref();
}

/// Called when a Live session starts: loads the model ahead of the first chunk and keeps it until the returned release is
/// called (idempotent). The process stops LIVE_WHISPER_IDLE_MS after the last release.
export function holdLiveWhisper(): () => void {
  holders += 1;
  clearIdleTimer();
  if (!closed && Date.now() >= retryAt) void ensureRunning().catch(() => {});
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    scheduleIdleStop();
  };
}

/// Transcribes one chunk with the loaded model. null = not available (reason already logged), use whisper-cli for this chunk.
/// A timeout is thrown as a WhisperError instead: whisper-cli is slower, so retrying the same chunk there would only grow the queue.
export async function transcribeWithLiveWhisper(wavPath: string, language: string, timeoutMs: number): Promise<string | null> {
  if (closed) throw new WhisperError('August is closing');
  if (Date.now() < retryAt) return null;
  inFlight += 1;
  try {
    let server: LiveServer;
    try {
      server = await ensureRunning();
    } catch {
      if (closed) throw new WhisperError('August is closing');
      return null;
    }
    const { body, headers } = inferenceBody(await fs.promises.readFile(wavPath), language);
    const startedAt = Date.now();
    try {
      const reply = await request(server, '/inference', timeoutMs, body, headers);
      if (reply.status !== 200) throw new Error(`HTTP ${reply.status}`);
      const text = (JSON.parse(reply.text) as { text?: unknown }).text;
      if (typeof text !== 'string') throw new Error('reply without text');
      const elapsed = Date.now() - startedAt;
      server.stats.chunks += 1;
      server.stats.totalMs += elapsed;
      server.stats.maxMs = Math.max(server.stats.maxMs, elapsed);
      failures = 0;
      consecutiveTimeouts = 0;
      // One line per segment; joined exactly like the whisper-cli path joins its segments.
      return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).join(' ');
    } catch (err) {
      if (closed) throw new WhisperError('August is closing');
      if (server.stopping) return null;
      if (err instanceof RequestTimeoutError) {
        consecutiveTimeouts += 1;
        if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS) {
          consecutiveTimeouts = 0;
          await stopLiveWhisper(`${MAX_CONSECUTIVE_TIMEOUTS} chunks in a row timed out`);
        }
        const failure = new WhisperError(`whisper-server timed out after ${timeoutMs} ms`, err);
        failure.exit = { code: null, killed: true, stderr: '' };
        throw failure;
      }
      // A crash resets the socket slightly before the exit event; wait for it so the log names the exit code.
      await Promise.race([server.ended, sleep(500)]);
      if (!server.exit) {
        recordFailure(`request failed: ${errorText(err)}`);
        await stopLiveWhisper('request failed');
      }
      return null;
    }
  } finally {
    inFlight -= 1;
    if (holders === 0) scheduleIdleStop();
  }
}

/// SIGKILL on both platforms: the process holds no state worth flushing, and its own SIGTERM handler waits for the running decode.
export async function stopLiveWhisper(reason: string): Promise<void> {
  const server = current;
  if (!server) return;
  current = null;
  server.stopping = true;
  clearIdleTimer();
  const { chunks, totalMs, maxMs } = server.stats;
  console.log(`[live] releasing the whisper model (${reason}); ${chunks} chunk(s)${chunks > 0 ? `, average ${Math.round(totalMs / chunks)} ms, slowest ${maxMs} ms` : ''}`);
  server.proc.kill('SIGKILL');
  await server.ended;
}

/// App shutdown: also blocks restarts, because Live sockets may still deliver chunks while the server closes.
export async function shutdownLiveWhisper(): Promise<void> {
  closed = true;
  await stopLiveWhisper('August is closing');
}

/// 'exit' hook: synchronous last resort.
export function killLiveWhisperSync(): void {
  closed = true;
  try {
    current?.proc.kill('SIGKILL');
    fs.rmSync(pidFilePath(), { force: true });
  } catch {
    // best effort on exit
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/// Kills a whisper-server left by an August process that died without running its exit hook. Never throws.
export async function cleanupOrphanedLiveWhisper(): Promise<void> {
  let names: string[];
  try {
    names = fs.readdirSync(config.dataDir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = PID_FILE_PATTERN.exec(name);
    if (!match) continue;
    const owner = Number(match[1]);
    if (owner !== process.pid && isAlive(owner)) continue;
    const file = path.join(config.dataDir, name);
    try {
      const pid = Number(fs.readFileSync(file, 'utf-8').trim());
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid) && isProcessNamed(pid, 'whisper-server')) {
        process.kill(pid, 'SIGKILL');
        console.log(`[live] killed orphaned whisper-server pid=${pid}`);
      }
      fs.rmSync(file, { force: true });
    } catch {
      // vanished or not readable
    }
  }
}
