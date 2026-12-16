/**
 * audio-state-watcher.ts — Live external-state sync for audio (HA-watcher style).
 *
 * Problem: `multimedia.*` / `audio-mixer.*` buttons only updated their
 * `multimediaMuted` / `audioMicMuted` variables when the user pressed the
 * key (optimistic toggle in `variables/exposed.ts`). Changing the volume or
 * mute in the OS (tray slider, keyboard key, another app) left the buttons
 * stale until the next press.
 *
 * This watcher follows the `homeassistant-watcher.ts` pattern instead of a
 * parallel system:
 * - It tracks which buttons actually use audio actions (same DB scan idea as
 *   `collectHomeAssistantEntities`, see `collectAudioUsage` below).
 * - It publishes through the shared `VariableStore`, which already broadcasts
 *   `variable.changed` (topic `variables`) to web + Stream Deck repaint.
 *   No new transport, no new widget protocol.
 *
 * Mechanism (event-driven where the OS offers it, polling where it does not):
 * - Today all three desktop OSes go through lightweight polling via
 *   `audio-state-provider.ts` (see its capability matrix for what is readable
 *   where). None offers a cheap TS-level event feed without a native binding,
 *   so polling is the portable baseline.
 * - Future event sources (Windows IMMNotificationClient endpoint callbacks,
 *   Linux `pactl subscribe`, macOS CoreAudio listeners) plug into
 *   `notifyExternalChange()` / the `subscribe` seam: an event triggers an
 *   immediate `syncOnce()`, the poll loop stays as fallback. No busy loops.
 *
 * Polling discipline (no battery/CPU abuse):
 * - ACTIVE_POLL_MS = 3000 while at least one audio or transport button
 *   exists. One OS read costs 1-2 short process spawns (~50-200 ms, well
 *   under 1% average CPU); 3 s keeps the button lag imperceptible without
 *   spawn churn. Windows PowerShell startup (~300 ms) is the reason this is
 *   3 s and not 1 s. The transport read (SMTC/playerctl) shares this tick
 *   and spawns only while a transport button exists: volume-only boards pay
 *   zero extra spawns, and no extra timers exist anywhere.
 * - TRACK_REFRESH_MS = 15000 supervisor: re-scans saved buttons so adding
 *   the first audio button starts polling (and removing the last one stops
 *   it) without a restart. One cheap DB scan; zero OS spawns while idle.
 * - Errors back off exponentially (3 s -> 6 s -> 12 s -> max 30 s, same
 *   ceiling as the HA watcher) and never throw: a missing `pactl` or a
 *   denied PowerShell must degrade to stale buttons, never a daemon crash.
 *   Unreadable-but-expected states (simulated reads) back off the same way.
 * - Noise-safe: values are rounded (volume int) and only actual changes are
 *   published (diff against the stored variable, so a press-time write that
 *   the OS later reverts still converges). Simulated reads are never
 *   published.
 *
 * Variables published (global scope):
 * - `multimediaMuted` (bool) + `multimediaVolume` (numeric 0-100): only when
 *   a master-volume button exists (`multimedia.*`, `audio-mixer.app-volume`,
 *   `audio-mixer.get-levels`, `audio-mixer.volume-control`).
 * - `audioMicMuted` (bool): only when an `audio-mixer.mic-mute` button exists
 *   and the OS actually reports it (null on Windows -> skipped).
 * - `multimediaPlaying` (bool): only when a transport button exists
 *   (`multimedia.multimedia` with `play`/`pause`/`playpause`/`stop` or the
 *   default empty action) and the OS actually reports it (SMTC on Windows,
 *   playerctl on Linux; null/unknown -> skipped, macOS stays optimistic).
 *   External change covered: pressing play/pause outside BunDeck (keyboard
 *   media key, another app) flips the button within one poll tick.
 *
 * Lifecycle: started from `server.ts` after services init (next to the HA
 * watcher). Best-effort everywhere: never throws, never breaks daemon boot.
 */

