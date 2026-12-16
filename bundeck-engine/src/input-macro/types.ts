/**
 * Input-macro shared types and pure helpers.
 *
 * An input macro is an ordered list of raw input events (keyboard + mouse)
 * with the delay that preceded each event. Recording captures the delays,
 * playback replays them scaled by `speed` and repeated `repetitions` times.
 *
 * Everything in this file is platform-independent and has no native
 * dependencies, so it is safe to unit test on any OS.
 */

export type InputMacroEventKind =
  | 'key-down'
  | 'key-up'
  | 'mouse-down'
  | 'mouse-up'
  | 'mouse-move'
  | 'wheel'
  | 'delay';

export interface InputMacroEvent {
  /** Event kind. */
  kind: InputMacroEventKind;
  /** Key identifier for key events (e.g. "a", "enter", "f5"). */
  key?: string;
  /** Mouse button for button events ("left" | "middle" | "right"). */
  button?: string;
  /** Cursor position for mouse events. */
  x?: number;
  y?: number;
  /** Wheel delta for wheel events. */
  deltaY?: number;
  /** Milliseconds to wait BEFORE emitting this event. */
  dtMs: number;
}

export interface InputMacro {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Total recorded duration in milliseconds. */
  durationMs: number;
  events: InputMacroEvent[];
}

export interface PlayParams {
  macroId?: unknown;
  speed?: unknown;
  repetitions?: unknown;
  /** Optional output target id (reserved for future device routing). */
  outputId?: unknown;
}

export interface NormalizedPlayParams {
  macroId: string;
  speed: number;
  repetitions: number;
  outputId: string | null;
}

export const SPEED_MIN = 0.25;
export const SPEED_MAX = 4;
export const SPEED_DEFAULT = 1;
export const REPETITIONS_MIN = 1;
export const REPETITIONS_MAX = 100;
export const REPETITIONS_DEFAULT = 1;
export const MAX_EVENTS_PER_MACRO = 5000;
export const MAX_MACROS = 100;
export const MAX_NAME_LENGTH = 80;

const EVENT_KINDS: ReadonlySet<string> = new Set([
  'key-down',
  'key-up',
  'mouse-down',
  'mouse-up',
  'mouse-move',
  'wheel',
  'delay',
]);

const MOUSE_BUTTONS: ReadonlySet<string> = new Set(['left', 'middle', 'right']);

/** Clamp playback speed to [0.25, 4]; fall back to 1 when not finite. */
export function clampSpeed(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return SPEED_DEFAULT;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, n));
}

/** Clamp repetition count to [1, 100] (integer); fall back to 1. */
export function clampRepetitions(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return REPETITIONS_DEFAULT;
  return Math.min(REPETITIONS_MAX, Math.max(REPETITIONS_MIN, Math.floor(n)));
}

/** Validate and normalize `play` action parameters. Throws on missing macroId. */
export function normalizePlayParams(params: PlayParams): NormalizedPlayParams {
  const macroId = String(params?.macroId ?? '').trim();
  if (!macroId) throw new Error('macroId is required to play a macro');
  const outputIdRaw = params?.outputId;
  return {
    macroId,
    speed: clampSpeed(params?.speed ?? SPEED_DEFAULT),
    repetitions: clampRepetitions(params?.repetitions ?? REPETITIONS_DEFAULT),
    outputId:
      outputIdRaw === undefined || outputIdRaw === null || String(outputIdRaw).trim() === ''
        ? null
        : String(outputIdRaw).trim(),
  };
}

/** Normalize a display name; falls back to `fallback` when blank. */
export function normalizeName(raw: unknown, fallback: string): string {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return fallback;
  return s.slice(0, MAX_NAME_LENGTH);
}

/**
 * Validate a raw recorded event. Unknown shapes are rejected (null) instead
 * of crashing the recorder; the caller decides whether to count them.
 */
export function normalizeEvent(raw: unknown): InputMacroEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!EVENT_KINDS.has(String(r.kind))) return null;
  const kind = String(r.kind) as InputMacroEventKind;
  const dtRaw = Number(r.dtMs ?? 0);
  const dtMs = Number.isFinite(dtRaw) ? Math.min(Math.max(0, Math.floor(dtRaw)), 60_000) : 0;
  const ev: InputMacroEvent = { kind, dtMs };
  if (kind === 'key-down' || kind === 'key-up') {
    const key = String(r.key ?? '').trim().slice(0, 64);
    if (!key) return null;
    ev.key = key;
  }
  if (kind === 'mouse-down' || kind === 'mouse-up') {
    const button = String(r.button ?? 'left').toLowerCase();
    ev.button = MOUSE_BUTTONS.has(button) ? button : 'left';
  }
  if (kind === 'mouse-down' || kind === 'mouse-up' || kind === 'mouse-move') {
    const x = Number(r.x);
    const y = Number(r.y);
    if (Number.isFinite(x)) ev.x = Math.floor(x);
    if (Number.isFinite(y)) ev.y = Math.floor(y);
  }
  if (kind === 'wheel') {
    const d = Number(r.deltaY ?? 0);
    ev.deltaY = Number.isFinite(d) ? Math.max(-10_000, Math.min(10_000, Math.floor(d))) : 0;
  }
  return ev;
}

/** A single playback step: wait `waitMs`, then emit `event`. */
export interface PlaybackStep {
  waitMs: number;
  event: InputMacroEvent;
}

/**
 * Expand a macro into an ordered step list for `repetitions` passes with
 * delays scaled by `speed`. Pure function, easy to unit test.
 */
export function buildPlaybackPlan(
  macro: Pick<InputMacro, 'events'>,
  speed: number,
  repetitions: number,
): PlaybackStep[] {
  const s = clampSpeed(speed);
  const reps = clampRepetitions(repetitions);
  const steps: PlaybackStep[] = [];
  for (let r = 0; r < reps; r++) {
    for (const event of macro.events) {
      steps.push({ waitMs: Math.max(0, Math.round(event.dtMs / s)), event });
    }
  }
  return steps;
}

/** Sum of scaled delays for one pass (used for progress estimates). */
export function estimatePassMs(macro: Pick<InputMacro, 'events'>, speed: number): number {
  const s = clampSpeed(speed);
  return macro.events.reduce((acc, e) => acc + e.dtMs / s, 0);
}

/** Create a macro record from validated events. */
export function createMacro(id: string, name: string, events: InputMacroEvent[], now = Date.now()): InputMacro {
  const durationMs = events.reduce((acc, e) => acc + (Number.isFinite(e.dtMs) ? e.dtMs : 0), 0);
  return { id, name, createdAt: now, updatedAt: now, durationMs, events: [...events] };
}

/** Generate a short unique macro id without external dependencies. */
export function generateMacroId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `m_${Date.now().toString(36)}_${rand}`;
}
