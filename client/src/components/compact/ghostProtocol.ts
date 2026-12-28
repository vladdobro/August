import type { ActionItemsOffReason, ActionItem, Participants } from '../../types';
import type { LiveLine, LiveStatus } from '../LiveTranscriptPanel';

/// BroadcastChannel shared by the main window (CompactLayer) and the ghost window (GhostApp).
/// Both load from the same origin, so no IPC is needed for lines and commands.
export const GHOST_CHANNEL = 'august-compact';
/// Lines sent to the ghost window: enough to fill the tallest caption (480 px) with the newest text at the bottom.
export const GHOST_LINES = 40;

export type GhostWidget = 'ghost-caption' | 'ghost-coin';

export interface GhostState {
  widget: GhostWidget;
  phase: 'compact' | 'done';
  recording: boolean;
  live: boolean;
  // Last GHOST_LINES lines only (teleprompter scroll in Ghost Caption); the full list stays in the main window.
  lines: LiveLine[];
  lineCount: number;
  showCount: boolean;
  liveStatus: LiveStatus | null;
  liveTextFailing: boolean; // AUG-218
  captureLost: boolean;
  elapsedSeconds: number;
  actionItems: ActionItem[]; // AUG-165
  participants: Participants;
  actionEnabled: boolean | null;
  actionOffReason: ActionItemsOffReason | null;
  meeting: boolean; // AUG-200
  micMuted: boolean; // AUG-181
  mutedHint: boolean; // AUG-181
  skipClearConfirmation: boolean;
  captionFontSize: number;
  captionOpacity: number; // AUG-188
}

export type GhostCommand = 'expand' | 'pause' | 'resume' | 'end' | 'retry' | 'show-transcript' | 'mute' | 'unmute' | 'stop-live'
  // AUG-188
  | 'switch' | 'start-live' | 'copy-all' | 'copy-clear' | 'clear' | 'font-down' | 'font-up' | 'opacity-next';

/// AUG-165: action item edits made in the ghost window; the main window applies them through compactStore actions.
export type GhostAction =
  | { kind: 'add'; text: string; owner: string }
  | { kind: 'edit'; id: string; patch: { text?: string; owner?: string } }
  | { kind: 'delete'; id: string }
  | { kind: 'praxis'; ids: string[] } // AUG-188
  | { kind: 'settings' }; // AUG-204: open Settings → Transcription (automatic action items)

export type GhostMessage =
  | { type: 'state'; state: GhostState }
  | { type: 'hello' }
  | { type: 'command'; command: GhostCommand }
  | { type: 'action'; action: GhostAction };

/// Short status tag shared by every widget. Never exposes engine or audio internals.
export function statusTag(liveStatus: LiveStatus | null, live: boolean, failing = false): { label: string; tone: 'ok' | 'pause' | 'error' | 'idle' } {
  if (!live || liveStatus === null) return { label: 'STOPPED', tone: 'idle' };
  switch (liveStatus) {
    case 'listening': return failing ? { label: 'TEXT GAPS', tone: 'pause' } : { label: 'LISTENING', tone: 'ok' };
    case 'connecting': return { label: 'CONNECTING', tone: 'idle' };
    case 'paused': return { label: 'PAUSED', tone: 'pause' };
    case 'interrupted': return { label: 'INTERRUPTED', tone: 'error' };
    case 'stopped': return { label: 'STOPPED', tone: 'idle' };
  }
}