import { readAudioState, type AudioState } from './audio-state-provider'
import { readTransportState, type TransportState } from './media-transport-provider'
import { getVariableStore } from '../variables/store'

/** Active poll while audio buttons exist (see header for why 3 s). */
export const AUDIO_ACTIVE_POLL_MS = 3000
/** Backoff ceiling on repeated read errors (matches HA watcher). */
export const AUDIO_MAX_BACKOFF_MS = 30_000
/**
 * Tracking refresh while idle or active: re-scans saved buttons so adding
 * the first audio button starts polling (and removing the last one stops
 * it) without a daemon restart. 15 s keeps the steady-state cost to one
 * cheap DB scan; the active 3 s poll does its own refresh every tick.
 */
export const AUDIO_TRACK_REFRESH_MS = 15_000

const MASTER_TYPES = new Set([
  'multimedia.multimedia',
  'audio-mixer.app-volume',
  'audio-mixer.get-levels',
  'audio-mixer.volume-control',
])
const MIC_TYPES = new Set(['audio-mixer.mic-mute'])
/** Actions that pin or consume the audio focus lock. */
const FOCUS_LOCK_TYPES = new Set(['audio-mixer.focus-lock', 'audio-mixer.focus-unlock'])
/**
 * Transport ops that drive `multimediaPlaying`. Mirrors the web
 * (`useExposedVariables.ts::multimediaPresetKind`) and the daemon runtime
 * (`variables/exposed.ts`): mute/volume/navigation expose no playing state.
 * An empty action counts as transport (the plugin default is `playpause`).
 */
const TRANSPORT_OPS = new Set(['play', 'pause', 'playpause', 'stop'])

export interface AudioUsage {
  master: boolean
  mic: boolean
  transport: boolean
  /**
   * A focus button exists: a focus-lock/unlock action, or a level action
   * with `target: 'locked'` (the only target that follows the stored lock).
   * `focused-now`/`custom` read the OS directly per press and need no sync.
   */
  focus: boolean
}

/** Scan saved buttons for audio + focus + transport actions (any nesting, like the HA scan). */
export function collectAudioUsage(dbLike: any): AudioUsage {
  const out: AudioUsage = { master: false, mic: false, transport: false, focus: false }
  try {
    const profiles: any[] = dbLike?.getProfiles?.() ?? []
    for (const profile of profiles) {
      let pages: any[] = []
      try {
        pages = dbLike.getPagesByProfile(profile.id) ?? []
      } catch {
        continue
      }
      for (const page of pages) {
        let buttons: any[] = []
        try {
          buttons = dbLike.getButtonsByPage(page.id) ?? []
        } catch {
          continue
        }
        for (const b of buttons) {
          scanValue((b as any)?.data, out)
          if (out.master && out.mic && out.transport && out.focus) return out
        }
      }
    }
  } catch {
    /* best-effort */
  }
  return out
}

function scanValue(v: any, out: AudioUsage): void {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const item of v) scanValue(item, out)
    return
  }
  const t = (v as any).type
  if (typeof t === 'string') {
    if (MASTER_TYPES.has(t)) out.master = true
    if (MIC_TYPES.has(t)) out.mic = true
    if (FOCUS_LOCK_TYPES.has(t)) out.focus = true
    if ((t === 'audio-mixer.app-volume' || t === 'audio-mixer.get-levels' || t === 'audio-mixer.volume-control')) {
      const target = String((v as any)?.parameters?.target ?? '').trim()
      // Only `locked` follows the stored focus (focused-now/custom resolve
      // per press; master/empty follow the master levels).
      if (target === 'locked') out.focus = true
    }
    if (t === 'multimedia.multimedia') {
      const act = String((v as any)?.parameters?.action ?? '').toLowerCase().trim()
      if (act === '' || TRANSPORT_OPS.has(act)) out.transport = true
    }
  }
  for (const k of Object.keys(v)) {
    const child = (v as any)[k]
    if (child && typeof child === 'object') scanValue(child, out)
  }
}

