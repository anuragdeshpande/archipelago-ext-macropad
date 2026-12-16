/**
 * Input-macro plugin: record and replay raw keyboard + mouse input.
 *
 * Touch Portal and Deckboard ship this; BunDeck only had separate
 * hotkey/type-text actions. This plugin records delays between events and
 * replays them scaled by `speed`, repeated `repetitions` times.
 *
 * Design constraints:
 * - Native dependencies are OPTIONAL. Event injection arrives through the
 *   `record-event` action (launcher hook bridge, tests), so the daemon never
 *   loads native hook code and always starts, even when hooks are missing.
 * - Nothing here can hang the daemon: every spawned replay command has a
 *   timeout, recording auto-stops after 5 minutes, and capability probing is
 *   best-effort with per-binary timeouts.
 * - Macros persist in plugin settings (`macros` key) as JSON; no DB schema
 *   change is needed.
 */

import { describeInputMacroCapabilities, probeInputMacroCapabilities } from '../input-macro/capabilities';
import { InputMacroLibrary, type LibraryPersistence } from '../input-macro/store';
import {
  SPEED_DEFAULT,
  REPETITIONS_DEFAULT,
  buildPlaybackPlan,
  estimatePassMs,
  normalizePlayParams,
  type InputMacroEvent,
  type NormalizedPlayParams,
} from '../input-macro/types';

export interface PluginContext {
  log: (level: string, message: string, meta?: any) => void;
  getSetting?: (key: string) => string | null;
  setSetting?: (key: string, value: string) => void;
  deleteSetting?: (key: string) => void;
}

export interface ActionHandler {
  (params: any, context: any): Promise<any>;
}

/** Replay sink. The default implementation shells out per OS; tests inject a mock. */
export interface MacroEventPlayer {
  playEvent(event: InputMacroEvent): Promise<void>;
}

export interface InputMacroPluginDeps {
  player?: MacroEventPlayer | null;
  now?: () => number;
}

const SETTINGS_KEY = 'macros';
const EVENT_TIMEOUT_MS = 8000;
const PROBE_CACHE_MS = 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (signal.aborted) throw new Error('Playback stopped');
    await sleep(Math.min(25, Math.max(1, end - Date.now())));
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function broadcast(event: string, payload: unknown, topic = 'input-macro'): void {
  try {
    (globalThis as any).__bundeckWs?.broadcast?.(event, payload, topic);
  } catch {
    // WS is best-effort: playback must not depend on it.
  }
}

