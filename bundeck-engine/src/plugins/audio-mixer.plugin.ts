/**
 * Native Audio Mixer Plugin
 * Volumen por aplicación, cambio de salida, silencio de micro y niveles.
 * Windows (nircmd / AudioDeviceCmdlets), Linux (pactl) y macOS (osascript).
 * Degrada con errores amigables en español si la herramienta no existe.
 */

import { runCommand, isCommandNotFound, missingToolError } from './sysrun'
import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const NIRCMD_HINT = 'Instala nircmd.exe de NirSoft (https://www.nirsoft.net/utils/nircmd.html) y ponlo en el PATH.'
const PACTL_HINT = 'Instala PipeWire/PulseAudio (pactl) con tu gestor de paquetes, ej. "sudo apt install pulseaudio-utils".'
const AUDIODEV_HINT = 'Instala el módulo AudioDeviceCmdlets en PowerShell (Install-Module -Name AudioDeviceCmdlets).'

/**
 * Audio focus-lock (per-window volume, e.g. LoL mixer use-case).
 *
 * A "focus" is a pinned app name (+ window title) stored in the plugin
 * settings (`focus.app` / `focus.title`, same pattern as `micPrev`), so it
 * survives daemon restarts. Actions address it with
 * `target: 'locked'`; `target: 'focused-now'` resolves the foreground window
 * on every press without touching the stored lock; `target: 'custom'` uses
 * the explicit `app` field; omitting both `target` and `app` keeps the
 * legacy behaviour (master volume). `target: 'locked'` with no stored lock
 * — or a lock whose session is gone — throws a descriptive error (never a
 * silent fallback to master); the stale lock is cleared so the next press
 * starts clean (auto-expire).
 */

export const FOCUS_APP_KEY = 'focus.app'
export const FOCUS_TITLE_KEY = 'focus.title'
/**
 * Lock revision (`<epochMs>-<random>`): written by every `focus-lock` and
 * checked across awaits before any expiry or shared-state publication, so a
 * stale operation can never delete or republish a newer lock (not even a
 * relock of the same app).
 */
export const FOCUS_REV_KEY = 'focus.rev'

export type VolumeTarget = 'master' | 'locked' | 'focused-now' | 'custom'
export const VOLUME_TARGETS: VolumeTarget[] = ['master', 'locked', 'focused-now', 'custom']

export type RunFn = (
    cmd: string[],
    opts?: { timeoutMs?: number; env?: Record<string, string> },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

/** `pactl` output is localized (e.g. Spanish PulseAudio); force C locale. */
export function pactlEnv(): Record<string, string> {
    return { LC_ALL: 'C' }
}

/** One parsed `pactl list sink-inputs` entry (single authoritative listing). */
export interface SinkEntry {
    idx: string
    app: string
    title: string
    volume: number | null
    muted: boolean | null
}

/**
 * Parse `pactl list sink-inputs` (C locale) into entries. The block header
 * (`Sink Input #N`) is matched by `#N` so localized labels cannot hide
 * inputs; property keys are never translated. Volume/mute are read from the
 * same block only — never mixed across inputs.
 */
export function parseSinkInputs(stdout: string): SinkEntry[] {
    const entries: SinkEntry[] = []
    let cur: { idx: string; binary: string; name: string; media: string; vol: string | null; mute: string | null } | null = null
    const flush = () => {
        if (!cur) return
        const app = (cur.binary || cur.name).trim()
        if (cur.idx && app) {
            const vn = cur.vol !== null ? Number(cur.vol) : NaN
            entries.push({
                idx: cur.idx,
                app: exeBaseName(app),
                title: cur.media.trim(),
                volume: Number.isFinite(vn) ? Math.min(100, Math.max(0, Math.round(vn))) : null,
                muted: cur.mute !== null ? /yes/i.test(cur.mute) : null,
            })
        }
        cur = null
    }
    for (const line of stdout.split('\n')) {
        const idMatch = line.match(/#(\d+)\s*$/)
        if (idMatch && !line.includes('=')) {
            flush()
            cur = { idx: idMatch[1], binary: '', name: '', media: '', vol: null, mute: null }
            continue
        }
        if (!cur) continue
        const binary = line.match(/^\s*application\.process\.binary\s*=\s*"([^"]*)"/)
        if (binary) cur.binary = binary[1]
        const name = line.match(/^\s*application\.name\s*=\s*"([^"]*)"/)
        if (name) cur.name = name[1]
        const media = line.match(/^\s*media\.name\s*=\s*"([^"]*)"/)
        if (media) cur.media = media[1]
        if (cur.vol === null) {
            const pct = line.match(/(\d+)%/)
            if (pct && /volume/i.test(line)) cur.vol = pct[1]
        }
        if (cur.mute === null) {
            const mm = line.match(/mute\s*:\s*(\S+)/i)
            if (mm) cur.mute = mm[1]
        }
    }
    flush()
    return entries
}

/** Single authoritative `pactl list sink-inputs` query (C locale). Throws on failure. */
export async function listSinkEntries(run: RunFn): Promise<SinkEntry[]> {
    const r = await run(['pactl', 'list', 'sink-inputs'], { env: pactlEnv() })
    if (r.exitCode !== 0) throw new Error(`pactl exit ${r.exitCode}`)
    return parseSinkInputs(r.stdout)
}

/**
 * Find the entry for an app: exact match first (exe-tolerant,
 * case-insensitive), legacy substring fallback second. Resolved targets
 * (locked/focused-now) must use `{ exactOnly: true }` so `game-helper`
 * can never stand in for `game`; the explicit `custom` app keeps the
 * legacy fallback for backward compatibility.
 */
export function findSinkEntry(entries: SinkEntry[], app: string, opts?: { exactOnly?: boolean }): SinkEntry | null {
    const exact = entries.find((e) => focusMatchesSession(app, e.app))
    if (exact) return exact
    if (opts?.exactOnly) return null
    const needle = String(app ?? '').trim().toLowerCase()
    if (!needle) return null
    return entries.find((e) => e.app.toLowerCase().includes(needle) || (e.title ?? '').toLowerCase().includes(needle)) ?? null
}

export interface ForegroundWindow {
    /** Process exe / binary name (e.g. `spotify.exe`, `firefox`). */
    app: string
    /** Foreground window title (may be empty). */
    title: string
    /** Raw process name (Windows: without extension). */
    processName: string
    /** Full executable path (may be empty on Linux/macOS). */
    exePath: string
}

export interface ListedAudioApp {
    /** Session/process name used by `app` (e.g. `spotify.exe`). */
    app: string
    /** Human title (window title / media name, may be empty). */
    title?: string
    /** Sink-input id on Linux (may be empty elsewhere). */
    id?: string
}

/** Stored focus (`getSetting` namespace of the plugin context). */
export function readStoredFocus(getSetting?: (key: string) => string | null): { app: string; title: string; rev: string } | null {
    try {
        const app = (getSetting?.(FOCUS_APP_KEY) ?? '').trim()
        if (!app) return null
        return { app, title: (getSetting?.(FOCUS_TITLE_KEY) ?? '').trim(), rev: (getSetting?.(FOCUS_REV_KEY) ?? '').trim() }
    } catch {
        return null
    }
}

/** New lock revision (epoch + random: unique even within the same ms). */
export function newFocusRev(): string {
    return `${Date.now()}-${Math.floor(Math.random() * 1e9)}`
}

/** Validate the `target` enum (throws on unknown values). */
export function normalizeTarget(params: any): VolumeTarget | null {
    const t = params?.target
    if (t === undefined || t === null || String(t).trim() === '') return null
    if ((VOLUME_TARGETS as string[]).includes(String(t))) return String(t) as VolumeTarget
    throw new Error(`Invalid "target": "${t}". Use one of: master, locked, focused-now, custom.`)
}

export interface ResolvedVolumeTarget {
    kind: 'master' | 'per-app'
    /** Effective app name (null for master and for unresolved focused-now). */
    app: string | null
    target: VolumeTarget
}

/**
 * Synchronous half of target resolution (no OS reads): master / custom /
 * locked / legacy. `focused-now` resolves to `{ app: null }` and the caller
 * fills it with `readForegroundWindow`. Throws descriptive errors for
 * `custom` without `app` and for `locked` without a stored lock (no silent
 * fallback to master, by decision).
 */
export function resolveVolumeTarget(params: any, storedFocusApp: string | null): ResolvedVolumeTarget {
    const target = normalizeTarget(params)
    const rawApp = typeof params?.app === 'string' ? params.app.trim() : ''
    if (!target) {
        // Backward compat: empty app = master; explicit app = that app.
        if (!rawApp) return { kind: 'master', app: null, target: 'master' }
        return { kind: 'per-app', app: rawApp, target: 'custom' }
    }
    if (target === 'master') return { kind: 'master', app: null, target }
    if (target === 'custom') {
        if (!rawApp) {
            throw new Error('Target "custom" needs an "app" process name (e.g. "spotify.exe"). For the game in the foreground use "focused-now"; for a pinned game lock it first with focus-lock and use "locked".')
        }
        return { kind: 'per-app', app: rawApp, target }
    }
    if (target === 'locked') {
        const stored = (storedFocusApp ?? '').trim()
        if (!stored) {
            throw new Error('No audio focus is locked. Press focus-lock first (optionally while the game window is in the foreground) and then use target "locked".')
        }
        return { kind: 'per-app', app: stored, target }
    }
    // focused-now: the caller resolves the foreground window.
    return { kind: 'per-app', app: null, target }
}