export interface AudioWatcherDeps {
  /** Override the OS read (tests inject a fake feed). */
  readState?: () => Promise<AudioState>
  /** Override the OS transport read (tests inject a fake feed). */
  readTransport?: () => Promise<TransportState>
  /**
   * Override the focus read (tests inject a fake feed). Production reads the
   * stored lock (`plugin.audio-mixer.focus.app`) plus the per-app level
   * where readable (Linux pactl), and auto-expires the lock when the
   * session is gone.
   */
  readFocus?: () => Promise<FocusRead>
  /** Override the publish step (tests capture instead of touching the DB). */
  publish?: (name: string, value: boolean | number | string, type: string) => Promise<void> | void
  /**
   * Read the currently stored variable value (production: VariableStore).
   * Lets the watcher converge when a press wrote the variable without the
   * OS changing: the reading is compared against the store, not just the
   * watcher's own cache. Omit (unit tests) for cache-only comparison.
   */
  readStore?: (name: string) => unknown
  /** Unit tests set false to avoid real timers. */
  autoPoll?: boolean
  /** Injectable platform for the default reader (tests). */
  platform?: string
}

/**
 * Focus read for one sync tick. `app` is null when no lock is stored.
 * `sessionGone` means the locked app no longer has an audio session: the
 * watcher clears the stored lock (auto-expire) and publishes the unlocked
 * state. `title` is only known at lock time (press path), so it is null
 * here and never overwritten by the watcher.
 */
export interface FocusRead {
  app: string | null
  title: string | null
  locked: boolean
  volume: number | null
  muted: boolean | null
  sessionGone: boolean
  readable: boolean
  /** Lock revision at read time (guards the auto-expire clear). */
  rev: string
}

export interface AudioWatcherStatus {
  active: boolean
  trackedMaster: boolean
  trackedMic: boolean
  trackedTransport: boolean
  trackedFocus: boolean
  lastEventTs: number | null
  lastError: string | null
  pollMs: number
  simulated: boolean
  source: string | null
  transportSource: string | null
}

export class AudioStateWatcher {
  private activeTimer: ReturnType<typeof setInterval> | null = null
  private supervisorTimer: ReturnType<typeof setInterval> | null = null
  private usage: AudioUsage = { master: false, mic: false, transport: false, focus: false }
  private lastValues = new Map<string, boolean | number | string>()
  private lastEventTs: number | null = null
  private lastError: string | null = null
  private failures = 0
  private currentDelay = AUDIO_ACTIVE_POLL_MS
  private simulated = false
  private source: string | null = null
  private transportSource: string | null = null
  private dbRef: any | null = null
  private starting = false
  private stopped = false
  private syncing = false
  private deps: AudioWatcherDeps

  constructor(deps: AudioWatcherDeps = {}) {
    this.deps = deps
  }

  getStatus(): AudioWatcherStatus {
    return {
      active: this.activeTimer != null,
      trackedMaster: this.usage.master,
      trackedMic: this.usage.mic,
      trackedTransport: this.usage.transport,
      trackedFocus: this.usage.focus,
      lastEventTs: this.lastEventTs,
      lastError: this.lastError,
      pollMs: this.currentDelay,
      simulated: this.simulated,
      source: this.source,
      transportSource: this.transportSource,
    }
  }

  async start(dbLike?: any, opts?: { readStore?: (name: string) => unknown }): Promise<void> {
    if (this.starting) return
    this.starting = true
    this.stopped = false
    try {
      if (dbLike) this.dbRef = dbLike
      if (opts?.readStore) this.deps.readStore = opts.readStore
      // Fresh (re)start: drop any previous backoff/error state.
      this.failures = 0
      this.currentDelay = AUDIO_ACTIVE_POLL_MS
      this.lastError = null
      this.refreshTracked(dbLike ?? this.dbRef)
      if (this.deps.autoPoll === false) return
      this.ensureSupervisor()
      // The supervisor starts active polling when audio buttons appear, so
      // a daemon booted with no audio buttons still picks them up later.
      this.refreshTrackedAndEnsure()
      // Initial sync so boot state is correct without pressing anything.
      void this.syncOnce().catch(() => {})
    } finally {
      this.starting = false
    }
  }

