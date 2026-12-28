/// Live action items (AUG-165): the local model (AUG-162), when enabled and downloaded, extracts NEW items behind a cheap gate and returns merge operations by id every 20 s; without it only manual and assistant items exist. User-edited fields are locked. Items persist continuously (pending file per liveKey, moved into the session folder on upload). Transcript text and items are never logged. AUG-213: every item keeps a source anchor (time, speaker, verbatim quote from the server's buffer). AUG-220: extraction is local only. The model shares the GPU with Live whisper, so it waits while Live is behind and is cancelled when Live falls behind.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { config } from '../config.js';
import type { ActionItem, ActionItemAnchor, ActionItemSource, ActionItemsFile, Participants } from '../types.js';
import { LlmClientError, type LlmClient } from './llmClient.js';
import { llmInstallState, readLlmSettings } from './llmInstaller.js';
import { LlmUnavailableError, withLocalLlm } from './llmServer.js';
import * as sessionManager from './sessionManager.js';
import { syncTranscriptActionItems } from './transcriptActionItems.js';
import { TIMESTAMP_LINE } from './transcriptCorrections.js';

export const ACTION_ITEMS_FILE = 'action-items.json';
export const ACTION_PENDING_DIR = path.resolve(config.sessionsDir, '..', 'live-action-items');
export const ACTION_GATE_TICK_MS = 5_000;
export const ACTION_MIN_NEW_WORDS = 25; // N: words since the last call needed for a trigger-driven call
export const ACTION_TIMEOUT_MS = 60_000; // call anyway after 60 s ...
export const ACTION_TIMEOUT_MIN_WORDS = 8; // ... if at least this much new speech arrived
/// The 120 s spacing of AUG-168 is gone: it existed because whisper reloaded its model for every chunk (fixed in AUG-219), and at
/// 2000 characters per call it would lose speech from the buffer. liveBehind protects Live instead.
export const ACTION_MIN_INTERVAL_MS = 45_000; // hard floor between extractions -> <= 80 calls/hour
export const ACTION_LOCAL_DEDUP_INTERVAL_MS = 20_000; // 15-30 s per spec
export const ACTION_MAX_BUFFER_CHARS = 4_000; // oldest new speech is dropped beyond this
export const ACTION_MAX_ITEMS_IN_PROMPT = 15; // newest items only; the local model has a 4096-token context shared by prompt, items, speech and reply
export const ACTION_CONTEXT_CHARS = 600; // tail of already-sent speech repeated as context (a call can fire mid-phrase)
export const ACTION_LOCAL_MAX_INTERVAL_MS = 240_000; // timeout backoff cap
export const ACTION_LOCAL_MAX_CHARS = 2_000; // transcript chars per local request
export const ACTION_LOCAL_MAX_TOKENS = 400;
export const ACTION_LOCAL_TIMEOUT_MS = 45_000;
const MAX_TEXT = 300;
const MAX_OWNER = 60;
const MAX_NAME = 60;
const MAX_CONTEXT = 240;
const MAX_QUOTE = 400;
const MAX_LINE_IDS = 3;
export const ANCHOR_WINDOW_MS = 45_000;
export const ANCHOR_MIN_OVERLAP = 0.5;
const PENDING_MAX_AGE_MS = 7 * 24 * 3600_000;

/// Phrases that suggest an agreement or a task. Lower-case substrings; checked on lower-cased text.
export const ACTION_TRIGGERS: readonly string[] = [
  'договорил', 'сделаю', 'сделаешь', 'сделает', 'сделаем', 'сделайте', 'к пятнице', 'к понедельнику', 'к вторнику', 'к среде', 'к четвергу',
  'к завтра', 'до завтра', 'до конца', 'дедлайн', 'срок', 'подготов', 'отправлю', 'отправь', 'пришлю', 'пришли', 'беру на себя', 'возьму',
  'поручаю', 'задача', 'созвонимся', 'напомни', 'проверю', 'давай ты', 'давайте',
  "i'll", 'i will', 'you will', "we'll", 'will do', 'agreed', 'deal', 'by friday', 'by monday', 'by tomorrow', 'deadline', 'action item',
  'next step', 'follow up', 'follow-up', 'send you', 'take care of', 'todo', 'to-do',
];