/** Executable basename (`C:\...\foo.exe` → `foo.exe`). */
export function exeBaseName(p: string): string {
    const s = String(p ?? '').trim()
    if (!s) return ''
    return s.split(/[\\/]/).pop() ?? s
}

/**
 * Read the foreground window (app exe + title).
 * - Windows: GetForegroundWindow + process exe/title via PowerShell.
 * - Linux: xdotool (X11). On Wayland active-window reads are restricted by
 *   design: throws a clear error telling the user to lock the app manually.
 * - macOS: frontmost process via osascript (title best-effort).
 */
export async function readForegroundWindow(platform: string, run: RunFn): Promise<ForegroundWindow> {
    if (platform === 'win32') {
        const script = [
            '$code = @"',
            'using System;',
            'using System.Runtime.InteropServices;',
            'using System.Text;',
            'public class BdFg {',
            ' [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
            ' [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);',
            ' [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
            '}',
            '"@',
            'Add-Type -TypeDefinition $code -Language CSharp',
            '$h = [BdFg]::GetForegroundWindow()',
            'if ($h -eq [IntPtr]::Zero) { throw "no foreground window" }',
            '$fgPid = 0; [void][BdFg]::GetWindowThreadProcessId($h, [ref]$fgPid)',
            '$p = Get-Process -Id $fgPid -ErrorAction Stop',
            '$sb = New-Object System.Text.StringBuilder 512',
            '[void][BdFg]::GetWindowText($h, $sb, $sb.Capacity)',
            '@{ pid = $fgPid; name = $p.Name; path = $p.Path; title = $sb.ToString() } | ConvertTo-Json -Compress',
        ].join('\n')
        const r = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30000 })
        if (r.exitCode !== 0) {
            throw new Error(`Could not detect the foreground window (PowerShell exit ${r.exitCode}). Pass "app" explicitly (e.g. "spotify.exe").`)
        }
        const line = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.startsWith('{'))
        if (!line) throw new Error('Could not detect the foreground window (unexpected PowerShell output). Pass "app" explicitly.')
        let info: any = null
        try { info = JSON.parse(line) } catch {
            throw new Error('Could not detect the foreground window (unparseable PowerShell output). Pass "app" explicitly.')
        }
        const exePath = String(info?.path ?? '')
        const name = String(info?.name ?? '')
        const app = exeBaseName(exePath) || (name ? `${name}.exe` : '')
        if (!app) throw new Error('Could not detect the foreground window (empty process name). Pass "app" explicitly.')
        return { app, title: String(info?.title ?? ''), processName: name, exePath }
    }
    if (platform === 'linux') {
        const has = await run(['which', 'xdotool']).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }))
        if (has.exitCode !== 0) {
            throw new Error('Foreground detection needs xdotool on X11 ("sudo apt install xdotool"). On Wayland active-window reads are restricted by design: lock the app manually with focus-lock { app: "name" }.')
        }
        const pidR = await run(['xdotool', 'getactivewindow', 'getwindowpid']).catch(() => null)
        const pid = Number((pidR?.stdout ?? '').trim())
        if (!pidR || pidR.exitCode !== 0 || !Number.isFinite(pid)) {
            throw new Error('Could not detect the foreground window with xdotool (Wayland restricts active-window reads by design). Lock the app manually with focus-lock { app: "name" }.')
        }
        const commR = await run(['ps', '-p', String(pid), '-o', 'comm='])
        const comm = (commR.exitCode === 0 ? commR.stdout.trim().split('\n')[0]?.trim() : '') ?? ''
        let title = ''
        try {
            const tR = await run(['xdotool', 'getactivewindow', 'getwindowname'])
            if (tR.exitCode === 0) title = tR.stdout.trim()
        } catch { /* title is best-effort */ }
        if (!comm) throw new Error('Could not detect the foreground window process. Lock the app manually with focus-lock { app: "name" }.')
        return { app: exeBaseName(comm), title, processName: comm, exePath: '' }
    }
    if (platform === 'darwin') {
        const r = await run(['osascript', '-e', 'tell application "System Events" to get name of first process whose frontmost is true'])
        if (r.exitCode !== 0) throw new Error('Could not detect the foreground app (osascript failed). Pass "app" explicitly.')
        const name = r.stdout.trim()
        if (!name) throw new Error('Could not detect the foreground app (empty result). Pass "app" explicitly.')
        let title = ''
        try {
            const tR = await run(['osascript', '-e', 'tell application "System Events" to get name of front window of (first process whose frontmost is true)'])
            if (tR.exitCode === 0) title = tR.stdout.trim()
        } catch { /* best-effort */ }
        return { app: name, title, processName: name, exePath: '' }
    }
    throw new Error(`Foreground detection is not supported on ${platform}. Pass "app" explicitly.`)
}

/** Case-insensitive focus match against a listed session app name. */
export function focusMatchesSession(focusApp: string, sessionApp: string): boolean {
    const a = String(focusApp ?? '').trim().toLowerCase()
    const b = String(sessionApp ?? '').trim().toLowerCase()
    if (!a || !b) return false
    if (a === b) return true
    // Windows exe vs bare process name (`spotify` ↔ `spotify.exe`).
    const stripExe = (s: string) => (s.endsWith('.exe') ? s.slice(0, -4) : s)
    return stripExe(a) === stripExe(b)
}

/**
 * List audible (or candidate) audio sessions for the picker (`list-apps`,
 * also the `optionsFrom` source of the `app` field).
 * - Linux: real audible sessions via `pactl list sink-inputs`.
 * - Windows: windowed processes as candidates (no built-in tool lists
 *   audible-only sessions; `app` matching still works with nircmd).
 * - macOS: unsupported for per-app audio (empty list + hint, never throws
 *   so the picker can show the hint instead of failing).
 */
export async function listAudioApps(
    platform: string,
    run: RunFn,
    q?: string,
): Promise<{ apps: ListedAudioApp[]; hint?: string; unsupported?: boolean }> {
    const needle = String(q ?? '').trim().toLowerCase()
    const matches = (app: string, title?: string): boolean => {
        if (!needle) return true
        return app.toLowerCase().includes(needle) || (title ?? '').toLowerCase().includes(needle)
    }
    if (platform === 'linux') {
        let entries: SinkEntry[]
        try {
            entries = await listSinkEntries(run)
        } catch {
            const { missingToolError } = await import('./sysrun')
            throw missingToolError('pactl', PACTL_HINT)
        }
        const apps: ListedAudioApp[] = []
        for (const e of entries) apps.push({ app: e.app, title: e.title, id: e.idx })
        const seen = new Set<string>()
        const deduped = apps.filter((a) => {
            const k = a.app.toLowerCase()
            if (seen.has(k)) return false
            seen.add(k)
            return matches(a.app, a.title)
        })
        return { apps: deduped }
    }
    if (platform === 'win32') {
        const script = 'Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object Name, MainWindowTitle, Path | ConvertTo-Json -Compress'
        const r = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30000 })
        if (r.exitCode !== 0) {
            throw new Error(`Could not list audio sessions (PowerShell exit ${r.exitCode}). Type the "app" process name manually (e.g. "spotify.exe").`)
        }
        let raw: any = null
        try {
            const line = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s.startsWith('{') || s.startsWith('['))
            raw = line ? JSON.parse(line) : []
        } catch {
            raw = []
        }
        const list = Array.isArray(raw) ? raw : [raw]
        const seen = new Set<string>()
        const apps: ListedAudioApp[] = []
        for (const p of list) {
            const name = String(p?.Name ?? p?.name ?? '').trim()
            if (!name) continue
            const app = exeBaseName(String(p?.Path ?? p?.path ?? '').trim()) || `${name}.exe`
            const k = app.toLowerCase()
            if (seen.has(k)) continue
            seen.add(k)
            const title = String(p?.MainWindowTitle ?? '').trim()
            if (!matches(app, title)) continue
            apps.push({ app, title })
        }
        return {
            apps,
            hint: 'Windows has no built-in audible-only session list: showing windowed processes as candidates (matching still applies to per-app volume).',
        }
    }
    if (platform === 'darwin') {
        return { apps: [], unsupported: true, hint: 'macOS does not expose per-app audio sessions; per-app volume is not supported by the system. Use the master volume.' }
    }
    return { apps: [], hint: `Audio session listing is not supported on ${platform}. Type the "app" process name manually.` }
}

/**
 * Read a per-app level where the OS exposes it (same "where readable"
 * rule as the audio watcher: Linux via pactl; Windows/macOS unreadable).
 * Returns nulls when unreadable — never throws for missing tools (the
 * caller decides whether that is an error or a hint).
 */