  async restart(dbLike?: any): Promise<void> {
    this.stop()
    await this.start(dbLike)
  }

  stop(): void {
    this.stopped = true
    this.stopActive()
    this.stopSupervisor()
  }

  refreshTracked(dbLike?: any): void {
    try {
      const db = dbLike ?? this.dbRef ?? lazyDb()
      if (!db) return
      this.usage = collectAudioUsage(db)
    } catch {
      /* keep previous */
    }
  }

  /**
   * Re-scan buttons and start/stop active polling accordingly. Called by
   * the supervisor tick; button-mutation paths can call it too for an
   * immediate reaction instead of waiting for the next tick.
   */
  refreshTrackedAndEnsure(dbLike?: any): void {
    this.refreshTracked(dbLike ?? this.dbRef)
    if (this.deps.autoPoll === false || this.stopped) return
    if (this.usage.master || this.usage.mic || this.usage.transport || this.usage.focus) {
      const wasActive = this.activeTimer != null
      this.ensureActive()
      // Transition idle -> tracked: sync now instead of waiting one tick.
      if (!wasActive) void this.syncOnce().catch(() => {})
    } else {
      this.stopActive()
    }
  }

  /**
   * External-event seam (future IMMNotificationClient / `pactl subscribe` /
   * SMTC events / `playerctl --follow`): an OS event calls this to sync
   * immediately instead of waiting for the next poll tick. Safe to call at
   * any rate: concurrent syncs collapse into one.
   */
  async notifyExternalChange(): Promise<void> {
    await this.syncOnce()
  }