export function hasTrigger(text: string): boolean {
  const lower = text.toLowerCase();
  return ACTION_TRIGGERS.some((t) => lower.includes(t));
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function isValidLiveKey(key: unknown): key is string {
  return typeof key === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(key);
}

/// Pure gate; exported so it stays readable.
export function actionGateOpen(s: { newWords: number; triggerSeen: boolean; sinceLastMs: number }): boolean {
  if (s.sinceLastMs < ACTION_MIN_INTERVAL_MS || s.newWords === 0) return false;
  if (s.triggerSeen && s.newWords >= ACTION_MIN_NEW_WORDS) return true;
  return s.sinceLastMs >= ACTION_TIMEOUT_MS && s.newWords >= ACTION_TIMEOUT_MIN_WORDS;
}

export type DedupOp = { op: 'merge'; into: string; from: string } | { op: 'delete'; id: string };

export function isLocked(item: ActionItem): boolean {
  return !!(item.locked?.text || item.locked?.owner || item.locked?.context);
}

/// AUG-213: one-sentence context, whitespace collapsed, cut to 240 chars.
export function cleanContext(v: unknown): string {
  if (typeof v !== 'string') return '';
  return v.replace(/\s+/g, ' ').trim().slice(0, MAX_CONTEXT);
}

/// AUG-213: anchor of an item added by hand or by the assistant: the moment it was added.
export function addedAnchor(recordingStartedAt: number | undefined, nowMs: number): ActionItemAnchor {
  return { kind: 'added', ...(recordingStartedAt ? { atMs: Math.max(0, Math.round(nowMs - recordingStartedAt)) } : {}) };
}

/// AUG-183: minimum Jaccard word overlap for a model merge to be applied. Conservative on purpose: a missed merge leaves a visible duplicate, a wrong merge silently loses an agreed task.
export const ACTION_MERGE_MIN_SIMILARITY = 0.6;

/// Word stems for the merge guard: lowercase, ё -> е, letters/digits only, words shorter than 3 chars dropped, each word cut to 5 chars (a crude stem that absorbs Russian/English inflection).
function textStems(text: string): Set<string> {
  const words = text.toLowerCase().replace(/ё/g, 'е').split(/[^\p{L}\p{N}]+/u);
  const stems = new Set<string>();
  for (const w of words) if (w.length >= 3) stems.add(w.slice(0, 5));
  return stems;
}

/// AUG-183: normalized word overlap (Jaccard over stems) of two item texts, 0..1. Texts equal after normalization score 1.
export function actionTextSimilarity(a: string, b: string): number {
  if (normalizeForCompare(a) === normalizeForCompare(b)) return 1;
  const sa = textStems(a);
  const sb = textStems(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const s of sa) if (sb.has(s)) common++;
  return common / (sa.size + sb.size - common);
}

/// Applies model operations. AUG-183 guard: delete ops are dropped for every model — a model may only merge, so a distinct item always survives; a merge is applied only when the two texts pass actionTextSimilarity >= ACTION_MERGE_MIN_SIMILARITY. Lock rules (AUG-165): locked items are never removed; in a merge the item with a manual edit survives; both edited -> skipped. `rejected` counts ops refused by the guard (deletes + dissimilar merges), not lock skips.
export function applyDedupOps(items: ActionItem[], ops: DedupOp[]): { items: ActionItem[]; applied: number; rejected: number } {
  let list = items.map((i) => ({ ...i }));
  let applied = 0;
  let rejected = 0;
  for (const op of ops) {
    if (op.op === 'delete') { rejected++; continue; }
    if (op.into === op.from) continue;
    const into = list.find((i) => i.id === op.into);
    const from = list.find((i) => i.id === op.from);
    if (!into || !from) continue;
    if (isLocked(from) && isLocked(into)) continue;
    if (actionTextSimilarity(into.text, from.text) < ACTION_MERGE_MIN_SIMILARITY) { rejected++; continue; }
    const [survivor, removed] = isLocked(from) && !isLocked(into) ? [from, into] : [into, from];
    if (survivor.owner === '' && !survivor.locked?.owner) survivor.owner = removed.owner;
    if (!survivor.anchor && removed.anchor) survivor.anchor = removed.anchor;
    if (!survivor.context && !survivor.locked?.context && removed.context) survivor.context = removed.context;
    list = list.filter((i) => i !== removed);
    applied++;
  }
  return { items: list, applied, rejected };
}

function sanitizeOps(raw: unknown, knownIds: Set<string>): DedupOp[] {
  if (!Array.isArray(raw)) return [];
  const ops: DedupOp[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (o.op === 'merge') {
      if (typeof o.into === 'string' && typeof o.from === 'string' && knownIds.has(o.into) && knownIds.has(o.from)) {
        ops.push({ op: 'merge', into: o.into, from: o.from });
      }
    } else if (o.op === 'delete') {
      if (typeof o.id === 'string' && knownIds.has(o.id)) ops.push({ op: 'delete', id: o.id });
    }
  }
  return ops;
}

export function parseExtractionResponse(content: string): Array<{ text: string; owner: string; source: ActionItemSource; lines?: number[] }> | null {
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const newItems: Array<{ text: string; owner: string; source: ActionItemSource; lines?: number[] }> = [];
  if (Array.isArray(o.new)) {
    for (const r of o.new) {
      if (!r || typeof r !== 'object') continue;
      const n = r as Record<string, unknown>;
      if (typeof n.text !== 'string') continue;
      const text = n.text.trim().slice(0, MAX_TEXT);
      if (!text) continue;
      const owner = typeof n.owner === 'string' ? n.owner.trim().slice(0, MAX_OWNER) : '';
      const source: ActionItemSource = n.source === 'Me' || n.source === 'Them' ? n.source : 'Them';
      const item: { text: string; owner: string; source: ActionItemSource; lines?: number[] } = { text, owner, source };
      if (Array.isArray(n.lines)) {
        const lines = n.lines.filter((x): x is number => Number.isInteger(x));
        if (lines.length > 0) item.lines = lines;
      }
      newItems.push(item);
    }
  }
  return newItems;
}

export function parseDedupResponse(content: string, knownIds: Set<string>): DedupOp[] | null {
  const start = content.indexOf('[');
  const end = content.lastIndexOf(']');
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return sanitizeOps(parsed, knownIds);
}

/// Applies a user edit; edited fields become locked. Returns false when the id is unknown or nothing valid changed.
export function applyUserEdit(items: ActionItem[], id: string, patch: { text?: unknown; owner?: unknown; context?: unknown }): boolean {
  const item = items.find((i) => i.id === id);
  if (!item) return false;
  let changed = false;
  if (typeof patch.text === 'string') {
    const text = patch.text.trim();
    if (text) {
      item.text = text.slice(0, MAX_TEXT);
      item.locked = { ...item.locked, text: true };
      changed = true;
    }
  }
  if (typeof patch.owner === 'string') {
    item.owner = patch.owner.trim().slice(0, MAX_OWNER);
    item.locked = { ...item.locked, owner: true };
    changed = true;
  }
  if (typeof patch.context === 'string') {
    const c = cleanContext(patch.context);
    if (c) item.context = c;
    else delete item.context;
    item.locked = { ...item.locked, context: true };
    changed = true;
  }
  return changed;
}

export function normalizeParticipants(raw: unknown): Participants {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const name = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, MAX_NAME) : '');
  return { me: name(o.me), them: name(o.them) };
}