export async function readPerAppLevel(
    platform: string,
    app: string,
    run: RunFn,
    sinkInputFor?: (app: string) => Promise<string>,
): Promise<{ volume: number | null; muted: boolean | null }> {
    if (platform !== 'linux') return { volume: null, muted: null }
    try {
        const idx = sinkInputFor ? await sinkInputFor(app) : null
        if (idx == null) return { volume: null, muted: null }
        let volume: number | null = null
        let muted: boolean | null = null
        try {
            const v = await run(['pactl', 'get-sink-input-volume', idx], { env: pactlEnv() })
            if (v.exitCode === 0) {
                const pct = v.stdout.match(/(\d+)%/)?.[1]
                if (pct !== undefined) {
                    const n = Number(pct)
                    if (Number.isFinite(n)) volume = Math.min(100, Math.max(0, Math.round(n)))
                }
            }
        } catch { /* older pactl without the getter */ }
        try {
            const m = await run(['pactl', 'get-sink-input-mute', idx], { env: pactlEnv() })
            if (m.exitCode === 0) muted = /yes/i.test(m.stdout)
        } catch { /* ignore */ }
        if (volume == null || muted == null) {
            // Fallback: the resolved input's own block from a single fresh
            // listing — never values from a different input.
            try {
                const entry = (await listSinkEntries(run)).find((e) => e.idx === idx) ?? null
                if (entry) {
                    if (volume == null) volume = entry.volume
                    if (muted == null) muted = entry.muted
                }
            } catch { /* best-effort: keep what the getters returned */ }
        }
        return { volume, muted }
    } catch {
        // No audible session for the app (it may be closed): unreadable.
        return { volume: null, muted: null }
    }
}