  /** Single poll + diff + publish cycle (also used by tests). */
  async syncOnce(): Promise<number> {
    if (this.syncing) return 0
    this.syncing = true
    try {
      if (this.dbRef) this.refreshTracked(this.dbRef)
      if (!this.usage.master && !this.usage.mic && !this.usage.transport && !this.usage.focus) {
        this.stopActive()
        return 0
      }
      let updated = 0
      let audioReal = false
      let audioUnreadable = false
      let backedOff = false
      // Master mute + volume only when a master button exists. Skipped
      // entirely for transport-only boards (zero extra spawns there).
      if (this.usage.master || this.usage.mic) {
        let state: AudioState | null = null
        try {
          if (this.deps.readState) {
            state = await this.deps.readState()
          } else {
            state = await readAudioState(this.deps.platform ?? process.platform)
          }
        } catch (e) {
          // Audio read failed: back off exactly like before, but still give
          // transport a chance below instead of aborting the whole tick.
          this.registerFailure(e instanceof Error ? e.message : String(e))
          backedOff = true
        }
        if (state) {
          this.simulated = state.simulated
          this.source = state.source ?? null
          if (state.simulated) {
            // Unreadable right now (missing tool, unsupported platform):
            // never publish (see transport section for the shared backoff).
            audioUnreadable = true
          } else {
            // Each reading is compared against the stored variable (a press
            // may have written it without the OS changing), falling back to
            // the watcher's cache.
            if (this.usage.master) {
              if (typeof state.muted === 'boolean') {
                if (this.differs('multimediaMuted', state.muted)) {
                  await this.publish('multimediaMuted', state.muted, 'bool')
                  this.lastValues.set('multimediaMuted', state.muted)
                  updated++
                }
              }
              if (typeof state.master === 'number' && Number.isFinite(state.master)) {
                const vol = Math.min(100, Math.max(0, Math.round(state.master)))
                if (this.differs('multimediaVolume', vol)) {
                  await this.publish('multimediaVolume', vol, 'numeric')
                  this.lastValues.set('multimediaVolume', vol)
                  updated++
                }
              }
            }
            // Mic mute only when a mic button exists and the OS reports it.
            if (this.usage.mic && typeof state.micMuted === 'boolean') {
              if (this.differs('audioMicMuted', state.micMuted)) {
                await this.publish('audioMicMuted', state.micMuted, 'bool')
                this.lastValues.set('audioMicMuted', state.micMuted)
                updated++
              }
            }
            audioReal = true
          }
        }
      }
      // Transport state only when a transport button exists (`play`/`pause`/
      // `playpause`/`stop` or the default empty action). Unknown (null: no
      // player session, macOS, missing playerctl) is skipped, never
      // published as a stale-wrong guess. Transport failures never throw:
      // worst case the button keeps its press-time value.
      let transportReal = false
      if (this.usage.transport) {
        try {
          let t: TransportState
          if (this.deps.readTransport) {
            t = await this.deps.readTransport()
          } else {
            t = await readTransportState(this.deps.platform ?? process.platform)
          }
          this.transportSource = t.source ?? null
          if (!t.simulated) transportReal = true
          if (typeof t.playing === 'boolean') {
            if (this.differs('multimediaPlaying', t.playing)) {
              await this.publish('multimediaPlaying', t.playing, 'bool')
              this.lastValues.set('multimediaPlaying', t.playing)
              updated++
            }
          }
        } catch {
          /* transport unknown: skip, never crash */
        }
      } else {
        this.transportSource = null
      }
      if (!this.usage.master && !this.usage.mic && !this.usage.focus) {
        // Transport-only board: overall readability follows transport.
        this.simulated = !transportReal
      }
      // Focus lock: identity + live per-app level (Linux) while a focus
      // button exists. Auto-expires the lock when the session is gone.
      let focusReal = false
      if (this.usage.focus) {
        try {
          const f = this.deps.readFocus
            ? await this.deps.readFocus()
            : await this.readFocusDefault()
          if (f.sessionGone) {
            // The locked app closed: clear settings + publish unlocked —
            // but only when the checked revision is still current (a
            // concurrent relock, even of the same app, wins and keeps
            // everything).
            if (!this.clearStoredFocus(f.rev)) {
              focusReal = true
            } else {
              if (this.differs('audioFocusLocked', false)) {
                await this.publish('audioFocusLocked', false, 'bool')
                this.lastValues.set('audioFocusLocked', false)
                updated++
              }
              for (const [name, type] of [['audioFocusApp', 'text'], ['audioFocusTitle', 'text']] as const) {
                if (this.differs(name, '')) {
                  await this.publish(name, '', type)
                  this.lastValues.set(name, '')
                  updated++
                }
              }
              focusReal = true
            }
          } else if (f.app) {
            if (this.differs('audioFocusLocked', true)) {
              await this.publish('audioFocusLocked', true, 'bool')
              this.lastValues.set('audioFocusLocked', true)
              updated++
            }
            if (this.differs('audioFocusApp', f.app)) {
              await this.publish('audioFocusApp', f.app, 'text')
              this.lastValues.set('audioFocusApp', f.app)
              updated++
            }
            if (typeof f.volume === 'number' && Number.isFinite(f.volume)) {
              const vol = Math.min(100, Math.max(0, Math.round(f.volume)))
              if (this.differs('audioFocusVolume', vol)) {
                await this.publish('audioFocusVolume', vol, 'numeric')
                this.lastValues.set('audioFocusVolume', vol)
                updated++
              }
            }
            if (typeof f.muted === 'boolean') {
              if (this.differs('audioFocusMuted', f.muted)) {
                await this.publish('audioFocusMuted', f.muted, 'bool')
                this.lastValues.set('audioFocusMuted', f.muted)
                updated++
              }
            }
            if (f.readable) focusReal = true
          } else {
            // No lock stored: converge unlocked state without OS reads.
            if (this.differs('audioFocusLocked', false)) {
              await this.publish('audioFocusLocked', false, 'bool')
              this.lastValues.set('audioFocusLocked', false)
              updated++
            }
            focusReal = true
          }
        } catch {
          /* focus unknown: skip, never crash */
        }
      }
      // A successful real read on either side clears failure state even when
      // nothing changed; only the event timestamp waits for an actual
      // publication. When nothing was readable, back off like a read error
      // instead of spawning failing processes every 3 s forever.
      if (audioReal || transportReal || focusReal) {
        if (this.failures !== 0 || this.currentDelay !== AUDIO_ACTIVE_POLL_MS || this.lastError !== null) {
          this.failures = 0
          this.currentDelay = AUDIO_ACTIVE_POLL_MS
          this.lastError = null
          this.recreateActive()
        }
      } else if (!backedOff) {
        this.noteSoftFailure(
          audioUnreadable
            ? 'OS audio state is currently unreadable (missing tool or unsupported platform)'
            : 'OS media transport state is currently unreadable (no player session, missing playerctl, or unsupported platform)',
        )
      }
      if (updated > 0) this.lastEventTs = Date.now()
      return updated
    } catch (e) {
      this.registerFailure(e instanceof Error ? e.message : String(e))
      return 0
    } finally {
      this.syncing = false
    }
  }

