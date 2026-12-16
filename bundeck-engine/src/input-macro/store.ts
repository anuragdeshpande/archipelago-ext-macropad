/**
 * In-memory input-macro library plus the active recording session.
 *
 * The library owns macro CRUD and serialization; persistence is injected
 * (the plugin wires it to settings) so this class stays pure, fast and
 * fully unit-testable without a database.
 */

import {
  MAX_EVENTS_PER_MACRO,
  MAX_MACROS,
  createMacro,
  normalizeEvent,
  normalizeName,
  type InputMacro,
  type InputMacroEvent,
} from './types';

export interface LibraryPersistence {
  load(): InputMacro[] | null;
  save(macros: InputMacro[]): void;
}

export interface RecordingStatus {
  recording: boolean;
  name: string | null;
  startedAt: number | null;
  elapsedMs: number;
  eventCount: number;
}

const MAX_RECORD_MS = 5 * 60_000;

export class InputMacroLibrary {
  private macros: InputMacro[] = [];
  private persistence: LibraryPersistence | null;
  private recording: {
    name: string;
    startedAt: number;
    lastAt: number;
    events: InputMacroEvent[];
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;

  constructor(persistence: LibraryPersistence | null = null) {
    this.persistence = persistence;
    try {
      const loaded = persistence?.load() ?? null;
      if (Array.isArray(loaded)) {
        this.macros = loaded
          .filter((m) => m && typeof m.id === 'string' && Array.isArray(m.events))
          .slice(0, MAX_MACROS);
      }
    } catch {
      this.macros = [];
    }
  }

  private persist(): void {
    try {
      this.persistence?.save(this.macros);
    } catch {
      // Persistence is best-effort: the in-memory library stays authoritative.
    }
  }

  list(): InputMacro[] {
    return this.macros.map((m) => ({ ...m, events: [...m.events] }));
  }

  get(id: string): InputMacro | null {
    const found = this.macros.find((m) => m.id === id);
    return found ? { ...found, events: [...found.events] } : null;
  }

  add(macro: InputMacro): InputMacro {
    if (this.macros.length >= MAX_MACROS) {
      throw new Error(`Macro library is full (max ${MAX_MACROS} macros). Delete one first.`);
    }
    if (this.macros.some((m) => m.id === macro.id)) {
      throw new Error(`A macro with id "${macro.id}" already exists`);
    }
    this.macros.push({ ...macro, events: [...macro.events] });
    this.persist();
    return this.get(macro.id)!;
  }

  rename(id: string, name: string): InputMacro {
    const idx = this.macros.findIndex((m) => m.id === id);
    if (idx < 0) throw new Error(`Macro not found: ${id}`);
    const fallback = this.macros[idx].name || 'Macro';
    this.macros[idx] = { ...this.macros[idx], name: normalizeName(name, fallback), updatedAt: Date.now() };
    this.persist();
    return this.get(id)!;
  }

  remove(id: string): boolean {
    const idx = this.macros.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    this.macros.splice(idx, 1);
    this.persist();
    return true;
  }

  clear(): void {
    this.macros = [];
    this.persist();
  }

  status(now = Date.now()): RecordingStatus {
    if (!this.recording) {
      return { recording: false, name: null, startedAt: null, elapsedMs: 0, eventCount: 0 };
    }
    return {
      recording: true,
      name: this.recording.name,
      startedAt: this.recording.startedAt,
      elapsedMs: Math.max(0, now - this.recording.startedAt),
      eventCount: this.recording.events.length,
    };
  }

  /** Start a recording session. Throws when one is already active. */
  startRecording(name: string, now = Date.now(), maxMs = MAX_RECORD_MS): RecordingStatus {
    if (this.recording) throw new Error('A recording is already in progress. Stop it first.');
    if (this.macros.length >= MAX_MACROS) {
      throw new Error(`Macro library is full (max ${MAX_MACROS} macros). Delete one first.`);
    }
    const rec = {
      name: normalizeName(name, `Macro ${this.macros.length + 1}`),
      startedAt: now,
      lastAt: now,
      events: [] as InputMacroEvent[],
      timer: null as ReturnType<typeof setTimeout> | null,
    };
    // Auto-stop guard: a forgotten recording must end by itself and must
    // never hang the daemon. unref() keeps tests and idle daemons clean.
    try {
      rec.timer = setTimeout(() => {
        try {
          this.stopRecording(`Auto-stopped: ${rec.name}`);
        } catch {
          // Already stopped: nothing to do.
        }
      }, Math.max(1000, maxMs));
      (rec.timer as unknown as { unref?: () => void }).unref?.();
    } catch {
      rec.timer = null;
    }
    this.recording = rec;
    return this.status(now);
  }

  /**
   * Feed one raw event into the active session. Invalid shapes are ignored
   * (returns false); events without a session are ignored too, never errors.
   */
  inject(raw: unknown, now = Date.now()): boolean {
    if (!this.recording) return false;
    const ev = normalizeEvent(raw);
    if (!ev) return false;
    if (this.recording.events.length >= MAX_EVENTS_PER_MACRO) return false;
    // First event has no meaningful delay: anchor it at zero.
    if (this.recording.events.length === 0) ev.dtMs = 0;
    else if (!(typeof raw === 'object' && raw !== null && 'dtMs' in raw)) {
      ev.dtMs = Math.max(0, now - this.recording.lastAt);
    }
    this.recording.lastAt = now;
    this.recording.events.push(ev);
    return true;
  }

  /** Stop the session and store the macro. Throws when idle. */
  stopRecording(name?: string, now = Date.now()): InputMacro {
    const rec = this.recording;
    this.recording = null;
    if (!rec) throw new Error('No recording in progress');
    try {
      if (rec.timer) clearTimeout(rec.timer);
    } catch {
      // Timer cleanup is best-effort.
    }
    const id = `m_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const macro = createMacro(id, normalizeName(name ?? rec.name, rec.name), rec.events, now);
    return this.add(macro);
  }

  /** Discard the active session without saving. Returns true when one existed. */
  cancelRecording(): boolean {
    if (!this.recording) return false;
    try {
      if (this.recording.timer) clearTimeout(this.recording.timer);
    } catch {
      // Best-effort.
    }
    this.recording = null;
    return true;
  }
}