export class AudioMixerPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Punto de inyección para tests (por defecto runCommand real). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000, ...opts })
    }

    public getManifest() {
        return {
            id: 'audio-mixer',
            name: 'Mezclador de audio',
            version: '1.2.0',
            description: 'Volumen por aplicación, dispositivo de salida, silencio de micro, niveles y focus-lock',
            i18n: { es: { name: 'Mezclador de audio', description: 'Volumen por aplicación, dispositivo de salida, silencio de micro, niveles y focus-lock', instructions: 'Control de audio del sistema.\n\n· Windows: el volumen maestro funciona sin dependencias; el volumen por app necesita nircmd.exe en el PATH (listar/salidas usa AudioDeviceCmdlets).\n· Linux: necesita pactl (PipeWire/PulseAudio).\n· macOS: soporta volumen maestro y micro con osascript; el volumen por app y el cambio de salida no están soportados por el sistema.\n· Focus-lock: fija una app (p. ej. el juego) y controla su volumen con target "locked"; "focused-now" usa la ventana activa sin fijar nada.' }, en: { name: 'Audio mixer', description: 'Per-app volume, output device, mic mute, levels and audio focus-lock', instructions: 'System audio control.\n\n· Windows: master volume works with no dependencies; per-app volume needs nircmd.exe on the PATH (list/outputs use AudioDeviceCmdlets).\n· Linux: needs pactl (PipeWire/PulseAudio).\n· macOS: supports master volume and mic via osascript; per-app volume and output switching are not supported by the system.\n· Focus-lock: pin an app (e.g. the game) and drive its volume with target "locked"; "focused-now" uses the active window without pinning anything.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'system',
            permissions: ['system'],
            instructions:
                'Control de audio del sistema.\n\n' +
                '· Windows: el volumen maestro funciona sin dependencias; el volumen por app necesita nircmd.exe en el PATH (listar/salidas usa AudioDeviceCmdlets).\n' +
                '· Linux: necesita pactl (PipeWire/PulseAudio).\n' +
                '· macOS: soporta volumen maestro y micro con osascript; el volumen por app y el cambio de salida no están soportados por el sistema.',
            actions: [
                {
                    id: 'app-volume',
                    name: 'Volumen de app',
                    description: 'Fija el volumen (0-100) o el silencio de una aplicación (o del maestro si se omite)',
                    i18n: { es: { name: 'Volumen de app', description: 'Fija el volumen (0-100) o el silencio de una aplicación (o del maestro si se omite)' }, en: { name: 'App volume', description: 'Set the volume (0-100) or mute of an app (or master if omitted)' } },
                    icon: 'SlidersHorizontal',
                    variables: [
                        { name: 'multimediaMuted', type: 'bool', label: 'Silenciado', i18n: { es: { label: 'Silenciado' }, en: { label: 'Muted' } } },
                        { name: 'multimediaVolume', type: 'numeric', label: 'Volumen maestro', i18n: { es: { label: 'Volumen maestro' }, en: { label: 'Master volume' } } },
                        { name: 'audioFocusApp', type: 'text', label: 'Focus app', i18n: { es: { label: 'App con focus' }, en: { label: 'Focus app' } } },
                        { name: 'audioFocusTitle', type: 'text', label: 'Focus title', i18n: { es: { label: 'Título con focus' }, en: { label: 'Focus title' } } },
                        { name: 'audioFocusLocked', type: 'bool', label: 'Focus locked', i18n: { es: { label: 'Focus fijado' }, en: { label: 'Focus locked' } } },
                        { name: 'audioFocusVolume', type: 'numeric', label: 'Focus volume', i18n: { es: { label: 'Volumen con focus' }, en: { label: 'Focus volume' } } },
                        { name: 'audioFocusMuted', type: 'bool', label: 'Focus muted', i18n: { es: { label: 'Focus silenciado' }, en: { label: 'Focus muted' } } },
                    ],
                    optionsFrom: { field: 'app', sourceAction: 'list-apps', cacheMs: 15000, forwardParams: ['q'] },
                    schema: {
                        type: 'object',
                        properties: {
                            target: {
                                type: 'string',
                                title: 'Target',
                                description: 'Master output, locked focus app, foreground window, or a custom app (empty = master, or the app field for backward compat).',
                                enum: ['master', 'locked', 'focused-now', 'custom'],
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'master', label: 'Master' },
                                        { value: 'locked', label: 'Locked focus' },
                                        { value: 'focused-now', label: 'Foreground window' },
                                        { value: 'custom', label: 'Custom app' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Destino', 'description': 'Salida maestra, app con focus fijado, ventana activa o app personalizada (vacío = maestro, o el campo app por compatibilidad).', 'options': { 'master': 'Maestro', 'locked': 'Focus fijado', 'focused-now': 'Ventana activa', 'custom': 'App personalizada' } }, en: { 'title': 'Target', 'description': 'Master output, locked focus app, foreground window, or a custom app (empty = master, or the app field for backward compat).', 'options': { 'master': 'Master', 'locked': 'Locked focus', 'focused-now': 'Foreground window', 'custom': 'Custom app' } } },},
                            app: {
                                type: 'string',
                                title: 'Aplicación',
                                description: 'Nombre del proceso (ej. spotify.exe, firefox). Solo se usa con target "custom" (vacío = volumen maestro por compatibilidad).',
                                visibleWhen: { field: 'target', values: ['custom'] },
                                ui: { component: 'input', type: 'text', placeholder: 'spotify.exe' }
                            ,
                                i18n: { es: { 'title': 'Aplicación', 'description': 'Nombre del proceso (ej. spotify.exe, firefox). Solo se usa con target "custom" (vacío = volumen maestro por compatibilidad).', 'placeholder': 'spotify.exe' }, en: { 'title': 'Application', 'description': 'Process name (e.g. spotify.exe, firefox). Only used with target "custom" (empty = master volume for backward compat).', 'placeholder': 'spotify.exe' } },},
                            volume: {
                                type: 'number',
                                title: 'Volumen (0-100)',
                                description: 'Nivel de volumen deseado',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'input', type: 'number', min: 0, max: 100, placeholder: '50' }
                            ,
                                i18n: { es: { 'title': 'Volumen (0-100)', 'description': 'Nivel de volumen deseado', 'placeholder': '50' }, en: { 'title': 'Volume (0-100)', 'description': 'Desired volume level', 'placeholder': '50' } },},
                            mute: {
                                type: 'string',
                                title: 'Silencio',
                                description: 'true silencia, false reactiva, toggle alterna. Si se omite no se toca el silencio.',
                                enum: ['true', 'false', 'toggle'],
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'true', label: 'Silenciar' },
                                        { value: 'false', label: 'Reactivar' },
                                        { value: 'toggle', label: 'Alternar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Silencio', 'description': 'true silencia, false reactiva, toggle alterna. Si se omite no se toca el silencio.', 'options': { 'true': 'Silenciar', 'false': 'Reactivar', 'toggle': 'Alternar' } }, en: { 'title': 'Mute', 'description': 'true mutes, false unmutes, toggle switches. If omitted mute is untouched.', 'options': { 'true': 'Mute', 'false': 'Unmute', 'toggle': 'Toggle' } } },}
                        }
                    }
                },
                {
                    id: 'focus-lock',
                    name: 'Fijar focus de audio',
                    description: 'Fija la app con focus de audio (la ventana activa si se omite) para controlarla con target "locked"',
                    i18n: { es: { name: 'Fijar focus de audio', description: 'Fija la app con focus de audio (la ventana activa si se omite) para controlarla con target "locked"' }, en: { name: 'Lock audio focus', description: 'Pin the audio focus app (the active window when omitted) to drive it with target "locked"' } },
                    icon: 'Crosshair',
                    variables: [
                        { name: 'audioFocusApp', type: 'text', label: 'Focus app', i18n: { es: { label: 'App con focus' }, en: { label: 'Focus app' } } },
                        { name: 'audioFocusTitle', type: 'text', label: 'Focus title', i18n: { es: { label: 'Título con focus' }, en: { label: 'Focus title' } } },
                        { name: 'audioFocusLocked', type: 'bool', label: 'Focus locked', i18n: { es: { label: 'Focus fijado' }, en: { label: 'Focus locked' } } },
                        { name: 'audioFocusVolume', type: 'numeric', label: 'Focus volume', i18n: { es: { label: 'Volumen con focus' }, en: { label: 'Focus volume' } } },
                        { name: 'audioFocusMuted', type: 'bool', label: 'Focus muted', i18n: { es: { label: 'Focus silenciado' }, en: { label: 'Focus muted' } } },
                    ],
                    optionsFrom: { field: 'app', sourceAction: 'list-apps', cacheMs: 15000, forwardParams: ['q'] },
                    schema: {
                        type: 'object',
                        properties: {
                            app: {
                                type: 'string',
                                title: 'Aplicación',
                                description: 'Nombre del proceso a fijar (ej. spotify.exe). Si se omite, se usa la ventana activa.',
                                ui: { component: 'input', type: 'text', placeholder: '(vacío = ventana activa)' }
                            ,
                                i18n: { es: { 'title': 'Aplicación', 'description': 'Nombre del proceso a fijar (ej. spotify.exe). Si se omite, se usa la ventana activa.', 'placeholder': '(vacío = ventana activa)' }, en: { 'title': 'Application', 'description': 'Process name to pin (e.g. spotify.exe). When omitted, the active window is used.', 'placeholder': '(empty = active window)' } },},
                            title: {
                                type: 'string',
                                title: 'Título',
                                description: 'Título de ventana opcional (solo informativo, se guarda con el focus).',
                                ui: { component: 'input', type: 'text', placeholder: '(opcional)' }
                            ,
                                i18n: { es: { 'title': 'Título', 'description': 'Título de ventana opcional (solo informativo, se guarda con el focus).', 'placeholder': '(opcional)' }, en: { 'title': 'Title', 'description': 'Optional window title (informational only, stored with the focus).', 'placeholder': '(optional)' } },}
                        }
                    }
                },
                {
                    id: 'focus-unlock',
                    name: 'Liberar focus de audio',
                    description: 'Libera la app con focus fijado (con toggle: fija si no hay ninguno)',
                    i18n: { es: { name: 'Liberar focus de audio', description: 'Libera la app con focus fijado (con toggle: fija si no hay ninguno)' }, en: { name: 'Unlock audio focus', description: 'Release the pinned focus app (with toggle: pin one when none is locked)' } },
                    icon: 'Crosshair',
                    variables: [
                        { name: 'audioFocusApp', type: 'text', label: 'Focus app', i18n: { es: { label: 'App con focus' }, en: { label: 'Focus app' } } },
                        { name: 'audioFocusTitle', type: 'text', label: 'Focus title', i18n: { es: { label: 'Título con focus' }, en: { label: 'Focus title' } } },
                        { name: 'audioFocusLocked', type: 'bool', label: 'Focus locked', i18n: { es: { label: 'Focus fijado' }, en: { label: 'Focus locked' } } },
                        { name: 'audioFocusVolume', type: 'numeric', label: 'Focus volume', i18n: { es: { label: 'Volumen con focus' }, en: { label: 'Focus volume' } } },
                        { name: 'audioFocusMuted', type: 'bool', label: 'Focus muted', i18n: { es: { label: 'Focus silenciado' }, en: { label: 'Focus muted' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            toggle: {
                                type: 'boolean',
                                title: 'Alternar',
                                description: 'Si no hay focus fijado, fija la ventana activa (o "app") en vez de no hacer nada.',
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Alternar', 'description': 'Si no hay focus fijado, fija la ventana activa (o "app") en vez de no hacer nada.' }, en: { 'title': 'Toggle', 'description': 'When no focus is locked, pin the active window (or "app") instead of doing nothing.' } },},
                            app: {
                                type: 'string',
                                title: 'Aplicación',
                                description: 'Solo con "alternar": proceso a fijar cuando no hay ninguno (vacío = ventana activa).',
                                ui: { component: 'input', type: 'text', placeholder: '(vacío = ventana activa)' }
                            ,
                                i18n: { es: { 'title': 'Aplicación', 'description': 'Solo con "alternar": proceso a fijar cuando no hay ninguno (vacío = ventana activa).', 'placeholder': '(vacío = ventana activa)' }, en: { 'title': 'Application', 'description': 'Only with "toggle": process to pin when none is locked (empty = active window).', 'placeholder': '(empty = active window)' } },}
                        }
                    }
                },
                {
                    id: 'list-apps',
                    name: 'Listar apps con audio',
                    description: 'Lista las sesiones con audio audible (selector del campo app)',
                    i18n: { es: { name: 'Listar apps con audio', description: 'Lista las sesiones con audio audible (selector del campo app)' }, en: { name: 'List audio apps', description: 'List audible audio sessions (picker for the app field)' } },
                    icon: 'ListMusic',
                    schema: {
                        type: 'object',
                        properties: {
                            q: {
                                type: 'string',
                                title: 'Filtro',
                                description: 'Filtra por nombre o título (el selector lo envía al escribir).',
                                ui: { component: 'input', type: 'text', placeholder: '(vacío = todas)' }
                            ,
                                i18n: { es: { 'title': 'Filtro', 'description': 'Filtra por nombre o título (el selector lo envía al escribir).', 'placeholder': '(vacío = todas)' }, en: { 'title': 'Filter', 'description': 'Filter by name or title (the picker sends it while typing).', 'placeholder': '(empty = all)' } },}
                        }
                    }
                },
                {
                    id: 'output-switch',
                    name: 'Cambiar salida',
                    description: 'Lista los dispositivos de salida o fija el predeterminado',
                    i18n: { es: { name: 'Cambiar salida', description: 'Lista los dispositivos de salida o fija el predeterminado' }, en: { name: 'Switch output', description: 'List output devices or set the default one' } },
                    icon: 'Speaker',
                    surface: 'control',
                    component: 'audio-control',
                    schema: {
                        type: 'object',
                        properties: {
                            device: {
                                type: 'string',
                                title: 'Dispositivo',
                                description: 'Nombre o ID del dispositivo a usar. Si se omite, solo se listan los disponibles.',
                                ui: { component: 'input', type: 'text', placeholder: '(vacío = listar)' }
                            ,
                                i18n: { es: { 'title': 'Dispositivo', 'description': 'Nombre o ID del dispositivo a usar. Si se omite, solo se listan los disponibles.', 'placeholder': '(vacío = listar)' }, en: { 'title': 'Device', 'description': 'Name or ID of the device to use. If omitted, only the available ones are listed.', 'placeholder': '(empty = list)' } },},
                            carouselMs: {
                                type: 'number',
                                title: 'Carrusel (ms)',
                                description: 'En teclas pequeñas rota los dispositivos cada N ms (>0; ausente = 4000; <=0 = desactivado).',
                                minimum: 0,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Carrusel (ms)', 'description': 'En teclas pequeñas rota los dispositivos cada N ms (>0; ausente = 4000; <=0 = desactivado).', 'placeholder': '4000' }, en: { 'title': 'Carousel (ms)', 'description': 'On small keys rotate devices every N ms (>0; missing = 4000; <=0 = disabled).', 'placeholder': '4000' } },}
                        }
                    }
                },
                {
                    id: 'mic-mute',
                    name: 'Silenciar micro',
                    description: 'Silencia, reactiva o alterna el micrófono predeterminado',
                    i18n: { es: { name: 'Silenciar micro', description: 'Silencia, reactiva o alterna el micrófono predeterminado' }, en: { name: 'Mute mic', description: 'Mute, unmute or toggle the default microphone' } },
                    icon: 'MicOff',
                    surface: 'control',
                    component: 'audio-control',
                    variables: [{ name: 'audioMicMuted', type: 'bool', label: 'Micro silenciado', i18n: { es: { label: 'Micro silenciado' }, en: { label: 'Muted mic' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            muted: {
                                type: 'boolean',
                                title: 'Silenciado',
                                description: 'Estado deseado. Si se omite, se alterna.',
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Silenciado', 'description': 'Estado deseado. Si se omite, se alterna.' }, en: { 'title': 'Muted', 'description': 'Desired state. If omitted, it is toggled.' } },}
                        }
                    }
                },
                {
                    id: 'get-levels',
                    name: 'Ver niveles',
                    description: 'Devuelve los niveles actuales (reales si el sistema lo permite)',
                    i18n: { es: { name: 'Ver niveles', description: 'Devuelve los niveles actuales (reales si el sistema lo permite)' }, en: { name: 'View levels', description: 'Return the current levels (real ones when the system allows it)' } },
                    icon: 'Activity',
                    variables: [
                        { name: 'multimediaMuted', type: 'bool', label: 'Silenciado', i18n: { es: { label: 'Silenciado' }, en: { label: 'Muted' } } },
                        { name: 'multimediaVolume', type: 'numeric', label: 'Volumen maestro', i18n: { es: { label: 'Volumen maestro' }, en: { label: 'Master volume' } } },
                        { name: 'audioFocusApp', type: 'text', label: 'Focus app', i18n: { es: { label: 'App con focus' }, en: { label: 'Focus app' } } },
                        { name: 'audioFocusTitle', type: 'text', label: 'Focus title', i18n: { es: { label: 'Título con focus' }, en: { label: 'Focus title' } } },
                        { name: 'audioFocusLocked', type: 'bool', label: 'Focus locked', i18n: { es: { label: 'Focus fijado' }, en: { label: 'Focus locked' } } },
                        { name: 'audioFocusVolume', type: 'numeric', label: 'Focus volume', i18n: { es: { label: 'Volumen con focus' }, en: { label: 'Focus volume' } } },
                        { name: 'audioFocusMuted', type: 'bool', label: 'Focus muted', i18n: { es: { label: 'Focus silenciado' }, en: { label: 'Focus muted' } } },
                    ],
                    optionsFrom: { field: 'app', sourceAction: 'list-apps', cacheMs: 15000, forwardParams: ['q'] },
                    schema: {
                        type: 'object',
                        properties: {
                            target: {
                                type: 'string',
                                title: 'Target',
                                description: 'Master output, locked focus app, foreground window, or a custom app (empty = master).',
                                enum: ['master', 'locked', 'focused-now', 'custom'],
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'master', label: 'Master' },
                                        { value: 'locked', label: 'Locked focus' },
                                        { value: 'focused-now', label: 'Foreground window' },
                                        { value: 'custom', label: 'Custom app' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Destino', 'description': 'Salida maestra, app con focus fijado, ventana activa o app personalizada (vacío = maestro).', 'options': { 'master': 'Maestro', 'locked': 'Focus fijado', 'focused-now': 'Ventana activa', 'custom': 'App personalizada' } }, en: { 'title': 'Target', 'description': 'Master output, locked focus app, foreground window, or a custom app (empty = master).', 'options': { 'master': 'Master', 'locked': 'Locked focus', 'focused-now': 'Foreground window', 'custom': 'Custom app' } } },},
                            app: {
                                type: 'string',
                                title: 'Aplicación',
                                description: 'Nombre del proceso (solo con target "custom").',
                                visibleWhen: { field: 'target', values: ['custom'] },
                                ui: { component: 'input', type: 'text', placeholder: 'spotify.exe' }
                            ,
                                i18n: { es: { 'title': 'Aplicación', 'description': 'Nombre del proceso (solo con target "custom").', 'placeholder': 'spotify.exe' }, en: { 'title': 'Application', 'description': 'Process name (only with target "custom").', 'placeholder': 'spotify.exe' } },}
                        }
                    }
                },
                {
                    id: 'volume-control',
                    name: 'Control de volumen',
                    description: 'Muestra un control de volumen en la tecla (arco en 1×1, sliders al redimensionar). Solo se representa en modo libre; en modo Fija la tecla se ve normal.',
                    i18n: { es: { name: 'Control de volumen', description: 'Muestra un control de volumen en la tecla (arco en 1×1, sliders al redimensionar). Solo se representa en modo libre; en modo Fija la tecla se ve normal.' }, en: { name: 'Volume control', description: 'Show a volume control on the key (arc on 1x1, sliders when resized). Only rendered in free mode; on a Fixed key it looks like a normal key.' } },
                    icon: 'SlidersHorizontal',
                    surface: 'control',
                    component: 'volume-range',
                    variables: [
                        { name: 'multimediaMuted', type: 'bool', label: 'Silenciado', i18n: { es: { label: 'Silenciado' }, en: { label: 'Muted' } } },
                        { name: 'multimediaVolume', type: 'numeric', label: 'Volumen maestro', i18n: { es: { label: 'Volumen maestro' }, en: { label: 'Master volume' } } },
                        { name: 'audioFocusApp', type: 'text', label: 'Focus app', i18n: { es: { label: 'App con focus' }, en: { label: 'Focus app' } } },
                        { name: 'audioFocusTitle', type: 'text', label: 'Focus title', i18n: { es: { label: 'Título con focus' }, en: { label: 'Focus title' } } },
                        { name: 'audioFocusLocked', type: 'bool', label: 'Focus locked', i18n: { es: { label: 'Focus fijado' }, en: { label: 'Focus locked' } } },
                        { name: 'audioFocusVolume', type: 'numeric', label: 'Focus volume', i18n: { es: { label: 'Volumen con focus' }, en: { label: 'Focus volume' } } },
                        { name: 'audioFocusMuted', type: 'bool', label: 'Focus muted', i18n: { es: { label: 'Focus silenciado' }, en: { label: 'Focus muted' } } },
                    ],
                    optionsFrom: { field: 'app', sourceAction: 'list-apps', cacheMs: 15000, forwardParams: ['q'] },
                    schema: {
                        type: 'object',
                        properties: {
                            target: {
                                type: 'string',
                                title: 'Target',
                                description: 'Master output, locked focus app, foreground window, or a custom app (empty = master). The widget follows this target.',
                                enum: ['master', 'locked', 'focused-now', 'custom'],
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'master', label: 'Master' },
                                        { value: 'locked', label: 'Locked focus' },
                                        { value: 'focused-now', label: 'Foreground window' },
                                        { value: 'custom', label: 'Custom app' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Destino', 'description': 'Salida maestra, app con focus fijado, ventana activa o app personalizada (vacío = maestro). El control sigue este destino.', 'options': { 'master': 'Maestro', 'locked': 'Focus fijado', 'focused-now': 'Ventana activa', 'custom': 'App personalizada' } }, en: { 'title': 'Target', 'description': 'Master output, locked focus app, foreground window, or a custom app (empty = master). The widget follows this target.', 'options': { 'master': 'Master', 'locked': 'Locked focus', 'focused-now': 'Foreground window', 'custom': 'Custom app' } } },},
                            app: {
                                type: 'string',
                                title: 'Aplicación',
                                description: 'Nombre del proceso (solo con target "custom").',
                                visibleWhen: { field: 'target', values: ['custom'] },
                                ui: { component: 'input', type: 'text', placeholder: 'spotify.exe' }
                            ,
                                i18n: { es: { 'title': 'Aplicación', 'description': 'Nombre del proceso (solo con target "custom").', 'placeholder': 'spotify.exe' }, en: { 'title': 'Application', 'description': 'Process name (only with target "custom").', 'placeholder': 'spotify.exe' } },}
                        }
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('app-volume', this.executeAppVolume.bind(this))
        handlers.set('focus-lock', this.executeFocusLock.bind(this))
        handlers.set('focus-unlock', this.executeFocusUnlock.bind(this))
        handlers.set('list-apps', this.executeListApps.bind(this))
        handlers.set('output-switch', this.executeOutputSwitch.bind(this))
        handlers.set('mic-mute', this.executeMicMute.bind(this))
        handlers.set('get-levels', this.executeGetLevels.bind(this))
        handlers.set('volume-control', this.executeVolumeControl.bind(this))
        return handlers
    }

    // ---------- focus helpers (instance side) ----------

    private readFocusApp(): string | null {
        return readStoredFocus(this.context.getSetting)?.app ?? null
    }

    /** Store a lock and return its revision. */
    private writeFocus(app: string, title: string): string {
        const rev = newFocusRev()
        this.context.setSetting?.(FOCUS_APP_KEY, app)
        this.context.setSetting?.(FOCUS_TITLE_KEY, title)
        this.context.setSetting?.(FOCUS_REV_KEY, rev)
        return rev
    }

    /**
     * Clear the stored lock, but only when `rev` (falsy = any) still matches
     * the current one — a stale validation must never delete a newer lock,
     * not even a relock of the same app.
     */
    private clearFocusIfCurrent(rev?: string): boolean {
        try {
            if (rev) {
                const cur = readStoredFocus(this.context.getSetting)
                if (!cur || cur.rev !== rev) return false
            }
            this.context.deleteSetting?.(FOCUS_APP_KEY)
            this.context.deleteSetting?.(FOCUS_TITLE_KEY)
            this.context.deleteSetting?.(FOCUS_REV_KEY)
            return true
        } catch {
            return false
        }
    }

    private clearFocus(): void {
        this.clearFocusIfCurrent()
    }

    /**
     * Full target resolution for volume/level reads: sync half plus the
     * async foreground read for `focused-now`. For `locked`, verifies the
     * session still exists and auto-expires the lock (clears settings +
     * descriptive error) when the app is gone.
     */
    private async resolveEffectiveApp(params: any): Promise<ResolvedVolumeTarget & { rev?: string }> {
        const stored = readStoredFocus(this.context.getSetting)
        const resolved = resolveVolumeTarget(params, stored?.app ?? null)
        const platform = process.platform
        if (resolved.target === 'focused-now') {
            const fg = await readForegroundWindow(platform, (cmd, opts) => this.run(cmd, opts))
            this.context.log('info', `Mezclador: ventana activa app=${fg.app} title=${fg.title}`, { platform })
            return { kind: 'per-app', app: fg.app, target: resolved.target }
        }
        if (resolved.target === 'locked' && resolved.app) {
            await this.ensureFocusSessionValid(resolved.app, stored?.rev ?? '')
        }
        return { ...resolved, rev: stored?.rev ?? '' }
    }

    /**
     * Auto-expire: when the locked app is positively gone, clear the stored
     * lock and throw a descriptive error. Expiry needs positive evidence of
     * absence; anything inconclusive (failed listing, unknown platform,
     * windowless-but-running process) retains the lock and the volume step
     * surfaces the tool error instead. The clear only applies when the
     * checked revision is still current (a concurrent relock wins).
     */
    private async ensureFocusSessionValid(app: string, rev: string): Promise<void> {
        const platform = process.platform
        if (platform === 'linux') {
            let entries: SinkEntry[]
            try {
                entries = await listSinkEntries((cmd, opts) => this.run(cmd, opts))
            } catch {
                return // inconclusive: retain; the volume step reports the tool error
            }
            if (!entries.some((e) => focusMatchesSession(app, e.app))) {
                if (this.clearFocusIfCurrent(rev)) {
                    throw new Error(`Locked app "${app}" is no longer producing audio (it may have closed). Focus cleared; lock it again with focus-lock.`)
                }
                // A concurrent relock replaced the checked lock: keep going
                // with the requested app; the newer op owns the state.
            }
            return
        }
        if (platform === 'win32') {
            // The titled-window picker list is only candidates: a running
            // audio process may have no MainWindowTitle. Expire only when
            // the process itself is gone too.
            let listed: ListedAudioApp[] = []
            try {
                const res = await listAudioApps(platform, (cmd, opts) => this.run(cmd, opts))
                listed = res.apps ?? []
            } catch {
                return // inconclusive: retain
            }
            if (listed.some((a) => focusMatchesSession(app, a.app))) return
            if (await this.windowsProcessAlive(app)) return // retain: still running (or unknown)
            if (this.clearFocusIfCurrent(rev)) {
                throw new Error(`Locked app "${app}" is no longer running (it may have closed). Focus cleared; lock it again with focus-lock.`)
            }
            return
        }
        // macOS/others: no per-app session evidence — never expire here.
    }

    /** True when a Windows process with this exe name is running (fail-open: unknown → true). */
    private async windowsProcessAlive(app: string): Promise<boolean> {
        const base = exeBaseName(app).replace(/\.exe$/i, '').trim()
        if (!base) return true
        const name = base.replace(/'/g, "''").replace(/[*?[\]]/g, '`$&')
        try {
            const r = await this.run(
                ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Get-Process -Name '${name}' -ErrorAction Stop | Out-Null`],
                { timeoutMs: 30000 },
            )
            return r.exitCode === 0
        } catch {
            return true // inconclusive (PowerShell missing, permissions…): retain the lock
        }
    }

    // ---------- focus-lock / focus-unlock / list-apps ----------

    private async executeFocusLock(params: any, _context: any): Promise<any> {
        const explicitApp = typeof params?.app === 'string' ? params.app.trim() : ''
        const explicitTitle = typeof params?.title === 'string' ? params.title.trim() : ''
        const platform = process.platform
        this.context.log('info', `Mezclador: focus-lock app=${explicitApp || '(ventana activa)'}`, { platform })
        try {
            let app = explicitApp
            let title = explicitTitle
            let via: 'explicit' | 'foreground' = 'explicit'
            if (!app) {
                const fg = await readForegroundWindow(platform, (cmd, opts) => this.run(cmd, opts))
                app = fg.app
                if (!title) title = fg.title
                via = 'foreground'
            }
            const previous = readStoredFocus(this.context.getSetting)
            const rev = this.writeFocus(app, title)
            // Best-effort live values for the focus variables (Linux only).
            const { volume, muted } = await readPerAppLevel(platform, app, (cmd, opts) => this.run(cmd, opts), (a) => this.linuxSinkInputFor(a, { exactOnly: true }))
            // A concurrent unlock/relock owns the shared state now: rebuild
            // the identity from the current store instead of republishing
            // this operation as the current lock.
            const current = readStoredFocus(this.context.getSetting)
            if (!current || current.rev !== rev) {
                if (!current) {
                    return { platform, locked: false, focusLocked: false, focusApp: '', focusTitle: '', previous: previous?.app ?? null, stale: true, applied: true }
                }
                return { platform, locked: true, focusLocked: true, focusApp: current.app, focusTitle: current.title, previous: previous?.app ?? null, stale: true, applied: true }
            }
            const out = {
                platform, locked: true, focusLocked: true, focusApp: app, focusTitle: title,
                focusVolume: volume, focusMuted: muted,
                via, previous: previous?.app ?? null, applied: true,
            }
            this.context.log('info', `Mezclador: focus fijado app=${app}`, { platform, via })
            return out
        } catch (error) {
            this.context.log('error', `Mezclador: no se pudo fijar el focus: ${this.msg(error)}`)
            throw error
        }
    }

    private async executeFocusUnlock(params: any, _context: any): Promise<any> {
        const toggle = params?.toggle === true
        const platform = process.platform
        const stored = readStoredFocus(this.context.getSetting)
        if (!stored && toggle) {
            // Toggle with nothing locked behaves like focus-lock.
            return await this.executeFocusLock(params, _context)
        }
        if (!stored) {
            return { platform, locked: false, focusLocked: false, focusApp: '', focusTitle: '', previous: null, note: 'No audio focus was locked.' }
        }
        this.clearFocus()
        this.context.log('info', `Mezclador: focus liberado (era ${stored.app})`, { platform })
        return { platform, locked: false, focusLocked: false, focusApp: '', focusTitle: '', previous: stored.app, toggled: toggle || undefined, applied: true }
    }

    private async executeListApps(params: any, _context: any): Promise<any> {
        const q = typeof params?.q === 'string' ? params.q : ''
        const platform = process.platform
        const res = await listAudioApps(platform, (cmd, opts) => this.run(cmd, opts), q)
        const options = (res.apps ?? []).map((a) => ({
            value: a.app,
            label: a.title ? `${a.title} (${a.app})` : a.app,
        }))
        return { platform, apps: res.apps ?? [], options, count: (res.apps ?? []).length, hint: res.hint, unsupported: res.unsupported ?? false }
    }

    // ---------- app-volume ----------

    private async executeAppVolume(params: any, _context: any): Promise<any> {
        const { volume, mute } = params ?? {}
        if (volume === undefined && mute === undefined) {
            throw new Error('Indica "volume" (0-100) o "mute" (true/false/toggle).')
        }
        if (volume !== undefined && (typeof volume !== 'number' || volume < 0 || volume > 100)) {
            throw new Error('El "volume" debe ser un número entre 0 y 100.')
        }
        if (mute !== undefined && !['true', 'false', 'toggle'].includes(String(mute))) {
            throw new Error('El parámetro "mute" debe ser "true", "false" o "toggle".')
        }
        const platform = process.platform
        const resolved = await this.resolveEffectiveApp(params)
        const app = resolved.app ?? undefined
        this.context.log('info', `Mezclador: volumen target=${resolved.target} app=${app ?? '(maestro)'} volume=${volume} mute=${mute}`, { platform })
        try {
            let out: any
            if (platform === 'win32') out = await this.winAppVolume(app, volume, mute)
            else if (platform === 'linux') out = await this.linuxAppVolume(app, volume, mute)
            else out = await this.macAppVolume(app, volume, mute)
            if (resolved.target === 'locked') {
                const focus = readStoredFocus(this.context.getSetting)
                // The lock changed mid-operation (relock/unlock): the newer
                // op owns the shared focus state, so this result carries no
                // focus fields and publishes nothing for the focus family.
                if (!focus || focus.rev !== resolved.rev || focus.app !== resolved.app) {
                    return { ...out, target: resolved.target, stale: true }
                }
                // Read-back for live focus variables where readable.
                let focusVolume: number | null = typeof volume === 'number' ? volume : null
                let focusMuted: boolean | null = mute === 'true' ? true : mute === 'false' ? false : null
                if (platform === 'linux' && resolved.app) {
                    try {
                        const live = await readPerAppLevel(platform, resolved.app, (cmd, opts) => this.run(cmd, opts), (a) => this.linuxSinkInputFor(a, { exactOnly: true }))
                        if (live.volume != null) focusVolume = live.volume
                        if (live.muted != null) focusMuted = live.muted
                    } catch { /* requested values stand */ }
                }
                return {
                    ...out,
                    target: resolved.target,
                    focusLocked: true, focusApp: resolved.app, focusTitle: focus?.title ?? '',
                    focusVolume, focusMuted,
                }
            }
            return { ...out, target: resolved.target }
        } catch (error) {
            this.context.log('error', `Mezclador: no se pudo ajustar el volumen: ${this.msg(error)}`, { app })
            throw error
        }
    }

    private async winAppVolume(app: string | undefined, volume: number | undefined, mute: string | undefined): Promise<any> {
        const target = app && app.length > 0 ? app : null
        // Volumen por app en Windows sigue necesitando nircmd (sin API del sistema).
        if (target) {
            try {
                if (mute !== undefined) {
                    const state = mute === 'true' ? '1' : mute === 'false' ? '0' : '2'
                    const r = await this.run(['nircmd.exe', 'muteappvolume', target, state])
                    this.checkOk(r, 'ajustar el silencio')
                }
                if (volume !== undefined) {
                    const r = await this.run(['nircmd.exe', 'setappvolume', target, String(volume / 100)])
                    this.checkOk(r, 'ajustar el volumen')
                }
                return { platform: 'windows', method: 'nircmd', app: target, volume: volume ?? null, mute: mute ?? null, applied: true }
            } catch (error) {
                if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('nircmd.exe', NIRCMD_HINT)
                throw error
            }
        }
        // Volumen maestro: Core Audio (MMDeviceEnumerator) vía PowerShell, sin dependencias.
        try {
            if (mute === 'toggle') {
                const cur = await this.winMasterGet()
                await this.winMasterSet(undefined, !cur.muted)
            } else if (mute !== undefined) {
                await this.winMasterSet(volume, mute === 'true')
            } else {
                // Solo volumen: desilencia (mover el slider reactiva el sonido).
                await this.winMasterSet(volume, volume !== undefined ? false : undefined)
            }
            const after = await this.winMasterGet()
            return { platform: 'windows', method: 'coreaudio', app: '(maestro)', volume: after.master, mute: mute ?? null, muted: after.muted, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                throw new Error(`No se encontró PowerShell en este equipo. Detalle: ${this.msg(error)}`)
            }
            throw error
        }
    }

    /** C# inline para Core Audio: maestro + mute del endpoint predeterminado. */
    private static readonly WIN_COREAUDIO_CS = [
        'using System;',
        'using System.Runtime.InteropServices;',
        '[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
        'interface IAudioEndpointVolume {',
        ' int _0(); int _1(); int _2(); int _3();',
        ' int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);',
        ' int _4();',
        ' int GetMasterVolumeLevelScalar(out float pfLevel);',
        ' int _5(); int _6(); int _7(); int _8();',
        ' int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);',
        ' int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);',
        '}',
        '[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
        'interface IMMDevice {',
        ' int Activate(ref Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev);',
        '}',
        '[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }',
        '[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
        'interface IMMDeviceEnumerator {',
        ' int _0();',
        ' int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);',
        '}',
        'public class BdAudio {',
        ' static IAudioEndpointVolume Vol() {',
        '  var e = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());',
        '  IMMDevice dev; Marshal.ThrowExceptionForHR(e.GetDefaultAudioEndpoint(0, 1, out dev));',
        '  Guid iid = typeof(IAudioEndpointVolume).GUID;',
        '  IAudioEndpointVolume v; Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, 0, out v));',
        '  return v;',
        ' }',
        ' public static float Get() { float l; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out l)); return l * 100f; }',
        ' public static void Set(float pct) { Marshal.ThrowExceptionForHR(Vol().SetMasterVolumeLevelScalar(pct / 100f, System.Guid.Empty)); }',
        ' public static bool GetMute() { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }',
        ' public static void SetMute(bool m) { Marshal.ThrowExceptionForHR(Vol().SetMute(m, System.Guid.Empty)); }',
        '}'
    ].join(' ')

    private winPsPrelude(): string {
        return `Add-Type -TypeDefinition '${AudioMixerPlugin.WIN_COREAUDIO_CS}'`
    }

    private async winMasterGet(): Promise<{ master: number; muted: boolean }> {
        const script = `${this.winPsPrelude()}; [int]([BdAudio]::Get()); if ([BdAudio]::GetMute()) { 'mute:1' } else { 'mute:0' }`
        const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30000 })
        this.checkOk(r, 'leer el volumen maestro')
        const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        const master = Number(lines[0])
        if (!Number.isFinite(master)) {
            throw new Error(`No se pudo leer el volumen maestro (salida inesperada: ${r.stdout.trim().slice(0, 120)}).`)
        }
        const muted = lines.some((l) => /mute:1/i.test(l))
        return { master: Math.min(100, Math.max(0, Math.round(master))), muted }
    }

    private async winMasterSet(volume: number | undefined, mute: boolean | undefined): Promise<void> {
        const steps: string[] = [this.winPsPrelude()]
        if (volume !== undefined) steps.push(`[BdAudio]::Set(${Math.round(volume)})`)
        if (mute !== undefined) steps.push(mute ? '[BdAudio]::SetMute($true)' : '[BdAudio]::SetMute($false)')
        const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', steps.join('; ')], { timeoutMs: 30000 })
        this.checkOk(r, 'ajustar el volumen')
    }

    private async linuxAppVolume(app: string | undefined, volume: number | undefined, mute: string | undefined): Promise<any> {
        try {
            const sinkRef = app && app.length > 0 ? await this.linuxSinkInputFor(app) : '@DEFAULT_SINK@'
            if (mute !== undefined) {
                const state = mute === 'true' ? '1' : mute === 'false' ? '0' : 'toggle'
                const cmd = app ? ['pactl', 'set-sink-input-mute', sinkRef, state] : ['pactl', 'set-sink-mute', sinkRef, state]
                const r = await this.run(cmd, { env: pactlEnv() })
                this.checkOk(r, 'ajustar el silencio')
            }
            if (volume !== undefined) {
                const cmd = app
                    ? ['pactl', 'set-sink-input-volume', sinkRef, `${Math.round(volume)}%`]
                    : ['pactl', 'set-sink-volume', sinkRef, `${Math.round(volume)}%`]
                const r = await this.run(cmd, { env: pactlEnv() })
                this.checkOk(r, 'ajustar el volumen')
            }
            return { platform: 'linux', method: 'pactl', app: app ?? '(maestro)', volume: volume ?? null, mute: mute ?? null, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('pactl', PACTL_HINT)
            throw error
        }
    }

    private async linuxSinkInputFor(app: string, opts?: { exactOnly?: boolean }): Promise<string> {
        const r = await this.run(['pactl', 'list', 'sink-inputs'], { env: pactlEnv() })
        this.checkOk(r, 'listar las aplicaciones con audio')
        const entries = parseSinkInputs(r.stdout)
        // Exact session identity first (so `game-helper` can never stand in
        // for `game`); legacy substring fallback only for explicit custom apps.
        const exact = entries.find((e) => focusMatchesSession(app, e.app))
        if (exact) return exact.idx
        if (!opts?.exactOnly) {
            const legacy = findSinkEntry(entries, app)
            if (legacy) return legacy.idx
        }
        throw new Error(`No hay ninguna aplicación con audio que coincida con "${app}". Ábrela y reproduce algo primero.`)
    }

    private async macAppVolume(app: string | undefined, volume: number | undefined, mute: string | undefined): Promise<any> {
        if (app && app.length > 0) {
            throw new Error('macOS no permite ajustar el volumen por aplicación con las herramientas del sistema: omite "app" para usar el volumen maestro.')
        }
        if (mute !== undefined) {
            const script = mute === 'toggle'
                ? 'set m to (output muted of (get volume settings))\nset volume without output muted'
                : mute === 'true' ? 'set volume with output muted' : 'set volume without output muted'
            const r = await this.run(['osascript', '-e', script])
            this.checkOk(r, 'ajustar el silencio')
            return { platform: 'macos', method: 'osascript', app: '(maestro)', mute, applied: true }
        }
        const r = await this.run(['osascript', '-e', `set volume output volume ${Math.round(volume!)}`])
        this.checkOk(r, 'ajustar el volumen')
        return { platform: 'macos', method: 'osascript', app: '(maestro)', volume, applied: true }
    }

    // ---------- output-switch ----------

    private async executeOutputSwitch(params: any, _context: any): Promise<any> {
        const { device } = params ?? {}
        const platform = process.platform
        this.context.log('info', `Mezclador: salida device=${device ?? '(listar)'}`, { platform })
        try {
            if (platform === 'linux') return await this.linuxOutput(device)
            if (platform === 'win32') return await this.winOutput(device)
            throw new Error('En macOS el cambio de salida no está soportado con las herramientas del sistema (usa Ajustes del Sistema → Sonido).')
        } catch (error) {
            this.context.log('error', `Mezclador: no se pudo cambiar la salida: ${this.msg(error)}`)
            throw error
        }
    }

    private async linuxOutput(device: string | undefined): Promise<any> {
        try {
            const list = await this.run(['pactl', 'list', 'short', 'sinks'], { env: pactlEnv() })
            this.checkOk(list, 'listar las salidas de audio')
            const sinks = list.stdout.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
                const parts = l.split('\t')
                return { id: parts[0], name: parts[1], state: parts[4] ?? '' }
            })
            if (!device) return { platform: 'linux', devices: sinks, hint: 'Indica "device" con el nombre o ID para fijar la salida.' }
            const match = sinks.find(s => s.name === device || s.id === device)
                ?? sinks.find(s => s.name.toLowerCase().includes(device.toLowerCase()))
            if (!match) throw new Error(`No se encontró la salida "${device}". Disponibles: ${sinks.map(s => s.name).join(', ') || '(ninguna)'}.`)
            const r = await this.run(['pactl', 'set-default-sink', match.name], { env: pactlEnv() })
            this.checkOk(r, 'fijar la salida')
            return { platform: 'linux', devices: sinks, selected: match.name, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('pactl', PACTL_HINT)
            throw error
        }
    }

    private async winOutput(device: string | undefined): Promise<any> {
        const listScript = 'Get-AudioDevice -List | Select-Object ID, Name, Type | Format-List | Out-String'
        let listOut: string
        try {
            const r = await this.run(['powershell.exe', '-NoProfile', '-Command', listScript])
            this.checkOk(r, 'listar las salidas de audio')
            listOut = r.stdout
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('PowerShell', 'PowerShell debería estar disponible en Windows.')
            throw new Error(`No se pudieron listar las salidas. ${AUDIODEV_HINT} Detalle: ${this.msg(error)}`)
        }
        if (!device) {
            return { platform: 'windows', devicesRaw: listOut.trim(), hint: 'Indica "device" con el nombre o ID para fijar la salida (requiere AudioDeviceCmdlets).' }
        }
        const setScript = `Set-AudioDevice -ID '${device.replace(/'/g, "''")}'`
        try {
            const r = await this.run(['powershell.exe', '-NoProfile', '-Command', setScript])
            this.checkOk(r, 'fijar la salida')
            return { platform: 'windows', selected: device, applied: true }
        } catch (error) {
            throw new Error(`No se pudo fijar la salida "${device}". ${AUDIODEV_HINT} Detalle: ${this.msg(error)}`)
        }
    }

    // ---------- mic-mute ----------

    private async executeMicMute(params: any, _context: any): Promise<any> {
        const { muted } = params ?? {}
        if (muted !== undefined && typeof muted !== 'boolean') {
            throw new Error('El parámetro "muted" debe ser booleano (o omitirse para alternar).')
        }
        const platform = process.platform
        this.context.log('info', `Mezclador: micro muted=${muted ?? 'toggle'}`, { platform })
        try {
            if (platform === 'linux') return await this.linuxMic(muted)
            if (platform === 'darwin') return await this.macMic(muted)
            return await this.winMic(muted)
        } catch (error) {
            this.context.log('error', `Mezclador: no se pudo silenciar el micro: ${this.msg(error)}`)
            throw error
        }
    }

    private async linuxMic(muted: boolean | undefined): Promise<any> {
        try {
            const state = muted === undefined ? 'toggle' : muted ? '1' : '0'
            const r = await this.run(['pactl', 'set-source-mute', '@DEFAULT_SOURCE@', state], { env: pactlEnv() })
            this.checkOk(r, 'silenciar el micrófono')
            const q = await this.run(['pactl', 'get-source-mute', '@DEFAULT_SOURCE@'], { env: pactlEnv() })
            const isMuted = /yes/i.test(q.stdout)
            return { platform: 'linux', method: 'pactl', muted: isMuted, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('pactl', PACTL_HINT)
            throw error
        }
    }

    private async macMic(muted: boolean | undefined): Promise<any> {
        if (muted === undefined) {
            const q = await this.run(['osascript', '-e', 'input volume of (get volume settings)'])
            this.checkOk(q, 'leer el estado del micrófono')
            const current = Number(q.stdout.trim())
            const target = current > 0 ? 0 : (Number(this.context.getSetting?.('micPrev') ?? '70') || 70)
            if (current > 0) this.context.setSetting?.('micPrev', String(current))
            const r = await this.run(['osascript', '-e', `set volume input volume ${target}`])
            this.checkOk(r, 'silenciar el micrófono')
            return { platform: 'macos', method: 'osascript', muted: target === 0, applied: true }
        }
        if (!muted) {
            const prev = Number(this.context.getSetting?.('micPrev') ?? '70') || 70
            const r = await this.run(['osascript', '-e', `set volume input volume ${prev}`])
            this.checkOk(r, 'reactivar el micrófono')
            return { platform: 'macos', method: 'osascript', muted: false, applied: true }
        }
        const q = await this.run(['osascript', '-e', 'input volume of (get volume settings)'])
        const current = Number(q.stdout.trim())
        if (current > 0) this.context.setSetting?.('micPrev', String(current))
        const r = await this.run(['osascript', '-e', 'set volume input volume 0'])
        this.checkOk(r, 'silenciar el micrófono')
        return { platform: 'macos', method: 'osascript', muted: true, applied: true }
    }

    private async winMic(muted: boolean | undefined): Promise<any> {
        const state = muted === undefined ? '2' : muted ? '1' : '0'
        try {
            const r = await this.run(['nircmd.exe', 'setsubunitvolumemute', 'capture', 'Microphone', state])
            this.checkOk(r, 'silenciar el micrófono')
            return { platform: 'windows', method: 'nircmd', muted: muted ?? 'toggle', applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                throw new Error(
                    `No se pudo silenciar el micro en Windows. ${NIRCMD_HINT} ` +
                    `Alternativa: ${AUDIODEV_HINT}`
                )
            }
            throw new Error(`No se pudo silenciar el micro con nircmd (¿nombre de dispositivo distinto?). Detalle: ${this.msg(error)}`)
        }
    }

    // ---------- get-levels / volume-control ----------

    private async executeGetLevels(params: any, _context: any): Promise<any> {
        const resolved = await this.resolveEffectiveApp(params ?? {})
        if (resolved.kind === 'master') return { ...(await this.readLevels()), target: resolved.target }
        const app = resolved.app
        if (!app) return { ...(await this.readLevels()), target: resolved.target }
        // Focused/custom reads return the per-app level without touching the
        // stored focus variables; only `locked` publishes them — and only
        // while the checked revision is still current (a concurrent
        // relock/unlock owns the shared state).
        const lockedRevCurrent = resolved.target === 'locked'
            && (() => {
                const focus = readStoredFocus(this.context.getSetting)
                return !!focus && focus.rev === resolved.rev && focus.app === resolved.app
            })()
        const platform = process.platform
        if (platform === 'darwin') {
            throw new Error('macOS does not support per-app volume with the system tools: omit "app" to use the master volume.')
        }
        if (platform !== 'linux') {
            // Windows cannot read per-app levels back with built-in tools.
            const focus = lockedRevCurrent ? readStoredFocus(this.context.getSetting) : null
            return {
                platform, app, target: resolved.target,
                volume: null, muted: null, readable: false,
                ...(lockedRevCurrent
                    ? { focusLocked: true, focusApp: app, focusTitle: focus?.title ?? '', focusVolume: null, focusMuted: null }
                    : {}),
                ...(resolved.target === 'locked' && !lockedRevCurrent ? { stale: true } : {}),
                hint: 'Per-app level reads are not supported on Windows with the built-in tools; applied values are echoed by app-volume.',
            }
        }
        let volume: number | null = null
        let muted: boolean | null = null
        try {
            // Locked reads use the validated exact session; foreground and
            // custom reads keep the legacy fallback for robustness.
            const exact = resolved.target === 'locked'
            const live = await readPerAppLevel(platform, app, (cmd, opts) => this.run(cmd, opts), (a) => this.linuxSinkInputFor(a, exact ? { exactOnly: true } : undefined))
            volume = live.volume
            muted = live.muted
        } catch { /* unreadable: nulls below */ }
        const focus = lockedRevCurrent ? readStoredFocus(this.context.getSetting) : null
        return {
            platform, app, target: resolved.target, volume, muted,
            readable: volume != null || muted != null,
            ...(lockedRevCurrent
                ? { focusLocked: true, focusApp: app, focusTitle: focus?.title ?? '', focusVolume: volume, focusMuted: muted }
                : {}),
            ...(resolved.target === 'locked' && !lockedRevCurrent ? { stale: true } : {}),
        }
    }

    /**
     * La acción de control NO cambia nada al pulsar: solo devuelve los niveles
     * para que reglas/automatizaciones puedan leerlos. El slider de la UI
     * escribe con `app-volume` y lee con `get-levels` por su cuenta.
     * En modo Fija (sin representación de control) pulsar la tecla es inocuo.
     */
    private async executeVolumeControl(params: any, _context: any): Promise<any> {
        const levels = await this.executeGetLevels(params ?? {}, _context)
        return { ...levels, control: 'volume-range' }
    }

    private async readLevels(): Promise<any> {
        if (process.platform === 'linux') {
            try {
                const v = await this.run(['pactl', 'get-sink-volume', '@DEFAULT_SINK@'], { env: pactlEnv() })
                const m = await this.run(['pactl', 'get-sink-mute', '@DEFAULT_SINK@'], { env: pactlEnv() })
                const pct = v.stdout.match(/(\d+)%/)?.[1]
                const muted = /yes/i.test(m.stdout)
                return {
                    platform: 'linux', master: pct !== undefined ? Number(pct) : null, muted,
                    simulated: false, source: 'pactl'
                }
            } catch (error) {
                this.context.log('warn', `Mezclador: pactl no disponible, devolviendo valores de ejemplo: ${this.msg(error)}`)
            }
        }
        if (process.platform === 'darwin') {
            try {
                const v = await this.run(['osascript', '-e', 'output volume of (get volume settings)'])
                const m = await this.run(['osascript', '-e', 'output muted of (get volume settings)'])
                const master = Number(v.stdout.trim())
                const muted = /true/i.test(m.stdout.trim())
                if (Number.isFinite(master)) {
                    return { platform: 'darwin', master, muted, simulated: false, source: 'osascript' }
                }
            } catch (error) {
                this.context.log('warn', `Mezclador: osascript no disponible, devolviendo valores de ejemplo: ${this.msg(error)}`)
            }
        }
        if (process.platform === 'win32') {
            // Core Audio (MMDeviceEnumerator) vía PowerShell: volumen real del
            // endpoint predeterminado, sin dependencias. winmm está obsoleto y
            // suele devolver 100 aunque el maestro esté a otro nivel.
            try {
                const cur = await this.winMasterGet()
                return {
                    platform: 'windows', master: cur.master,
                    muted: cur.muted, simulated: false, source: 'coreaudio'
                }
            } catch (error) {
                this.context.log('warn', `Mezclador: no se pudo leer el volumen maestro: ${this.msg(error)}`)
            }
        }
        return {
            platform: process.platform,
            master: 50,
            mic: 50,
            muted: false,
            simulated: true,
            nota: 'Valores de ejemplo: el sistema no expone niveles en tiempo real con las herramientas disponibles.'
        }
    }

    private checkOk(r: { exitCode: number; stderr: string }, what: string): void {
        if (r.exitCode !== 0) {
            const detail = r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ''
            throw new Error(`No se pudo ${what} (código ${r.exitCode})${detail}.`)
        }
    }

    private msg(error: unknown): string {
        return error instanceof Error ? error.message : String(error)
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