  /** True when the OS reading differs from the stored (or cached) value. */
  private differs(name: string, value: boolean | number | string): boolean {
    try {
      if (this.deps.readStore) {
        const stored = this.deps.readStore(name)
        if (stored !== undefined) return stored !== value
      }
    } catch {
      /* fall through to the cache */
    }
    return this.lastValues.get(name) !== value
  }

  /** Soft failure (unreadable, not an exception): back off without publishing. */
  private noteSoftFailure(message: string): void {
    this.registerFailure(message)
  }

  /** Record a failure with exponential backoff (same 30 s ceiling as HA). */
  private registerFailure(message: string): void {
    this.lastError = message
    this.failures++
    // Exponential backoff with the same 30 s ceiling as the HA watcher.
    this.currentDelay = Math.min(
      AUDIO_ACTIVE_POLL_MS * Math.pow(2, Math.min(this.failures, 4)),
      AUDIO_MAX_BACKOFF_MS,
    )
    this.reschedule()
  }

  private async publish(name: string, value: boolean | number | string, type: string): Promise<void> {
    if (this.deps.publish) {
      await this.deps.publish(name, value, type)
      return
    }
    const store = getVariableStore()
    await store.set(name, value, { type, source: 'integration:audio' })
  }

  /**
   * Default focus read: stored lock (`plugin.audio-mixer.focus.*` settings)
   * plus the per-app level where readable. Rules:
   * - ONE authoritative `pactl list sink-inputs` query on Linux (C locale):
   *   the same entries decide session presence (exact match) and levels —
   *   no second query, no cross-input values.
   * - A failed query never expires (fail-open); only a successful query
   *   with no exact session match sets `sessionGone`.
   * - Non-Linux: no session evidence either way; the lock is kept and only
   *   identity converges (levels come from press-time values).
   */
  private async readFocusDefault(): Promise<FocusRead> {
    const empty: FocusRead = { app: null, title: null, locked: false, volume: null, muted: null, sessionGone: false, readable: false, rev: '' }
    let app: string | null = null
    let rev = ''
    try {
      const db = this.dbRef ?? lazyDb()
      const raw = db?.getSetting?.('plugin.audio-mixer.focus.app')
      app = typeof raw === 'string' && raw.trim() ? raw.trim() : null
      const rawRev = db?.getSetting?.('plugin.audio-mixer.focus.rev')
      rev = typeof rawRev === 'string' ? rawRev : ''
    } catch {
      return empty
    }
    if (!app) return empty
    const platform = this.deps.platform ?? process.platform
    if (platform === 'linux') {
      const { listSinkEntries, findSinkEntry } = await import('./audio-mixer.plugin')
      const { runCommand } = await import('./sysrun')
      const run = (cmd: string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) =>
        runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000, ...(opts?.env ? { env: opts.env } : {}) })
      // Throws on query failure → outer catch in syncOnce keeps the lock.
      const entries = await listSinkEntries(run)
      const entry = findSinkEntry(entries, app, { exactOnly: true })
      if (!entry) return { ...empty, app, locked: true, sessionGone: true, rev }
      return { app, title: null, locked: true, volume: entry.volume, muted: entry.muted, sessionGone: false, readable: entry.volume != null || entry.muted != null, rev }
    }
    return { ...empty, app, locked: true, readable: false, rev }
  }

  /**
   * Clear the persisted focus lock (auto-expire path), but only when `rev`
   * still matches — a concurrent relock (even of the same app) wins.
   * Best-effort; returns whether the lock was cleared.
   */
  private clearStoredFocus(rev?: string): boolean {
    try {
      const db = this.dbRef ?? lazyDb()
      if (rev) {
        const cur = db?.getSetting?.('plugin.audio-mixer.focus.rev')
        if (typeof cur !== 'string' || cur !== rev) return false
      }
      db?.deleteSetting?.('plugin.audio-mixer.focus.app')
      db?.deleteSetting?.('plugin.audio-mixer.focus.title')
      db?.deleteSetting?.('plugin.audio-mixer.focus.rev')
      return true
    } catch {
      return false
    }
  }

  private ensureActive(): void {
    if (this.activeTimer || this.stopped || this.deps.autoPoll === false) return
    if (!this.usage.master && !this.usage.mic && !this.usage.transport && !this.usage.focus) return
    this.activeTimer = setInterval(() => {
      if (this.stopped) return
      void this.syncOnce().catch(() => {})
    }, this.currentDelay)
    unrefTimer(this.activeTimer)
  }

  /** Restart the active interval at the current delay (e.g. after recovery). */
  private recreateActive(): void {
    if (this.deps.autoPoll === false || this.stopped) return
    if (!this.activeTimer) return
    this.stopActive()
    this.ensureActive()
  }

  private ensureSupervisor(): void {
    if (this.supervisorTimer || this.stopped || this.deps.autoPoll === false) return
    this.supervisorTimer = setInterval(() => {
      if (this.stopped) return
      try {
        this.refreshTrackedAndEnsure()
      } catch {
        /* best-effort */
      }
    }, AUDIO_TRACK_REFRESH_MS)
    unrefTimer(this.supervisorTimer)
  }

  private reschedule(): void {
    if (this.stopped || this.deps.autoPoll === false) return
    if (!this.activeTimer) {
      this.ensureActiveWithDelay()
      return
    }
    // Apply the new backoff delay to the running timer.
    this.stopActive()
    this.ensureActiveWithDelay()
  }

  private ensureActiveWithDelay(): void {
    if (this.stopped || this.deps.autoPoll === false) return
    if (!this.usage.master && !this.usage.mic && !this.usage.transport && !this.usage.focus) return
    this.activeTimer = setInterval(() => {
      if (this.stopped) return
      void this.syncOnce().catch(() => {})
    }, this.currentDelay)
    unrefTimer(this.activeTimer)
  }

  private stopActive(): void {
    if (this.activeTimer) {
      clearInterval(this.activeTimer)
      this.activeTimer = null
    }
  }

  private stopSupervisor(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer)
      this.supervisorTimer = null
    }
  }
}

function unrefTimer(t: unknown): void {
  if (typeof (t as any)?.unref === 'function') {
    try {
      ;(t as any).unref()
    } catch {
      /* noop */
    }
  }
}

function lazyDb(): any | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseService } = require('../db')
    return new DatabaseService()
  } catch {
    return null
  }
}

/** Process-wide singleton (server.ts shares it like the HA watcher). */
export const audioStateWatcher = new AudioStateWatcher()

export async function startAudioStateWatcher(dbLike?: any): Promise<void> {
  await audioStateWatcher.start(dbLike)
}

export async function restartAudioStateWatcher(dbLike?: any): Promise<void> {
  await audioStateWatcher.restart(dbLike)
}