/** Run a command with a timeout. Never hangs: kill on timeout, wrap errors. */
async function runCmd(cmd: string[], timeoutMs = EVENT_TIMEOUT_MS): Promise<void> {
  let proc: any;
  try {
    proc = (Bun as any).spawn({ cmd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (cause) {
    throw new Error(`Cannot replay input: failed to launch ${cmd[0]} (${cause})`);
  }
  try {
    await withTimeout(proc.exited, timeoutMs, `Command ${cmd[0]}`);
  } catch (cause) {
    try {
      proc.kill?.();
    } catch {
      // Best-effort cleanup.
    }
    throw cause;
  }
  const code = proc.exitCode ?? 0;
  if (code !== 0) {
    let stderr = '';
    try {
      stderr = await new Response(proc.stderr).text();
    } catch {
      stderr = '';
    }
    const hint = /not found|ENOENT|127/i.test(`${stderr} ${code}`)
      ? ` Is ${cmd[0]} installed?`
      : '';
    throw new Error(`Replay command failed (${cmd[0]}, exit ${code}).${hint}${stderr ? ` ${stderr.slice(0, 200)}` : ''}`);
  }
}

const WIN_KEY_MAP: Record<string, string> = {
  enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', backspace: '{BACKSPACE}',
  delete: '{DELETE}', del: '{DELETE}', escape: '{ESC}', esc: '{ESC}', space: ' ',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}', home: '{HOME}',
  end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}', insert: '{INSERT}',
  f1: '{F1}', f2: '{F2}', f3: '{F3}', f4: '{F4}', f5: '{F5}', f6: '{F6}',
  f7: '{F7}', f8: '{F8}', f9: '{F9}', f10: '{F10}', f11: '{F11}', f12: '{F12}',
};

function winSendKeys(key: string): string {
  const k = key.toLowerCase();
  if (WIN_KEY_MAP[k]) return WIN_KEY_MAP[k];
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase();
  return key.length === 1 ? key : '{ENTER}';
}

const MAC_KEY_CODES: Record<string, number> = {
  a: 0, b: 11, c: 8, d: 2, e: 14, f: 3, g: 5, h: 4, i: 34, j: 38, k: 40,
  l: 37, m: 46, n: 45, o: 31, p: 35, q: 12, r: 15, s: 1, t: 17, u: 32,
  v: 9, w: 13, x: 7, y: 16, z: 6,
  return: 36, enter: 36, tab: 48, space: 49, escape: 53, esc: 53,
};

/** Default OS replay sink built on tools only (no native modules). */
export class OsMacroEventPlayer implements MacroEventPlayer {
  async playEvent(event: InputMacroEvent): Promise<void> {
    const platform = process.platform;
    if (platform === 'win32') return this.playWindows(event);
    if (platform === 'darwin') return this.playMac(event);
    if (platform === 'linux') return this.playLinux(event);
    throw new Error(`Input-macro replay is not supported on ${platform}.`);
  }

  private async playWindows(event: InputMacroEvent): Promise<void> {
    if (event.kind === 'key-down') {
      const seq = winSendKeys(event.key ?? '');
      await runCmd(['powershell.exe', '-Command', `(New-Object -ComObject WScript.Shell).SendKeys('${seq}')`]);
      return;
    }
    if (event.kind === 'key-up' || event.kind === 'delay') return;
    if (event.kind === 'mouse-move' || event.kind === 'mouse-down' || event.kind === 'mouse-up') {
      const x = Math.floor(Number(event.x ?? 0));
      const y = Math.floor(Number(event.y ?? 0));
      const btn = String(event.button ?? 'left').toLowerCase();
      // mouse_event flags: left 0x0002/0x0004, right 0x0008/0x0010, middle 0x0020/0x0040.
      const downFlag = btn === 'right' ? '0x0008' : btn === 'middle' ? '0x0020' : '0x0002';
      const upFlag = btn === 'right' ? '0x0010' : btn === 'middle' ? '0x0040' : '0x0004';
      const tap =
        event.kind === 'mouse-down'
          ? `; Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int d,int dx,int dy,int dw,UIntPtr e);' -Name M -Namespace W; [W.M]::mouse_event(${downFlag},0,0,0,[UIntPtr]::Zero)`
          : event.kind === 'mouse-up'
            ? `; Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int d,int dx,int dy,int dw,UIntPtr e);' -Name M -Namespace W; [W.M]::mouse_event(${upFlag},0,0,0,[UIntPtr]::Zero)`
            : '';
      await runCmd([
        'powershell.exe', '-Command',
        `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y})${tap}`,
      ]);
      return;
    }
    if (event.kind === 'wheel') {
      const d = Math.floor(Number(event.deltaY ?? 0));
      await runCmd([
        'powershell.exe', '-Command',
        `Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern void mouse_event(int d,int dx,int dy,int dw,UIntPtr e);' -Name M -Namespace W; [W.M]::mouse_event(0x0800,0,0,${d},[UIntPtr]::Zero)`,
      ]);
      return;
    }
  }

  private async playMac(event: InputMacroEvent): Promise<void> {
    if (event.kind === 'key-down') {
      const key = String(event.key ?? '').toLowerCase();
      const code = MAC_KEY_CODES[key];
      if (code === undefined) {
        const safe = String(event.key ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        await runCmd(['osascript', '-e', `tell application "System Events" to keystroke "${safe}"`]);
      } else {
        await runCmd(['osascript', '-e', `tell application "System Events" to key code ${code}`]);
      }
      return;
    }
    if (event.kind === 'key-up' || event.kind === 'delay') return;
    if (event.kind === 'mouse-move' || event.kind === 'mouse-down' || event.kind === 'mouse-up') {
      const x = Math.floor(Number(event.x ?? 0));
      const y = Math.floor(Number(event.y ?? 0));
      // cliclick is a tiny optional helper; osascript cannot move without clicking.
      await runCmd(['cliclick', event.kind === 'mouse-move' ? `m:${x},${y}` : `c:${x},${y}`]);
      return;
    }
    if (event.kind === 'wheel') {
      throw new Error('Mouse wheel replay on macOS needs an optional helper (e.g. cliclick with scroll support).');
    }
  }

  private async playLinux(event: InputMacroEvent): Promise<void> {
    const key = (event.key ?? '').toLowerCase();
    if (event.kind === 'key-down' || event.kind === 'key-up') {
      if (event.kind === 'key-up') return;
      await runCmd(['xdotool', 'key', key || 'Return']);
      return;
    }
    if (event.kind === 'delay') return;
    if (event.kind === 'mouse-move') {
      await runCmd(['xdotool', 'mousemove', String(Math.floor(Number(event.x ?? 0))), String(Math.floor(Number(event.y ?? 0)))]);
      return;
    }
    if (event.kind === 'mouse-down' || event.kind === 'mouse-up') {
      if (event.kind === 'mouse-down') {
        const btn = event.button === 'right' ? '3' : event.button === 'middle' ? '2' : '1';
        await runCmd(['xdotool', 'click', btn]);
      }
      return;
    }
    if (event.kind === 'wheel') {
      const d = Number(event.deltaY ?? 0);
      await runCmd(['xdotool', 'click', d < 0 ? '5' : '4']);
      return;
    }
  }
}

export class InputMacroPlugin {
  private context: PluginContext;
  private deps: Required<Pick<InputMacroPluginDeps, 'now'>> & Pick<InputMacroPluginDeps, 'player'>;
  private library: InputMacroLibrary;
  private playback: { controller: AbortController; macroId: string } | null = null;
  private probeCache: { at: number; platform: string } | null = null;

  constructor(context: PluginContext, deps: InputMacroPluginDeps = {}) {
    this.context = context;
    this.deps = { now: deps.now ?? Date.now, player: deps.player ?? null };
    const persistence: LibraryPersistence = {
      load: () => {
        try {
          const raw = this.context.getSetting?.(SETTINGS_KEY) ?? null;
          if (!raw) return null;
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      },
      save: (macros) => {
        try {
          this.context.setSetting?.(SETTINGS_KEY, JSON.stringify(macros));
        } catch {
          // Persistence is best-effort.
        }
      },
    };
    this.library = new InputMacroLibrary(persistence);
  }

  /** Test seam: replace the library (persistence already covered by settings). */
  public __setLibraryForTests(library: InputMacroLibrary): void {
    this.library = library;
  }

  public getManifest() {
    const speedSchema = {
      type: 'number', title: 'Speed', description: 'Playback speed multiplier (0.25 = slow motion, 4 = fastest)',
      default: SPEED_DEFAULT, minimum: 0.25, maximum: 4,
      ui: { component: 'input', type: 'number', min: 0.25, max: 4, step: 0.25 },
      i18n: {
        es: { title: 'Velocidad', description: 'Multiplicador de velocidad (0,25 = cámara lenta, 4 = máxima)', placeholder: '1' },
        en: { title: 'Speed', description: 'Playback speed multiplier (0.25 = slow motion, 4 = fastest)', placeholder: '1' },
      },
    };
    const repetitionsSchema = {
      type: 'number', title: 'Repetitions', description: 'How many times the macro repeats (1-100)',
      default: REPETITIONS_DEFAULT, minimum: 1, maximum: 100,
      ui: { component: 'input', type: 'number', min: 1, max: 100, step: 1 },
      i18n: {
        es: { title: 'Repeticiones', description: 'Cuántas veces se repite la macro (1-100)', placeholder: '1' },
        en: { title: 'Repetitions', description: 'How many times the macro repeats (1-100)', placeholder: '1' },
      },
    };
    const macroIdSchema = {
      type: 'string', title: 'Macro ID', description: 'Macro id (pick it from the input-macro deck widget list)',
      ui: { component: 'input', type: 'text', placeholder: 'm_...' },
      i18n: {
        es: { title: 'Macro', description: 'Id de la macro (elige desde la lista del widget input-macro)', placeholder: 'm_...' },
        en: { title: 'Macro ID', description: 'Macro id (pick it from the input-macro deck widget list)', placeholder: 'm_...' },
      },
    };
    return {
      id: 'input-macro',
      name: 'Input Macro',
      version: '1.0.0',
      description: 'Record and replay raw keyboard + mouse input (Touch Portal / Deckboard style)',
      i18n: {
        es: {
          name: 'Macro de entrada',
          description: 'Graba y reproduce teclado + ratón tal cual (estilo Touch Portal / Deckboard)',
          instructions: 'Graba con el widget (necesita el hook del launcher en Windows/Linux o permiso de Accesibilidad en macOS) y reproduce con velocidad y repeticiones.',
        },
        en: {
          name: 'Input Macro',
          description: 'Record and replay raw keyboard + mouse input (Touch Portal / Deckboard style)',
          instructions: 'Record from the widget (needs the launcher hook on Windows/Linux or the Accessibility permission on macOS) and replay with speed and repetitions.',
        },
      },
      author: 'BunDeck',
      permissions: ['keyboard', 'input'],
      actions: [
        {
          id: 'record-start', name: 'Start recording', description: 'Start recording keyboard + mouse input',
          i18n: {
            es: { name: 'Iniciar grabación', description: 'Empieza a grabar teclado + ratón' },
            en: { name: 'Start recording', description: 'Start recording keyboard + mouse input' },
          },
          icon: 'CircleDot',
          schema: {
            type: 'object',
            properties: {
              name: {
                type: 'string', title: 'Name', description: 'Name for the recorded macro', default: '',
                ui: { component: 'input', type: 'text', placeholder: 'My macro' },
                i18n: {
                  es: { title: 'Nombre', description: 'Nombre de la macro grabada', placeholder: 'Mi macro' },
                  en: { title: 'Name', description: 'Name for the recorded macro', placeholder: 'My macro' },
                },
              },
            },
          },
        },
        {
          id: 'record-stop', name: 'Stop recording', description: 'Stop recording and save the macro',
          i18n: {
            es: { name: 'Detener grabación', description: 'Detiene la grabación y guarda la macro' },
            en: { name: 'Stop recording', description: 'Stop recording and save the macro' },
          },
          icon: 'Square',
          schema: {
            type: 'object',
            properties: {
              name: {
                type: 'string', title: 'Name', description: 'Override the macro name', default: '',
                ui: { component: 'input', type: 'text', placeholder: 'My macro' },
                i18n: {
                  es: { title: 'Nombre', description: 'Sobrescribe el nombre de la macro', placeholder: 'Mi macro' },
                  en: { title: 'Name', description: 'Override the macro name', placeholder: 'My macro' },
                },
              },
            },
          },
        },
        {
          id: 'record-event', name: 'Record event', description: 'Feed one input event into the active recording (launcher hook bridge)',
          i18n: {
            es: { name: 'Registrar evento', description: 'Añade un evento a la grabación activa (puente del hook del launcher)' },
            en: { name: 'Record event', description: 'Feed one input event into the active recording (launcher hook bridge)' },
          },
          icon: 'Plus',
          schema: {
            type: 'object',
            properties: {
              event: {
                type: 'object', title: 'Event', description: 'Raw input event (kind + key/button/x/y/dtMs)',
                ui: { component: 'hidden' },
                i18n: {
                  es: { title: 'Evento', description: 'Evento de entrada (kind + key/button/x/y/dtMs)' },
                  en: { title: 'Event', description: 'Raw input event (kind + key/button/x/y/dtMs)' },
                },
              },
            },
            required: ['event'],
          },
        },
        {
          id: 'play', name: 'Play macro', description: 'Replay a recorded macro with speed and repetitions',
          i18n: {
            es: { name: 'Reproducir macro', description: 'Reproduce una macro grabada con velocidad y repeticiones' },
            en: { name: 'Play macro', description: 'Replay a recorded macro with speed and repetitions' },
          },
          icon: 'Play',
          surface: 'control',
          component: 'input-macro',
          schema: {
            type: 'object',
            properties: {
              macroId: macroIdSchema,
              speed: speedSchema,
              repetitions: repetitionsSchema,
              outputId: {
                type: 'string', title: 'Output ID', description: 'Optional output target id (reserved for device routing)',
                default: '',
                ui: { component: 'hidden' },
                i18n: {
                  es: { title: 'Salida', description: 'Id de salida opcional (reservado para ruteo a dispositivos)' },
                  en: { title: 'Output', description: 'Optional output target id (reserved for device routing)' },
                },
              },
            },
            required: ['macroId'],
          },
        },
        {
          id: 'stop', name: 'Stop playback', description: 'Stop the running macro replay',
          i18n: {
            es: { name: 'Detener reproducción', description: 'Detiene la reproducción en curso' },
            en: { name: 'Stop playback', description: 'Stop the running macro replay' },
          },
          icon: 'Square',
          surface: 'control',
          component: 'input-macro',
          schema: { type: 'object', properties: {} },
        },
        {
          id: 'list', name: 'List macros', description: 'List recorded macros, recording status and OS capabilities',
          i18n: {
            es: { name: 'Listar macros', description: 'Lista macros, estado de grabación y capacidades del SO' },
            en: { name: 'List macros', description: 'List recorded macros, recording status and OS capabilities' },
          },
          icon: 'List',
          surface: 'control',
          component: 'input-macro',
          schema: { type: 'object', properties: {} },
        },
        {
          id: 'rename', name: 'Rename macro', description: 'Rename a recorded macro',
          i18n: {
            es: { name: 'Renombrar macro', description: 'Renombra una macro grabada' },
            en: { name: 'Rename macro', description: 'Rename a recorded macro' },
          },
          icon: 'Pencil',
          schema: {
            type: 'object',
            properties: {
              macroId: macroIdSchema,
              name: {
                type: 'string', title: 'New name', description: 'New macro name', default: '',
                ui: { component: 'input', type: 'text', placeholder: 'My macro' },
                i18n: {
                  es: { title: 'Nuevo nombre', description: 'Nuevo nombre de la macro', placeholder: 'Mi macro' },
                  en: { title: 'New name', description: 'New macro name', placeholder: 'My macro' },
                },
              },
            },
            required: ['macroId', 'name'],
          },
        },
        {
          id: 'delete', name: 'Delete macro', description: 'Delete a recorded macro',
          i18n: {
            es: { name: 'Eliminar macro', description: 'Elimina una macro grabada' },
            en: { name: 'Delete macro', description: 'Delete a recorded macro' },
          },
          icon: 'Trash2',
          schema: {
            type: 'object',
            properties: { macroId: macroIdSchema },
            required: ['macroId'],
          },
        },
      ],
    };
  }

  public getActionHandlers(): Map<string, ActionHandler> {
    const handlers = new Map<string, ActionHandler>();
    handlers.set('record-start', (p) => this.recordStart(p));
    handlers.set('record-stop', (p) => this.recordStop(p));
    handlers.set('record-event', (p) => this.recordEvent(p));
    handlers.set('play', (p, c) => this.play(p, c));
    handlers.set('stop', () => this.stopPlayback());
    handlers.set('list', () => this.listState());
    handlers.set('rename', (p) => this.renameMacro(p));
    handlers.set('delete', (p) => this.deleteMacro(p));
    return handlers;
  }

  private caps() {
    return describeInputMacroCapabilities(process.platform);
  }

  private async recordStart(params: any): Promise<any> {
    const caps = this.caps();
    if (!caps.canRecord) throw new Error(caps.recordHint || 'Recording is not supported on this OS.');
    const status = this.library.startRecording(String(params?.name ?? ''), this.deps.now());
    this.context.log('info', `Input-macro recording started ("${status.name}")`);
    broadcast('input-macro.recording-started', { name: status.name, startedAt: status.startedAt });
    return { recording: true, name: status.name, startedAt: status.startedAt, eventCount: 0 };
  }

  private async recordEvent(params: any): Promise<any> {
    const ok = this.library.inject(params?.event, this.deps.now());
    if (!ok) {
      const status = this.library.status(this.deps.now());
      if (!status.recording) throw new Error('No recording in progress');
      return { recorded: false, eventCount: status.eventCount };
    }
    return { recorded: true, eventCount: this.library.status(this.deps.now()).eventCount };
  }

  private async recordStop(params: any): Promise<any> {
    const name = String(params?.name ?? '').trim();
    const macro = this.library.stopRecording(name || undefined, this.deps.now());
    this.context.log('info', `Input-macro recording stopped ("${macro.name}", ${macro.events.length} events)`);
    const summary = this.summarize(macro);
    broadcast('input-macro.recording-stopped', { macro: summary });
    return {
      macro: summary,
      warning: macro.events.length === 0
        ? 'No input events were captured. On Windows/Linux the launcher hook must be running; on macOS grant the Accessibility permission.'
        : null,
    };
  }

  private summarize(macro: { id: string; name: string; createdAt: number; updatedAt: number; durationMs: number; events: unknown[] }) {
    return {
      id: macro.id,
      name: macro.name,
      createdAt: macro.createdAt,
      updatedAt: macro.updatedAt,
      durationMs: macro.durationMs,
      eventCount: macro.events.length,
    };
  }

  private async listState(): Promise<any> {
    const caps = this.caps();
    // Refresh the replay hint in the background (cached, best-effort).
    void this.refreshProbe();
    return {
      macros: this.library.list().map((m) => this.summarize(m)),
      recording: this.library.status(this.deps.now()),
      playing: this.playback ? { macroId: this.playback.macroId } : null,
      capabilities: caps,
    };
  }

  private async refreshProbe(): Promise<void> {
    const now = this.deps.now();
    if (this.probeCache && now - this.probeCache.at < PROBE_CACHE_MS) return;
    this.probeCache = { at: now, platform: process.platform };
    try {
      await probeInputMacroCapabilities(process.platform, defaultBinaryProbe, 1200);
    } catch {
      // Probing never fails listing.
    }
  }

  private async renameMacro(params: any): Promise<any> {
    const macroId = String(params?.macroId ?? '').trim();
    if (!macroId) throw new Error('macroId is required');
    const name = String(params?.name ?? '').trim();
    if (!name) throw new Error('name is required');
    const macro = this.library.rename(macroId, name);
    return { macro: this.summarize(macro) };
  }

  private async deleteMacro(params: any): Promise<any> {
    const macroId = String(params?.macroId ?? '').trim();
    if (!macroId) throw new Error('macroId is required');
    this.stopPlaybackInternal();
    const removed = this.library.remove(macroId);
    if (!removed) throw new Error(`Macro not found: ${macroId}`);
    return { deleted: true, macroId };
  }

  private stopPlaybackInternal(): boolean {
    if (!this.playback) return false;
    try {
      this.playback.controller.abort();
    } catch {
      // Aborting is best-effort.
    }
    this.playback = null;
    return true;
  }

  private async stopPlayback(): Promise<any> {
    const stopped = this.stopPlaybackInternal();
    broadcast('input-macro.playback-stopped', { stopped });
    return { stopped };
  }

  private player(): MacroEventPlayer {
    if (this.deps.player) return this.deps.player;
    return new OsMacroEventPlayer();
  }

  private async play(params: any, _context: any): Promise<any> {
    const parsed: NormalizedPlayParams = normalizePlayParams(params ?? {});
    const caps = this.caps();
    if (!caps.canPlay) throw new Error(caps.playHint || 'Replay is not supported on this OS.');
    const macro = this.library.get(parsed.macroId);
    if (!macro) throw new Error(`Macro not found: ${parsed.macroId}`);
    if (macro.events.length === 0) throw new Error(`Macro "${macro.name}" has no events to replay`);
    if (this.playback) this.stopPlaybackInternal();

    const controller = new AbortController();
    this.playback = { controller, macroId: macro.id };
    const signal = controller.signal;
    const plan = buildPlaybackPlan(macro, parsed.speed, parsed.repetitions);
    const startedAt = this.deps.now();
    const sink = this.player();
    let played = 0;
    let stopped = false;
    broadcast('input-macro.playback-started', {
      macroId: macro.id,
      speed: parsed.speed,
      repetitions: parsed.repetitions,
      estimatedMs: Math.round(estimatePassMs(macro, parsed.speed) * parsed.repetitions),
    });
    try {
      for (const step of plan) {
        if (signal.aborted) {
          stopped = true;
          break;
        }
        if (step.waitMs > 0) {
          try {
            await abortableSleep(step.waitMs, signal);
          } catch {
            stopped = true;
            break;
          }
        }
        if (signal.aborted) {
          stopped = true;
          break;
        }
        try {
          await withTimeout(sink.playEvent(step.event), EVENT_TIMEOUT_MS, 'Replay event');
          played++;
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause);
          if (/stopped/i.test(message)) {
            stopped = true;
            break;
          }
          throw new Error(`Replay failed at event ${played + 1}/${plan.length}: ${message}`);
        }
      }
    } finally {
      if (this.playback?.controller === controller) this.playback = null;
    }
    const elapsedMs = Math.max(0, this.deps.now() - startedAt);
    this.context.log('info', `Input-macro replay ${stopped ? 'stopped' : 'finished'} ("${macro.name}", ${played}/${plan.length} events)`);
    broadcast('input-macro.playback-finished', { macroId: macro.id, played, total: plan.length, stopped });
    return {
      macroId: macro.id,
      speed: parsed.speed,
      repetitions: parsed.repetitions,
      outputId: parsed.outputId,
      playedEvents: played,
      totalEvents: plan.length,
      elapsedMs,
      stopped,
    };
  }

  public dispose(): void {
    this.stopPlaybackInternal();
    this.library.cancelRecording();
  }
}

/** Default binary prober: `command -v` / `where`, bounded, never throws. */
async function defaultBinaryProbe(binary: string): Promise<void> {
  const probeCmd =
    process.platform === 'win32' ? ['where', binary] : ['sh', '-c', `command -v ${binary}`];
  await runCmd(probeCmd, 1200);
}
