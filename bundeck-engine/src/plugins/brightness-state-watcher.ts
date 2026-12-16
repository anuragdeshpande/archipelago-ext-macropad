/**
 * brightness-state-watcher.ts — Live external-state sync for screen brightness.
 *
 * Problem: `display.brightness` buttons only updated the `displayBrightness`
 * variable when the user pressed the key. Changing the brightness with the
 * keyboard Fn keys (or the OS slider / another app) left the buttons stale
 * until the next press.
 *
 * This watcher follows the `audio-state-watcher.ts` pattern:
 * - It tracks which buttons actually use brightness actions (same DB scan
 *   idea as `collectAudioUsage`, see `collectBrightnessUsage` below).
 * - It publishes through the shared `VariableStore`, which already
 *   broadcasts `variable.changed` (topic `variables`) to web + Stream Deck
 *   repaint. No new transport, no new widget protocol.
 *
 * Mechanism (event-driven where the OS offers it, polling where it does not):
 * - All supported OSes go through lightweight polling via
 *   `brightness-state-provider.ts` (see its capability matrix for what is
 *   readable where). None offers a cheap TS-level event feed without a
 *   native binding, so polling is the portable baseline.
 * - Future event sources (WMI event subscription, brightnessctl udev
 *   signals) plug into `notifyExternalChange()` / the `subscribe` seam: an
 *   event triggers an immediate `syncOnce()`, the poll loop stays as
 *   fallback. No busy loops.
 *
 * Polling discipline (no battery/CPU abuse):
 * - ACTIVE_POLL_MS = 5000 while at least one brightness button exists. One
 *   OS read costs 1-2 short process spawns; 5 s keeps the button lag
 *   acceptable without spawn churn (Windows PowerShell startup ~300 ms is
 *   why this is 5 s and not 1 s; brightness moves slower than volume).
 * - TRACK_REFRESH_MS = 15000 supervisor: re-scans saved buttons so adding
 *   the first brightness button starts polling (and removing the last one
 *   stops it) without a restart. One cheap DB scan; zero OS spawns while idle.
 * - Errors back off exponentially (5 s -> 10 s -> 20 s -> max 30 s, same
 *   ceiling as the audio watcher) and never throw: missing `brightnessctl`
 *   or a denied WMI read must degrade to stale buttons, never a daemon crash.
 *   Unreadable-but-expected states (simulated reads) back off the same way.
 * - Noise-safe: values are rounded (int) and only actual changes are
 *   published (diff against the stored variable, so a press-time write that
 *   the OS later reverts still converges). Simulated reads are never
 *   published.
 *
 * Variables published (global scope):
 * - `displayBrightness` (numeric 0-100): only when a brightness button
 *   exists (`display.brightness`, `display.get-brightness`).
 *
 * Lifecycle: started from `server.ts` after services init (next to the audio
 * watcher). Best-effort everywhere: never throws, never breaks daemon boot.
 */

import { readBrightnessState, type BrightnessState } from './brightness-state-provider'
import { getVariableStore } from '../variables/store'

/** Active poll while brightness buttons exist (see header for why 5 s). */
export const BRIGHTNESS_ACTIVE_POLL_MS = 5000
/** Backoff ceiling on repeated read errors (matches the audio watcher). */
export const BRIGHTNESS_MAX_BACKOFF_MS = 30_000
/**
 * Tracking refresh while idle or active: re-scans saved buttons so adding
 * the first brightness button starts polling (and removing the last one
 * stops it) without a daemon restart. 15 s keeps the steady-state cost to
 * one cheap DB scan; the active 5 s poll does its own refresh every tick.
 */
export const BRIGHTNESS_TRACK_REFRESH_MS = 15_000

const BRIGHTNESS_TYPES = new Set(['display.brightness', 'display.get-brightness'])

export interface BrightnessUsage {
  brightness: boolean
}

/** Scan saved buttons for brightness actions (any nesting, like the audio scan). */
export function collectBrightnessUsage(dbLike: any): BrightnessUsage {
  const out: BrightnessUsage = { brightness: false }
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
          if (out.brightness) return out
        }
      }
    }
  } catch {
    /* best-effort */
  }
  return out
}

function scanValue(v: any, out: BrightnessUsage): void {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const item of v) scanValue(item, out)
    return
  }
  const t = (v as any).type
  if (typeof t === 'string') {
    if (BRIGHTNESS_TYPES.has(t)) out.brightness = true
  }
  for (const k of Object.keys(v)) {
    const child = (v as any)[k]
    if (child && typeof child === 'object') scanValue(child, out)
  }
}

export interface BrightnessWatcherDeps {
  /** Override the OS read (tests inject a fake feed). */
  readState?: () => Promise<BrightnessState>
  /** Override the publish step (tests capture instead of touching the DB). */
  publish?: (name: string, value: number, type: string) => Promise<void> | void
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

export interface BrightnessWatcherStatus {
  active: boolean
  trackedBrightness: boolean
  lastEventTs: number | null
  lastError: string | null
  pollMs: number
  simulated: boolean
  source: string | null
}

export class BrightnessStateWatcher {
  private activeTimer: ReturnType<typeof setInterval> | null = null
  private supervisorTimer: ReturnType<typeof setInterval> | null = null
  private usage: BrightnessUsage = { brightness: false }
  private lastValues = new Map<string, number>()
  private lastEventTs: number | null = null
  private lastError: string | null = null
  private failures = 0
  private currentDelay = BRIGHTNESS_ACTIVE_POLL_MS
  private simulated = false
  private source: string | null = null
  private dbRef: any | null = null
  private starting = false
  private stopped = false
  private syncing = false
  private deps: BrightnessWatcherDeps