function newItemId(): string {
  return `ai_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

/// A hand-written item: source Me, both fields locked so model operations never merge it away or delete it. Null when the text is empty.
export function createManualItem(raw: { text?: unknown; owner?: unknown }): ActionItem | null {
  if (typeof raw.text !== 'string') return null;
  const text = raw.text.trim().slice(0, MAX_TEXT);
  if (!text) return null;
  const owner = typeof raw.owner === 'string' ? raw.owner.trim().slice(0, MAX_OWNER) : '';
  return { id: newItemId(), text, owner, source: 'Me', createdAt: new Date().toISOString(), manual: true, locked: { text: true, owner: true } };
}

export type AssistantItemResult = { status: 'created' | 'duplicate'; id: string };

/// AUG-199: item added by the meeting assistant (MCP tool, REST mirror, "→ Action item"). Duplicate = exact normalized text or similar wording; a duplicate with praxisTaskId gets that task attached. Pure: mutates `items` in place and reports whether it changed.
export function addAssistantItemToList(
  items: ActionItem[],
  raw: { text?: unknown; owner?: unknown; praxisTaskId?: unknown; projectPath?: unknown; context?: unknown },
  now: Date = new Date(),
  extra: { anchor?: ActionItemAnchor } = {},
): { result: AssistantItemResult | null; changed: boolean } {
  if (typeof raw.text !== 'string') return { result: null, changed: false };
  const text = raw.text.trim();
  if (text.length < 1 || text.length > MAX_TEXT) return { result: null, changed: false };
  const owner = raw.owner === 'Me' || raw.owner === 'Them' ? raw.owner : 'Me';
  const projectPath = typeof raw.projectPath === 'string' ? raw.projectPath : '';
  const taskId = typeof raw.praxisTaskId === 'string' && raw.praxisTaskId.length > 0 && raw.praxisTaskId.length <= 64 ? raw.praxisTaskId : null;
  const at = now.toISOString();

  const key = normalizeForCompare(text);
  const dup = items.find((i) => normalizeForCompare(i.text) === key || actionTextSimilarity(i.text, text) >= ACTION_MERGE_MIN_SIMILARITY);
  if (dup) {
    if (taskId) {
      dup.praxis = { taskId, projectPath, sentAt: at };
      return { result: { status: 'duplicate', id: dup.id }, changed: true };
    }
    return { result: { status: 'duplicate', id: dup.id }, changed: false };
  }
  const item: ActionItem = {
    id: newItemId(),
    text,
    owner,
    source: 'Me',
    createdAt: at,
    manual: true,
    locked: { text: true, owner: true },
    assistant: { projectPath, at },
  };
  if (taskId) item.praxis = { taskId, projectPath, sentAt: at };
  const context = cleanContext(raw.context);
  if (context) item.context = context;
  if (extra.anchor) item.anchor = extra.anchor;
  items.push(item);
  return { result: { status: 'created', id: item.id }, changed: true };
}

function emptyFile(): ActionItemsFile {
  return { version: 1, participants: { me: '', them: '' }, items: [], updatedAt: new Date().toISOString() };
}

function sanitizeAnchor(raw: unknown): ActionItemAnchor | null {
  if (!raw || typeof raw !== 'object') return null;
  const a = raw as Record<string, unknown>;
  if (a.kind !== 'said' && a.kind !== 'added') return null;
  const anchor: ActionItemAnchor = { kind: a.kind };
  if (typeof a.atMs === 'number' && Number.isFinite(a.atMs) && a.atMs >= 0) anchor.atMs = Math.round(a.atMs);
  if (a.kind === 'said') {
    if (a.speaker === 'Me' || a.speaker === 'Them') anchor.speaker = a.speaker;
    if (typeof a.quote === 'string' && a.quote.trim()) anchor.quote = a.quote.trim().slice(0, MAX_QUOTE);
  }
  if (Array.isArray(a.lineIds)) {
    const ids = a.lineIds.filter((x): x is string => typeof x === 'string' && x.length >= 1 && x.length <= 64).slice(0, MAX_LINE_IDS);
    if (ids.length > 0) anchor.lineIds = ids;
  }
  if (typeof a.line === 'number' && Number.isInteger(a.line) && a.line >= 0) anchor.line = a.line;
  return anchor;
}

/// Tolerant reader: keeps valid items only.
export function sanitizeActionItemsFile(raw: unknown): ActionItemsFile {
  const file = emptyFile();
  if (!raw || typeof raw !== 'object') return file;
  const o = raw as Record<string, unknown>;
  file.participants = normalizeParticipants(o.participants);
  if (typeof o.updatedAt === 'string') file.updatedAt = o.updatedAt;
  if (typeof o.recordingStartedAt === 'number' && Number.isFinite(o.recordingStartedAt) && o.recordingStartedAt > 0) file.recordingStartedAt = o.recordingStartedAt;
  if (Array.isArray(o.items)) {
    for (const r of o.items) {
      if (!r || typeof r !== 'object') continue;
      const i = r as Record<string, unknown>;
      if (typeof i.id !== 'string' || !i.id || typeof i.text !== 'string' || !i.text.trim()) continue;
      const item: ActionItem = {
        id: i.id,
        text: i.text.slice(0, MAX_TEXT),
        owner: typeof i.owner === 'string' ? i.owner.slice(0, MAX_OWNER) : '',
        source: i.source === 'Me' ? 'Me' : 'Them',
        createdAt: typeof i.createdAt === 'string' ? i.createdAt : file.updatedAt,
      };
      const lk = i.locked && typeof i.locked === 'object' ? (i.locked as Record<string, unknown>) : null;
      if (lk && (lk.text === true || lk.owner === true || lk.context === true)) {
        item.locked = {
          ...(lk.text === true ? { text: true as const } : {}),
          ...(lk.owner === true ? { owner: true as const } : {}),
          ...(lk.context === true ? { context: true as const } : {}),
        };
      }
      const ctx = cleanContext(i.context);
      if (ctx) item.context = ctx;
      const anchor = sanitizeAnchor(i.anchor);
      if (anchor) item.anchor = anchor;
      if (i.manual === true) item.manual = true;
      const px = i.praxis && typeof i.praxis === 'object' ? (i.praxis as Record<string, unknown>) : null;
      if (px && typeof px.taskId === 'string' && typeof px.projectPath === 'string' && typeof px.sentAt === 'string') {
        item.praxis = { taskId: px.taskId, projectPath: px.projectPath, sentAt: px.sentAt };
      }
      const as = i.assistant && typeof i.assistant === 'object' ? (i.assistant as Record<string, unknown>) : null;
      if (as && typeof as.projectPath === 'string' && typeof as.at === 'string') {
        item.assistant = { projectPath: as.projectPath, at: as.at };
      }
      file.items.push(item);
    }
  }
  return file;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}

async function readFileIfExists(filePath: string): Promise<ActionItemsFile | null> {
  try {
    return sanitizeActionItemsFile(JSON.parse(await fs.readFile(filePath, 'utf-8')));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

function normalizeForCompare(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s.,!?;:…]+$/u, '');
}

// ---------------------------------------------------------------------------
// Store

type Listener = (file: ActionItemsFile) => void;

/// AUG-213: live line ids mean nothing once the store lives in the session folder.
function dropLineIds(items: ActionItem[]): void {
  for (const i of items) if (i.anchor) delete i.anchor.lineIds;
}

export class LiveActionItemsStore {
  file: ActionItemsFile;
  version = 0;
  sessionId: string | null = null;
  private targetPath: string;
  private writes: Promise<void> = Promise.resolve();
  private listeners = new Set<Listener>();

  constructor(readonly liveKey: string, file: ActionItemsFile, targetPath: string) {
    this.file = file;
    this.targetPath = targetPath;
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    l(this.file);
    return () => { this.listeners.delete(l); };
  }

  setParticipants(p: Participants): void {
    const next = normalizeParticipants(p);
    if (next.me === this.file.participants.me && next.them === this.file.participants.them) return;
    this.file.participants = next;
    this.changed();
  }

  /// AUG-213: recording start (epoch ms), same base as muteIntervals; anchors store ms relative to it.
  setRecordingStartedAt(ms: unknown): void {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return;
    if (ms === this.file.recordingStartedAt) return;
    this.file.recordingStartedAt = ms;
    this.changed();
  }

  addItems(raw: Array<{ text: string; owner: string; source: ActionItemSource; anchor?: ActionItemAnchor }>): number {
    let added = 0;
    for (const r of raw) {
      const key = normalizeForCompare(r.text);
      if (!key || this.file.items.some((i) => normalizeForCompare(i.text) === key)) continue;
      this.file.items.push({
        id: newItemId(),
        text: r.text,
        owner: r.owner,
        source: r.source,
        createdAt: new Date().toISOString(),
        ...(r.anchor ? { anchor: r.anchor } : {}),
      });
      added++;
    }
    if (added > 0) this.changed();
    return added;
  }

  addManualItem(raw: { text?: unknown; owner?: unknown }): ActionItem | null {
    const item = createManualItem(raw);
    if (!item) return null;
    if (!this.sessionId) item.anchor = addedAnchor(this.file.recordingStartedAt, Date.now());
    this.file.items.push(item);
    this.changed();
    return item;
  }

  addAssistantItem(raw: { text?: unknown; owner?: unknown; praxisTaskId?: unknown; projectPath?: unknown; context?: unknown }): AssistantItemResult | null {
    const { result, changed } = addAssistantItemToList(this.file.items, raw, new Date(), this.sessionId ? {} : { anchor: addedAnchor(this.file.recordingStartedAt, Date.now()) });
    if (changed) this.changed();
    return result;
  }

  applyOps(ops: DedupOp[]): { applied: number; rejected: number } {
    const { items, applied, rejected } = applyDedupOps(this.file.items, ops);
    if (applied > 0) {
      this.file.items = items;
      this.changed();
    }
    return { applied, rejected };
  }

  editItem(id: string, patch: { text?: unknown; owner?: unknown; context?: unknown }): boolean {
    const ok = applyUserEdit(this.file.items, id, patch);
    if (ok) this.changed();
    return ok;
  }

  removeItem(id: string): boolean {
    const idx = this.file.items.findIndex((i) => i.id === id);
    if (idx < 0) return false;
    this.file.items.splice(idx, 1);
    this.changed();
    return true;
  }

  /// Runs `fn` on the live items; persists and notifies when it returns true.
  mutate(fn: (items: ActionItem[], file: ActionItemsFile) => boolean): boolean {
    const did = fn(this.file.items, this.file);
    if (did) this.changed();
    return did;
  }

  /// Switches persistence to the session folder, writes now and removes the old pending file.
  async retarget(targetPath: string, sessionId: string): Promise<void> {
    const old = this.targetPath;
    this.targetPath = targetPath;
    this.sessionId = sessionId;
    dropLineIds(this.file.items);
    this.changed();
    await this.flush();
    if (old !== targetPath) await fs.unlink(old).catch(() => {}); // ENOENT or locked: best effort
  }

  flush(): Promise<void> {
    return this.writes;
  }

  private changed(): void {
    this.version++;
    this.file.updatedAt = new Date().toISOString();
    const target = this.targetPath;
    const snapshot = JSON.parse(JSON.stringify(this.file)) as ActionItemsFile;
    const sessionId = this.sessionId;
    this.writes = this.writes
      .then(() => writeJsonAtomic(target, snapshot))
      .then(() => { if (sessionId) return syncTranscriptActionItems(sessionId, snapshot); })
      .catch((err) => console.warn(`[actionItems] save failed: ${(err as Error).message}`));
    for (const l of this.listeners) l(this.file);
  }
}

// ---------------------------------------------------------------------------
// Registry

const registry = new Map<string, { store: LiveActionItemsStore; refs: number }>();

function pendingPath(liveKey: string): string {
  return path.join(ACTION_PENDING_DIR, `${liveKey}.json`);
}

async function cleanupStalePending(): Promise<void> {
  try {
    const names = await fs.readdir(ACTION_PENDING_DIR);
    const cutoff = Date.now() - PENDING_MAX_AGE_MS;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const p = path.join(ACTION_PENDING_DIR, name);
      try {
        const st = await fs.stat(p);
        if (st.mtimeMs < cutoff) await fs.unlink(p);
      } catch {
        // best effort
      }
    }
  } catch {
    // best effort
  }
}

export async function openLiveActionItems(liveKey: string): Promise<LiveActionItemsStore> {
  const existing = registry.get(liveKey);
  if (existing) {
    existing.refs++;
    return existing.store;
  }
  void cleanupStalePending();
  const file = (await readFileIfExists(pendingPath(liveKey))) ?? emptyFile();
  // Another connection may have registered the same key while we were reading.
  const raced = registry.get(liveKey);
  if (raced) {
    raced.refs++;
    return raced.store;
  }
  const store = new LiveActionItemsStore(liveKey, file, pendingPath(liveKey));
  registry.set(liveKey, { store, refs: 1 });
  return store;
}

/// AUG-199: the open store of a live recording (no refcount change), or null.
export function getOpenLiveActionItems(liveKey: string): LiveActionItemsStore | null {
  return registry.get(liveKey)?.store ?? null;
}

export function releaseLiveActionItems(liveKey: string): void {
  const entry = registry.get(liveKey);
  if (!entry) return;
  entry.refs--;
  if (entry.refs > 0) return;
  void entry.store.flush().then(() => {
    if (registry.get(liveKey)?.refs === 0) registry.delete(liveKey);
  });
}

function sessionItemsPath(sessionId: string): string {
  return path.join(sessionManager.sessionAudioDir(sessionId), ACTION_ITEMS_FILE);
}

/// Upload of a live recording (AUG-165): move the items of `liveKey` into the new session folder. Returns the file or null when there were none.
export async function attachLiveActionItemsToSession(liveKey: string, sessionId: string): Promise<ActionItemsFile | null> {
  const target = sessionItemsPath(sessionId);
  const entry = registry.get(liveKey);
  if (entry) {
    await entry.store.retarget(target, sessionId);
    return entry.store.file;
  }
  const pending = pendingPath(liveKey);
  const file = await readFileIfExists(pending);
  if (!file) return null;
  dropLineIds(file.items);
  await writeJsonAtomic(target, file);
  await fs.unlink(pending).catch(() => {});
  return file;
}

// ---------------------------------------------------------------------------
// Session-level REST helpers (after stop)

const sessionLocks = new Map<string, Promise<unknown>>();

function findStoreForSession(sessionId: string): LiveActionItemsStore | null {
  for (const { store } of registry.values()) {
    if (store.sessionId === sessionId) return store;
  }
  return null;
}

export async function readSessionActionItems(sessionId: string): Promise<ActionItemsFile | null> {
  const store = findStoreForSession(sessionId);
  if (store) return store.file;
  return readFileIfExists(sessionItemsPath(sessionId));
}

export async function mutateSessionActionItems(
  sessionId: string,
  mutate: (items: ActionItem[], file: ActionItemsFile) => boolean,
  opts: { createIfMissing?: boolean } = {},
): Promise<ActionItemsFile | null> {
  const store = findStoreForSession(sessionId);
  if (store) {
    store.mutate(mutate);
    return store.file;
  }
  const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const p = sessionItemsPath(sessionId);
    let file = await readFileIfExists(p);
    if (!file && opts.createIfMissing) {
      file = emptyFile();
      // A session recorded without live items may still carry participants in session.json.
      const session = await sessionManager.getSession(sessionId).catch(() => null);
      if (session?.participants) file.participants = normalizeParticipants(session.participants);
    }
    if (!file) return null;
    if (mutate(file.items, file)) {
      file.updatedAt = new Date().toISOString();
      await writeJsonAtomic(p, file);
      await syncTranscriptActionItems(sessionId, file).catch((err) => console.warn(`[actionItems] transcript section not updated: ${(err as Error).message}`));
    }
    return file;
  });
  sessionLocks.set(sessionId, run);
  try {
    return await run;
  } finally {
    if (sessionLocks.get(sessionId) === run) sessionLocks.delete(sessionId);
  }
}

/// AUG-166: items of a live recording by liveKey: the open store, else the pending file.
export async function readLiveActionItems(liveKey: string): Promise<ActionItemsFile | null> {
  const entry = registry.get(liveKey);
  if (entry) return entry.store.file;
  return readFileIfExists(pendingPath(liveKey));
}

export async function mutateLiveActionItems(liveKey: string, mutate: (items: ActionItem[], file: ActionItemsFile) => boolean): Promise<ActionItemsFile | null> {
  const entry = registry.get(liveKey);
  if (entry) {
    entry.store.mutate(mutate);
    return entry.store.file;
  }
  const p = pendingPath(liveKey);
  const file = await readFileIfExists(p);
  if (!file) return null;
  if (mutate(file.items, file)) {
    file.updatedAt = new Date().toISOString();
    await writeJsonAtomic(p, file);
  }
  return file;
}

// ---------------------------------------------------------------------------
// Anchor resolution against the final transcript (AUG-213)

/// AUG-213: sets anchor.line (0-based utterance index, same key as corrections) for every item with anchor.atMs. Returns true when anything changed.
export function resolveAnchorLines(items: ActionItem[], transcriptMd: string, shiftMs = 0): boolean {
  const lines: Array<{ k: number; ms: number; role: string | null; text: string }> = [];
  let k = 0;
  for (const raw of transcriptMd.split('\n')) {
    const m = TIMESTAMP_LINE.exec(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    if (!m) continue;
    const [hh, mm, ss] = m[1].split(':').map(Number);
    lines.push({ k, ms: (hh * 3600 + mm * 60 + ss) * 1000, role: m[2] ?? null, text: m[3] });
    k++;
  }
  const hasRoles = lines.some((l) => l.role !== null);
  let changed = false;
  for (const item of items) {
    const a = item.anchor;
    if (!a) continue;
    let next: number | undefined;
    if (typeof a.atMs === 'number' && lines.length > 0) {
      const t = a.atMs + shiftMs;
      if (a.quote) {
        const qs = textStems(a.quote);
        let best: { k: number; score: number; dist: number } | null = null;
        for (const l of lines) {
          const dist = Math.abs(l.ms - t);
          if (dist > ANCHOR_WINDOW_MS) continue;
          if (hasRoles && a.speaker && l.role !== a.speaker) continue;
          const ls = textStems(l.text);
          const min = Math.min(qs.size, ls.size);
          if (min === 0) continue;
          let common = 0;
          for (const s of qs) if (ls.has(s)) common++;
          const score = common / min;
          if (common < 2 || score < ANCHOR_MIN_OVERLAP) continue;
          if (!best || score > best.score || (score === best.score && dist < best.dist)) best = { k: l.k, score, dist };
        }
        if (best) next = best.k;
      }
      if (next === undefined) {
        for (const l of lines) if (l.ms <= t) next = l.k;
      }
    }
    if (next === undefined) {
      if (a.line !== undefined) { delete a.line; changed = true; }
    } else if (a.line !== next) {
      a.line = next;
      changed = true;
    }
  }
  return changed;
}

/// Session-level wrapper used by the transcription path; a session without action items is a no-op.
export async function resolveSessionAnchors(sessionId: string, transcriptMd: string, shiftMs = 0): Promise<void> {
  await mutateSessionActionItems(sessionId, (items) => resolveAnchorLines(items, transcriptMd, shiftMs));
}

// ---------------------------------------------------------------------------
// Extractor

/// AUG-183: language of the speech by script, so items are written in the meeting's language — models (small local ones above all) answer in English to an English prompt. Cyrillic -> Russian (Ukrainian when its own letters show up); Latin or too little text -> null, no hint, behaviour as before.
export function speechLanguage(texts: string[]): string | null {
  let cyr = 0;
  let lat = 0;
  let uk = 0;
  for (const t of texts) {
    cyr += (t.match(/[Ѐ-ӿ]/g) ?? []).length;
    lat += (t.match(/[A-Za-z]/g) ?? []).length;
    uk += (t.match(/[іїєґІЇЄҐ]/g) ?? []).length;
  }
  if (cyr < 20 || cyr < lat) return null;
  return uk >= 3 ? 'Ukrainian' : 'Russian';
}

export const DEDUP_SYSTEM_PROMPT = `You clean up a list of meeting action items. Input: a JSON array of {"id","text","owner"}.
Find pairs of items that describe the same task (same action and object, possibly in different words) and return merge operations: {"op":"merge","into":"<id>","from":"<id>"} keeps "into" and removes "from".
Different tasks are never merged, even when they share a person or a deadline. Never delete items, never invent ids and never rewrite text. If there is nothing to do, return [].
Reply with only a JSON array of operations.`;

/// Small local models invent content (AUG-161), so the prompt allows explicit commitments only, asks for no context sentence and never asks for dedup.
export const LOCAL_EXTRACT_SYSTEM_PROMPT = `You find action items in a fragment of a live meeting transcript.
Speakers: "Me" is the app user, "Them" is the other side. Input JSON: {"participants":{"Me":string|null,"Them":string|null},"items":[{"id","text","owner"}],"context":[{"n","speaker","text"}],"transcript":[{"n","speaker","text"}],"language":string|null}.
"items" are already known; "context" is earlier speech for reference only. Every entry of "context" and "transcript" has a number "n".
Add an item only when someone in "transcript" explicitly promises to do something or explicitly assigns a task. Never invent tasks, names or deadlines that were not said. Skip ideas, questions, small talk and anything already in "items". When in doubt, add nothing.
Each item: {"text": a short task in the transcript's language with the deadline if one was said, "owner": "Me", "Them" or a name said explicitly, "source": the speaker who said it, "Me" or "Them", "lines": the numbers "n" of the 1-3 entries where it was said}. When Me says "I will", the owner is Me; when Me says "you will", the owner is Them; the other way round for Them.
If "language" is set, write every "text" in that language, even when the speech mixes in English words; keep names as said.
Reply with only JSON: {"new":[...]}.`;

export interface BufferEntry { id: string; speaker: ActionItemSource; text: string; at?: number } // at = epoch ms of the line start

/// AUG-213: anchor of an extracted item from the model's line numbers. `numbered` are the entries as numbered in the prompt (n = index + 1), `firstSent` the first entry of "transcript". Invalid or missing numbers -> time of the first sent line, no quote.
export function buildSaidAnchor(lines: number[] | undefined, numbered: BufferEntry[], firstSent: BufferEntry | undefined, recordingStartedAt: number | undefined): ActionItemAnchor {
  const valid = [...new Set((lines ?? []).filter((n) => Number.isInteger(n) && n >= 1 && n <= numbered.length))].sort((a, b) => a - b).slice(0, MAX_LINE_IDS);
  const rel = (e: BufferEntry | undefined): number | undefined =>
    recordingStartedAt && typeof e?.at === 'number' ? Math.max(0, Math.round(e.at - recordingStartedAt)) : undefined;
  if (valid.length === 0) {
    const atMs = rel(firstSent);
    return { kind: 'said', ...(atMs !== undefined ? { atMs } : {}) };
  }
  const entries = valid.map((n) => numbered[n - 1]);
  const atMs = rel(entries[0]);
  const quote = entries.map((e) => e.text.trim()).join(' ').slice(0, MAX_QUOTE);
  return {
    kind: 'said',
    ...(atMs !== undefined ? { atMs } : {}),
    speaker: entries[0].speaker,
    ...(quote ? { quote, lineIds: entries.map((e) => e.id) } : {}),
  };
}

/// One live local LLM call at a time app-wide: extraction and dedup of every session share it. Non-blocking: a busy slot skips the call. The batch semantic pass (semanticCheck, AUG-163) is deliberately not covered.
export const liveLocalSlot = {
  busy: false,
  tryAcquire(): boolean { if (this.busy) return false; this.busy = true; return true; },
  release(): void { this.busy = false; },
};

/// Oldest speech first, up to maxChars (the first entry is cut when it alone is longer). `sent` are the buffer entries to drop after the call.
export function takeLocalChunk(entries: BufferEntry[], maxChars: number): { sent: BufferEntry[]; transcript: Array<{ speaker: ActionItemSource; text: string }> } {
  const sent: BufferEntry[] = [];
  const transcript: Array<{ speaker: ActionItemSource; text: string }> = [];
  let used = 0;
  for (const e of entries) {
    if (sent.length > 0 && used + e.text.length > maxChars) break;
    const text = e.text.slice(0, maxChars - used);
    sent.push(e);
    transcript.push({ speaker: e.speaker, text });
    used += text.length;
    if (used >= maxChars) break;
  }
  return { sent, transcript };
}

export type LocalModelState = 'ready' | 'off' | 'missing';

/// What the Action items panel needs to know: 'off' = not switched on in Settings, 'missing' = on but not downloaded (yet).
export async function localModelState(): Promise<LocalModelState> {
  try {
    const s = await readLlmSettings();
    if (!s.enabled) return 'off';
    return (await llmInstallState(s.model)) === 'ready' ? 'ready' : 'missing';
  } catch {
    return 'off';
  }
}

interface ExtractorDeps {
  withLocal: <T>(fn: (client: LlmClient) => Promise<T>) => Promise<T>;
  localState: () => Promise<LocalModelState>;
  now: () => number;
}

const defaultDeps: ExtractorDeps = {
  withLocal: (fn) => withLocalLlm((client) => fn(client)),
  localState: localModelState,
  now: () => Date.now(),
};

export class LiveActionItemsExtractor {
  private buffer: BufferEntry[] = [];
  private context: BufferEntry[] = [];
  private lastCallAt = 0;
  private inFlight = false;
  private localInFlight = false;
  private stopped = false;
  private state: LocalModelState | null = null; // null until the first look, so that one is always reported
  private lastDedupVersion = -1;
  private retryAt = 0;
  private backoff = 1;
  private calls = 0;
  private lastSkip = '';
  private call: AbortController | null = null;
  private gateTimer: NodeJS.Timeout | null = null;
  private dedupTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: LiveActionItemsStore,
    private readonly deps: ExtractorDeps = defaultDeps,
    private readonly opts: { liveBehind?: () => boolean; onModelState?: (s: LocalModelState) => void } = {},
  ) {}

  start(): void {
    this.lastCallAt = this.deps.now();
    this.gateTimer = setInterval(() => { void this.tick(); }, ACTION_GATE_TICK_MS);
    this.gateTimer.unref?.();
    this.dedupTimer = setInterval(() => { void this.localDedupTick(); }, ACTION_LOCAL_DEDUP_INTERVAL_MS);
    this.dedupTimer.unref?.();
    void this.refreshState();
  }

  stop(): void {
    this.stopped = true;
    if (this.gateTimer) clearInterval(this.gateTimer);
    if (this.dedupTimer) clearInterval(this.dedupTimer);
    this.gateTimer = null;
    this.dedupTimer = null;
    this.call?.abort();
    this.buffer = [];
    this.context = [];
  }

  addTranscript(id: string, speaker: ActionItemSource, text: string, at?: number): void {
    this.buffer.push({ id, speaker, text, at: at ?? this.deps.now() });
    let total = this.buffer.reduce((n, e) => n + e.text.length, 0);
    while (total > ACTION_MAX_BUFFER_CHARS && this.buffer.length > 1) {
      total -= this.buffer.shift()!.text.length;
    }
  }

  private withAnchors(newItems: Array<{ text: string; owner: string; source: ActionItemSource; lines?: number[] }>, numbered: BufferEntry[], firstSent: BufferEntry | undefined) {
    return newItems.map(({ lines, ...rest }) => ({ ...rest, anchor: buildSaidAnchor(lines, numbered, firstSent, this.store.file.recordingStartedAt) }));
  }

  private async refreshState(): Promise<void> {
    const next = await this.deps.localState().catch((): LocalModelState => 'off');
    if (this.stopped || next === this.state) return;
    this.state = next;
    this.opts.onModelState?.(next);
  }

  /// The 5 s tick would repeat the same reason, so only a change is logged.
  private skip(reason: string): void {
    if (reason === this.lastSkip) return;
    this.lastSkip = reason;
    console.log(`[actionItems] extraction skipped: ${reason}`);
  }

  private slowDown(): void {
    this.backoff = Math.min(this.backoff * 2, 4);
    this.retryAt = this.deps.now() + Math.min(ACTION_TIMEOUT_MS * this.backoff, ACTION_LOCAL_MAX_INTERVAL_MS);
  }

  /// Sent speech leaves the buffer but its tail stays as context for the next call: a call can fire mid-phrase.
  private dropSent(snapshot: BufferEntry[]): void {
    const sent = new Set(snapshot);
    this.buffer = this.buffer.filter((e) => !sent.has(e));
    this.context = [...this.context, ...snapshot];
    let total = this.context.reduce((n, e) => n + e.text.length, 0);
    while (total > ACTION_CONTEXT_CHARS && this.context.length > 1) total -= this.context.shift()!.text.length;
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.opts.liveBehind?.()) this.call?.abort(); // also covers a running dedup
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      // While the model is not usable every tick looks again, so switching it on in Settings works mid-meeting.
      if (this.state !== 'ready') await this.refreshState();
      const now = this.deps.now();
      const newWords = this.buffer.reduce((n, e) => n + countWords(e.text), 0);
      const triggerSeen = this.buffer.some((e) => hasTrigger(e.text));
      if (now < this.retryAt || !actionGateOpen({ newWords, triggerSeen, sinceLastMs: now - this.lastCallAt })) return;
      await this.refreshState();
      if (this.stopped || this.state !== 'ready') return; // speech stays in the bounded buffer
      await this.extract(triggerSeen && newWords >= ACTION_MIN_NEW_WORDS ? 'trigger' : 'timeout');
    } finally {
      this.inFlight = false;
    }
  }

  /// Speech leaves the buffer only after a reply; a skipped or failed call keeps it for the next attempt.
  private async extract(reason: 'trigger' | 'timeout'): Promise<void> {
    if (this.opts.liveBehind?.()) { this.skip('live is behind'); return; }
    if (!liveLocalSlot.tryAcquire()) { this.skip('busy'); return; }
    this.lastCallAt = this.deps.now();
    this.lastSkip = '';
    const n = ++this.calls;
    const call = (this.call = new AbortController());
    try {
      const { sent, transcript } = takeLocalChunk(this.buffer.slice(), ACTION_LOCAL_MAX_CHARS);
      const ctx = this.context.slice();
      const numbered = [...ctx, ...sent]; // AUG-213: captured before the await (dropSent changes this.context)
      const sentItems = this.store.file.items.slice(-ACTION_MAX_ITEMS_IN_PROMPT).map(({ id, text, owner }) => ({ id, text, owner }));
      const p = this.store.file.participants;
      const payload = {
        participants: { Me: p.me || null, Them: p.them || null },
        items: sentItems,
        context: ctx.map(({ speaker, text }, i) => ({ n: i + 1, speaker, text })),
        transcript: transcript.map((e, i) => ({ n: ctx.length + i + 1, ...e })),
        language: speechLanguage([...ctx.map((e) => e.text), ...transcript.map((e) => e.text)]),
      };
      const content = (
        await this.deps.withLocal((client) =>
          client.chat({
            messages: [
              { role: 'system', content: LOCAL_EXTRACT_SYSTEM_PROMPT },
              { role: 'user', content: JSON.stringify(payload) },
            ],
            temperature: 0,
            maxTokens: ACTION_LOCAL_MAX_TOKENS,
            timeoutMs: ACTION_LOCAL_TIMEOUT_MS,
            signal: call.signal,
          }),
        )
      ).content;
      if (this.stopped) return;
      this.backoff = 1;
      this.dropSent(sent);
      const parsed = parseExtractionResponse(content);
      if (!parsed) console.log(`[actionItems] extraction #${n} (${reason}): unparseable`);
      else {
        const added = this.store.addItems(this.withAnchors(parsed, numbered, sent[0]));
        console.log(`[actionItems] extraction #${n} (${reason}): +${added} new, ${this.store.file.items.length} total`);
      }
    } catch (err) {
      if (this.stopped) return;
      // The abort check comes first: the client reports a cancel and a timeout with the same error.
      if (call.signal.aborted) {
        this.skip('live fell behind');
        this.slowDown();
      } else if (err instanceof LlmUnavailableError) {
        this.skip('local model unavailable');
        this.slowDown();
      } else if (err instanceof LlmClientError && err.status === null && err.message.includes('timed out')) {
        this.slowDown();
        this.skip(`timeout, next call in >= ${Math.round((this.retryAt - this.deps.now()) / 1000)} s`);
      } else this.skip('error');
    } finally {
      this.call = null;
      liveLocalSlot.release();
    }
  }

  async localDedupTick(): Promise<void> {
    if (this.stopped || this.localInFlight || this.opts.liveBehind?.()) return;
    await this.refreshState();
    if (this.stopped || this.state !== 'ready' || this.deps.now() < this.retryAt) return;
    const items = this.store.file.items;
    if (items.length < 2 || this.store.version === this.lastDedupVersion) return;
    if (!liveLocalSlot.tryAcquire()) return; // AUG-168: a local extraction (any session) is running

    this.localInFlight = true;
    const call = (this.call = new AbortController());
    try {
      const list = items.map(({ id, text, owner }) => ({ id, text, owner }));
      const known = new Set(list.map((i) => i.id));
      const content = (
        await this.deps.withLocal((client) =>
          client.chat({
            messages: [
              { role: 'system', content: DEDUP_SYSTEM_PROMPT },
              { role: 'user', content: JSON.stringify(list) },
            ],
            temperature: 0,
            maxTokens: 256,
            timeoutMs: 30_000,
            signal: call.signal,
          }),
        )
      ).content;
      if (this.stopped) return;
      const ops = parseDedupResponse(content, known) ?? [];
      const { applied, rejected } = this.store.applyOps(ops);
      this.lastDedupVersion = this.store.version;
      if (ops.length > 0) console.log(`[actionItems] local dedup: ${applied}/${ops.length} op(s) applied, ${rejected} rejected by guard, ${this.store.file.items.length} total`);
    } catch (err) {
      if (err instanceof LlmUnavailableError) this.slowDown();
      console.log(`[actionItems] local dedup skipped: ${(err as Error).message}`);
    } finally {
      this.call = null;
      this.localInFlight = false;
      liveLocalSlot.release();
    }
  }
}