  constructor(deps: BrightnessWatcherDeps = {}) {
    this.deps = deps
  }

  getStatus(): BrightnessWatcherStatus {
    return {
      active: this.activeTimer != null,
      trackedBrightness: this.usage.brightness,
      lastEventTs: this.lastEventTs,
      lastError: this.lastError,
      pollMs: this.currentDelay,
      simulated: this.simulated,
      source: this.source,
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
      this.currentDelay = BRIGHTNESS_ACTIVE_POLL_MS
      this.lastError = null
      this.refreshTracked(dbLike ?? this.dbRef)
      if (this.deps.autoPoll === false) return
      this.ensureSupervisor()
      // The supervisor starts active polling when brightness buttons appear,
      // so a daemon booted with no brightness buttons still picks them up.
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
      this.usage = collectBrightnessUsage(db)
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
    if (this.usage.brightness) {
      const wasActive = this.activeTimer != null
      this.ensureActive()
      // Transition idle -> tracked: sync now instead of waiting one tick.
      if (!wasActive) void this.syncOnce().catch(() => {})
    } else {
      this.stopActive()
    }
  }

  /**
   * External-event seam (future WMI event subscription / udev signals):
   * an OS event calls this to sync immediately instead of waiting for the
   * next poll tick. Safe to call at any rate: concurrent syncs collapse.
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
      if (!this.usage.brightness) {
        this.stopActive()
        return 0
      }
      let state: BrightnessState
      if (this.deps.readState) {
        state = await this.deps.readState()
      } else {
        state = await readBrightnessState(this.deps.platform ?? process.platform)
      }
      this.simulated = state.simulated
      this.source = state.source ?? null
      if (state.simulated) {
        // Unreadable right now (missing tool, unsupported platform): never
        // publish, but back off like a read error instead of spawning a
        // failing process every 5 s forever.
        this.noteSoftFailure('OS brightness is currently unreadable (missing tool or unsupported platform)')
        return 0
      }
      if (typeof state.level !== 'number' || !Number.isFinite(state.level)) {
        this.noteSoftFailure('OS brightness returned no usable level')
        return 0
      }
      const level = Math.min(100, Math.max(0, Math.round(state.level)))
      // A successful real read clears failure state even when nothing
      // changed; only the event timestamp waits for an actual publication.
      if (this.failures !== 0 || this.currentDelay !== BRIGHTNESS_ACTIVE_POLL_MS || this.lastError !== null) {
        this.failures = 0
        this.currentDelay = BRIGHTNESS_ACTIVE_POLL_MS
        this.lastError = null
        this.recreateActive()
      }
      if (!this.differs('displayBrightness', level)) return 0
      await this.publish('displayBrightness', level, 'numeric')
      this.lastValues.set('displayBrightness', level)
      this.lastEventTs = Date.now()
      return 1
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
      this.failures++
      // Exponential backoff with the same 30 s ceiling as the audio watcher.
      this.currentDelay = Math.min(
        BRIGHTNESS_ACTIVE_POLL_MS * Math.pow(2, Math.min(this.failures, 4)),
        BRIGHTNESS_MAX_BACKOFF_MS,
      )
      this.reschedule()
      return 0
    } finally {
      this.syncing = false
    }
  }

  /** True when the OS reading differs from the stored (or cached) value. */
  private differs(name: string, value: number): boolean {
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
    this.lastError = message
    this.failures++
    this.currentDelay = Math.min(
      BRIGHTNESS_ACTIVE_POLL_MS * Math.pow(2, Math.min(this.failures, 4)),
      BRIGHTNESS_MAX_BACKOFF_MS,
    )
    this.reschedule()
  }

  private async publish(name: string, value: number, type: string): Promise<void> {
    if (this.deps.publish) {
      await this.deps.publish(name, value, type)
      return
    }
    const store = getVariableStore()
    await store.set(name, value, { type, source: 'integration:display' })
  }

  private ensureActive(): void {
    if (this.activeTimer || this.stopped || this.deps.autoPoll === false) return
    if (!this.usage.brightness) return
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
    }, BRIGHTNESS_TRACK_REFRESH_MS)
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
    if (!this.usage.brightness) return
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

/** Process-wide singleton (server.ts shares it like the audio watcher). */
export const brightnessStateWatcher = new BrightnessStateWatcher()

export async function startBrightnessStateWatcher(dbLike?: any): Promise<void> {
  await brightnessStateWatcher.start(dbLike)
}

export async function restartBrightnessStateWatcher(dbLike?: any): Promise<void> {
  await brightnessStateWatcher.restart(dbLike)
}
