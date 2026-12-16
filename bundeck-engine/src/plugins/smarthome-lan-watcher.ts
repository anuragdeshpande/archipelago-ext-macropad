/**
 * smarthome-lan-watcher.ts — Live external-state sync for smart-home LAN/cloud lights.
 *
 * Problem: `tuya.device`, `tapo.device`, `hue-extra.*`, `govee.*`, `wled.*`,
 * `shelly.shelly` and `nanoleaf.nanoleaf` buttons only updated their `*On`
 * variables when the user pressed the key (press-time `applyExposedResult`).
 * Toggling a physical switch or the vendor app left the buttons stale until
 * the next press.
 *
 * This watcher follows the `homeassistant-watcher.ts` / `audio-state-watcher.ts`
 * pattern instead of a parallel system:
 * - It scans saved buttons for smart-home actions (same DB-scan idea as
 *   `collectHomeAssistantEntities`, see `collectSmartHomeTargets`).
 * - It publishes through the shared `VariableStore`, which already broadcasts
 *   `variable.changed` (topic `variables`) to web + Stream Deck repaint.
 *   No new transport, no new widget protocol: existing looks bound to
 *   `tuyaOn`, `tapoOn`, `hueOn`, `goveeOn`, `wledOn`, `shellyOn`, `nanoleafOn`
 *   flip live on the next broadcast.
 *
 * Poll intervals (documented choice, LAN-storm aware):
 * - FAST_POLL_MS = 15s for Hue (fallback), WLED, Shelly (fallback),
 *   Nanoleaf. These are cheap single LAN HTTP GETs (a few ms each); 15 s
 *   keeps the button lag acceptable and matches the existing widget
 *   `pollMs: 15000` hints in those manifests.
 * - SLOW_POLL_MS = 30s for Tuya, Tapo, Govee. Tuya/Govee are cloud APIs
 *   (Govee rate-limits with 429; the Tuya shared gateway is shared infra),
 *   and every Tapo poll pays a local login handshake. 30 s halves that load
 *   and matches the HA climate 30 s precedent.
 * - Push where the vendor offers it (no polling while the push channel is
 *   healthy): Hue SSE `eventstream` and Shelly Gen2 websocket `NotifyStatus`.
 *   While connected, the periodic poll for that device is skipped; a 30 s
 *   fallback poll stays armed and runs only while the socket is down.
 * - Stagger: each sync cycle sleeps STAGGER_MS (120 ms) between devices so N
 *   buttons never fire N requests in the same millisecond (no LAN storm).
 * - Per-device exponential backoff on unreachable hosts: base -> 2x -> 4x …
 *   capped at MAX_BACKOFF_MS (120 s). A dead host degrades to one probe per
 *   2 min instead of hammering the LAN, and recovers on the next success.
 *
 * Diff + degradation rules:
 * - Only actual changes are published (per-target cache compared first, then
 *   the stored variable so a press-time write that the device later reverts
 *   still converges).
 * - Unparseable/unknown states (`on: null`, `unavailable`, missing payload)
 *   publish nothing: unknown stays unknown, never a stale-wrong guess.
 * - Unreachable hosts publish nothing and never throw: the error is recorded
 *   in status (`lastError`, per-target `failures`) and the daemon keeps
 *   running. Best-effort everywhere.
 *
 * Lifecycle: started from `server.ts` after services init (next to the HA and
 * audio watchers); restarted when smart-home plugin settings change
 * (`plugin-loader.savePluginSettings`). Never throws, never breaks boot.
 */

import { getVariableStore } from '../variables/store'

/** Fast LAN poll (Hue fallback, WLED, Shelly fallback, Nanoleaf). See header. */
export const SMART_HOME_FAST_POLL_MS = 15_000
/** Slow poll (Tuya, Tapo, Govee cloud/login-heavy reads). See header. */
export const SMART_HOME_SLOW_POLL_MS = 30_000
/** Delay between devices inside one sync cycle (no LAN storm). */
export const SMART_HOME_STAGGER_MS = 120
/** Cap for per-device exponential backoff on unreachable hosts. */
export const SMART_HOME_MAX_BACKOFF_MS = 120_000
/** Supervisor tick: re-scan buttons + run due polls. */
export const SMART_HOME_TICK_MS = 5_000

export type SmartHomeIntegration =
  | 'tuya'
  | 'tapo'
  | 'hue'
  | 'govee'
  | 'wled'
  | 'shelly'
  | 'nanoleaf'

export const SMART_HOME_VAR: Record<SmartHomeIntegration, string> = {
  tuya: 'tuyaOn',
  tapo: 'tapoOn',
  hue: 'hueOn',
  govee: 'goveeOn',
  wled: 'wledOn',
  shelly: 'shellyOn',
  nanoleaf: 'nanoleafOn',
}

const FAST: ReadonlySet<SmartHomeIntegration> = new Set(['hue', 'wled', 'shelly', 'nanoleaf'])

export function basePollMsFor(integration: SmartHomeIntegration): number {
  return FAST.has(integration) ? SMART_HOME_FAST_POLL_MS : SMART_HOME_SLOW_POLL_MS
}

export interface SmartHomeTarget {
  /** Stable key: `integration:host/id` (one entry per physical device). */
  key: string
  integration: SmartHomeIntegration
  /** Global `*On` variable this device drives (last change wins, legacy pattern). */
  varName: string
  /** Raw action params from the button (host, ports, ids, tokens…). */
  params: Record<string, unknown>
  /** Poll base for this integration (15 s LAN / 30 s cloud). */
  basePollMs: number
  /** Next eligible poll timestamp (backoff pushes it forward). */
  nextDue: number
  /** Consecutive network failures (drives exponential backoff). */
  failures: number
  /** Last successfully read state (diff cache). */
  lastValue?: boolean
  /** Last error message for this device (status/debug only). */
  lastError: string | null
}

function targetKey(integration: SmartHomeIntegration, parts: Array<unknown>): string {
  const norm = parts
    .map((p) => String(p ?? '').trim().toLowerCase())
    .filter(Boolean)
    .join('/')
  return `${integration}:${norm || 'default'}`
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}

function num(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Scan saved buttons for smart-home actions and return one target per
 * physical device (deduped). Any nesting level, like the HA scan.
 */
export function collectSmartHomeTargets(dbLike: any): SmartHomeTarget[] {
  const byKey = new Map<string, SmartHomeTarget>()
  const add = (integration: SmartHomeIntegration, parts: Array<unknown>, params: Record<string, unknown>): void => {
    const key = targetKey(integration, parts)
    if (byKey.has(key)) return
    byKey.set(key, {
      key,
      integration,
      varName: SMART_HOME_VAR[integration],
      params,
      basePollMs: basePollMsFor(integration),
      nextDue: 0,
      failures: 0,
      lastError: null,
    })
  }
  try {
    const profiles: any[] = dbLike?.getProfiles?.() ?? []
    for (const profile of profiles) {
      let pages: any[] = []
      try {
        pages = dbLike.getPagesByProfile(profile.id) ?? []
      } catch { continue }
      for (const page of pages) {
        let buttons: any[] = []
        try {
          buttons = dbLike.getButtonsByPage(page.id) ?? []
        } catch { continue }
        for (const b of buttons) scanValue((b as any)?.data, add)
      }
    }
  } catch { /* best-effort */ }
  return [...byKey.values()]
}

function scanValue(v: any, add: (i: SmartHomeIntegration, parts: Array<unknown>, params: Record<string, unknown>) => void): void {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const item of v) scanValue(item, add)
    return
  }
  const t = (v as any).type
  const p = ((v as any).parameters ?? {}) as Record<string, unknown>
  if (typeof t === 'string') {
    if (t === 'tuya.device' && str(p.deviceId)) {
      add('tuya', [p.deviceId], { deviceId: str(p.deviceId) })
    } else if (t === 'tapo.device' && (str((p as any).deviceIp) || str((p as any).deviceId))) {
      const id = str((p as any).deviceIp) || str((p as any).deviceId)
      add('tapo', [id, str((p as any).childId)], { deviceIp: id, childId: str((p as any).childId) || undefined })
    } else if ((t === 'hue-extra.toggle' || t === 'hue-extra.brightness' || t === 'hue-extra.color') && str((p as any).lightId)) {
      add('hue', [p.bridgeIp, p.lightId], {
        bridgeIp: str(p.bridgeIp), apiKey: str(p.apiKey), lightId: str((p as any).lightId),
      })
    } else if ((t === 'govee.toggle' || t === 'govee.brightness' || t === 'govee.color') && (str((p as any).device) || str((p as any).deviceId))) {
      const device = str((p as any).device) || str((p as any).deviceId)
      add('govee', [device, p.model], { device, model: str(p.model), apiKey: str((p as any).apiKey) })
    } else if ((t === 'wled.power' || t === 'wled.brightness' || t === 'wled.color' || t === 'wled.effect' || t === 'wled.segment' || t === 'wled.status')) {
      // Host may come from the plugin settings fallback; the reader treats
      // a missing host as unknown (skip) instead of guessing.
      add('wled', [p.host, p.port], { host: str(p.host), port: num(p.port) })
    } else if (t === 'shelly.shelly') {
      add('shelly', [p.host, p.port, (p as any).relay], {
        host: str(p.host), port: num(p.port), relay: (p as any).relay,
      })
    } else if (t === 'nanoleaf.nanoleaf') {
      add('nanoleaf', [p.host, p.port], { host: str(p.host), port: num(p.port), token: str((p as any).token) })
    }
  }
  for (const k of Object.keys(v)) {
    const child = (v as any)[k]
    if (child && typeof child === 'object') scanValue(child, add)
  }
}

/** Reader: resolve the current on/off state. `null` = unknown (skip, no publish). */
export type SmartHomeReader = (target: SmartHomeTarget) => Promise<boolean | null>

export interface SmartHomeWatcherDeps {
  /** Per-integration readers (tests inject fakes; production uses LAN/cloud). */
  readers?: Partial<Record<SmartHomeIntegration, SmartHomeReader>>
  /** Read plugin settings (production: DB `plugin.<id>.<key>`). */
  getSetting?: (key: string) => string | null
  /** Override publish (tests capture; production writes VariableStore). */
  publish?: (varName: string, value: boolean) => Promise<void> | void
  /** Read stored variable (lets the watcher converge press-time writes). */
  readStore?: (name: string) => unknown
  /** Unit tests set false to avoid real timers/sockets. */
  autoPoll?: boolean
  /** Injectable push-socket factories (tests fake Hue SSE / Shelly WS). */
  pushFactories?: {
    hueSubscribe?: (target: SmartHomeTarget, onEvent: (on: boolean) => void) => { close(): void } | null
    shellySubscribe?: (target: SmartHomeTarget, onEvent: (on: boolean) => void) => { close(): void } | null
  }
  /** Injectable clock (tests control due/backoff timing). */
  now?: () => number
  /** Injectable sleep for stagger (tests skip the delay). */
  sleep?: (ms: number) => Promise<void>
  /** Unref-safe setInterval replacement (tests disable). */
  timers?: boolean
}

export interface SmartHomeWatcherStatus {
  tracked: number
  byIntegration: Record<string, number>
  pushConnected: { hue: number; shelly: number }
  lastEventTs: number | null
  lastError: string | null
  failures: number
}

const sleepDefault = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class SmartHomeLanWatcher {
  private targets = new Map<string, SmartHomeTarget>()
  private timer: ReturnType<typeof setInterval> | null = null
  private pushHandles = new Map<string, { close(): void }>()
  private syncing = false
  private lastEventTs: number | null = null
  private lastError: string | null = null
  private dbRef: any | null = null
  private starting = false
  private stopped = false
  private deps: SmartHomeWatcherDeps

  constructor(deps: SmartHomeWatcherDeps = {}) {
    this.deps = deps
  }

  getStatus(): SmartHomeWatcherStatus {
    const byIntegration: Record<string, number> = {}
    let failures = 0
    for (const t of this.targets.values()) {
      byIntegration[t.integration] = (byIntegration[t.integration] ?? 0) + 1
      failures += t.failures
    }
    let hue = 0
    let shelly = 0
    for (const key of this.pushHandles.keys()) {
      if (key.startsWith('hue:')) hue++
      if (key.startsWith('shelly:')) shelly++
    }
    return {
      tracked: this.targets.size,
      byIntegration,
      pushConnected: { hue, shelly },
      lastEventTs: this.lastEventTs,
      lastError: this.lastError,
      failures,
    }
  }

  /** Targets snapshot (tests/debug). */
  getTargets(): SmartHomeTarget[] {
    return [...this.targets.values()]
  }

  async start(dbLike?: any): Promise<void> {
    if (this.starting) return
    this.starting = true
    this.stopped = false
    try {
      if (dbLike) this.dbRef = dbLike
      this.refreshTracked(dbLike ?? this.dbRef)
      this.ensurePush()
      if (this.deps.autoPoll === false) return
      if (this.deps.timers === false) return
      this.ensureTimer()
      // Initial sync so boot state is correct without pressing anything.
      void this.syncDue().catch(() => {})
    } finally {
      this.starting = false
    }
  }

  async restart(dbLike?: any): Promise<void> {
    this.stop()
    await this.start(dbLike ?? this.dbRef ?? undefined)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    for (const h of this.pushHandles.values()) {
      try { h.close() } catch { /* noop */ }
    }
    this.pushHandles.clear()
  }

  refreshTracked(dbLike?: any): void {
    try {
      const db = dbLike ?? this.dbRef ?? lazyDb()
      if (!db) return
      const fresh = collectSmartHomeTargets(db)
      const next = new Map<string, SmartHomeTarget>()
      for (const t of fresh) {
        const prev = this.targets.get(t.key)
        next.set(t.key, prev ?? t)
      }
      // Drop push channels for devices that no longer exist.
      for (const key of this.pushHandles.keys()) {
        if (!next.has(key as string)) {
          try { this.pushHandles.get(key)?.close() } catch { /* noop */ }
          this.pushHandles.delete(key)
        }
      }
      this.targets = next
      if (this.deps.timers !== false) this.ensurePush()
    } catch { /* keep previous */ }
  }

  /**
   * Push-event seam (Hue eventstream / Shelly websocket + tests): an external
   * toggle publishes immediately instead of waiting for the next poll tick.
   * Unknown (`null`) events are ignored, never published as stale-wrong.
   */
  async handlePushEvent(key: string, on: boolean | null): Promise<boolean> {
    if (on == null) return false
    const target = this.targets.get(key)
    if (!target) return false
    return this.applyState(target, on, 'push')
  }

  /** Poll every due target once (also used by tests). Returns publications. */
  async syncDue(nowMs?: number): Promise<number> {
    if (this.syncing) return 0
    this.syncing = true
    try {
      if (this.dbRef) this.refreshTracked(this.dbRef)
      const now = nowMs ?? this.now()
      let updated = 0
      const due = [...this.targets.values()].filter((t) => t.nextDue <= now && !this.pushLive(t))
      // Deterministic device order + stagger: no LAN storm.
      due.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      for (const target of due) {
        const published = await this.syncTarget(target, now)
        if (published) updated++
        const sleep = this.deps.sleep ?? sleepDefault
        if (this.deps.autoPoll !== false) {
          try { await sleep(SMART_HOME_STAGGER_MS) } catch { /* noop */ }
        }
      }
      return updated
    } finally {
      this.syncing = false
    }
  }

  /** Poll one device with diff + per-device backoff. Returns true when published. */
  async syncTarget(target: SmartHomeTarget, nowMs?: number): Promise<boolean> {
    const now = nowMs ?? this.now()
    let value: boolean | null
    try {
      value = await this.read(target)
    } catch (e) {
      this.noteFailure(target, e instanceof Error ? e.message : String(e), now)
      return false
    }
    if (value == null) {
      // Reachable but unknown state: skip without backoff (no stale guess).
      return false
    }
    try {
      return await this.applyState(target, value, 'poll', now)
    } catch (e) {
      // Publishing must never break the loop (e.g. store unavailable).
      this.noteFailure(target, e instanceof Error ? e.message : String(e), now)
      return false
    }
  }

  private async applyState(target: SmartHomeTarget, value: boolean, via: 'poll' | 'push', nowMs?: number): Promise<boolean> {
    const now = nowMs ?? this.now()
    // Diff against the watcher cache first…
    if (target.lastValue === value) {
      // …but converge when a press wrote the variable without the device
      // changing (same double-check as the audio watcher).
      try {
        const stored = this.deps.readStore ? this.deps.readStore(target.varName) : readStoreDefault(target.varName)
        if (stored === value) {
          this.noteSuccess(target, now)
          return false
        }
      } catch { /* fall through to the cache below */ }
      if (target.lastValue === value && !this.deps.readStore) {
        this.noteSuccess(target, now)
        return false
      }
    }
    await this.publish(target.varName, value)
    target.lastValue = value
    this.noteSuccess(target, now)
    this.lastEventTs = Date.now()
    return true
  }

  private noteSuccess(target: SmartHomeTarget, now: number): void {
    target.failures = 0
    target.lastError = null
    target.nextDue = now + target.basePollMs
  }

  private noteFailure(target: SmartHomeTarget, message: string, now: number): void {
    target.failures += 1
    const clipped = String(message ?? 'read failed').slice(0, 200)
    target.lastError = clipped
    this.lastError = `${target.key}: ${clipped}`
    const delay = Math.min(
      target.basePollMs * Math.pow(2, Math.min(target.failures, 3)),
      SMART_HOME_MAX_BACKOFF_MS,
    )
    target.nextDue = now + delay
  }

  private async read(target: SmartHomeTarget): Promise<boolean | null> {
    const override = this.deps.readers?.[target.integration]
    if (override) return override(target)
    switch (target.integration) {
      case 'wled': return readWled(target.params)
      case 'shelly': return readShelly(target.params)
      case 'nanoleaf': return readNanoleaf(target.params, this.setting.bind(this))
      case 'hue': return readHue(target.params, this.setting.bind(this))
      case 'govee': return readGovee(target.params, this.setting.bind(this))
      case 'tuya': return readTuya(target, this.setting.bind(this))
      case 'tapo': return readTapo(target, this.setting.bind(this))
      default: return null
    }
  }

  private async publish(varName: string, value: boolean): Promise<void> {
    if (this.deps.publish) {
      await this.deps.publish(varName, value)
      return
    }
    const store = getVariableStore()
    await store.set(varName, value, { type: 'bool', source: `integration:${varName.replace(/On$/, '')}` })
  }

  private setting(key: string): string | null {
    try {
      if (this.deps.getSetting) return this.deps.getSetting(key)
      const db = this.dbRef ?? lazyDb()
      return db?.getSetting?.(key) ?? null
    } catch {
      return null
    }
  }

  private now(): number {
    try {
      return this.deps.now ? this.deps.now() : Date.now()
    } catch {
      return Date.now()
    }
  }

  /** Push-connected Hue/Shelly devices skip polling (fallback only when down). */
  private pushLive(target: SmartHomeTarget): boolean {
    if (target.integration !== 'hue' && target.integration !== 'shelly') return false
    return this.pushHandles.has(target.key)
  }

  private ensureTimer(): void {
    if (this.timer || this.stopped || this.deps.autoPoll === false || this.deps.timers === false) return
    this.timer = setInterval(() => {
      if (this.stopped) return
      void this.syncDue().catch(() => {})
    }, SMART_HOME_TICK_MS)
    unrefTimer(this.timer)
  }

  private ensurePush(): void {
    if (this.stopped) return
    for (const target of this.targets.values()) {
      if (target.integration !== 'hue' && target.integration !== 'shelly') continue
      if (this.pushHandles.has(target.key)) continue
      try {
        const handle = this.subscribePush(target)
        if (handle) this.pushHandles.set(target.key, handle)
      } catch { /* push is best-effort; polling covers it */ }
    }
  }

  private subscribePush(target: SmartHomeTarget): { close(): void } | null {
    const onEvent = (on: boolean): void => {
      void this.handlePushEvent(target.key, on).catch(() => {})
    }
    try {
      if (target.integration === 'hue') {
        // Injected fakes subscribe even with autoPoll:false (unit tests).
        if (this.deps.pushFactories?.hueSubscribe) return this.deps.pushFactories.hueSubscribe(target, onEvent)
        if (this.deps.autoPoll === false) return null
        return subscribeHueEventstream(target, this.setting.bind(this), onEvent)
      }
      if (this.deps.pushFactories?.shellySubscribe) return this.deps.pushFactories.shellySubscribe(target, onEvent)
      if (this.deps.autoPoll === false) return null
      return subscribeShellyWs(target, onEvent)
    } catch {
      return null
    }
  }
}

function unrefTimer(t: unknown): void {
  if (typeof (t as any)?.unref === 'function') {
    try { (t as any).unref() } catch { /* noop */ }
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

function readStoreDefault(varName: string): unknown {
  try {
    return getVariableStore().get(varName, 'global', '')?.value
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Production readers (LAN/cloud). Each resolves settings fallback
// (`plugin.<id>.<key>`), applies an 8–15 s timeout, returns `null` on
// unknown/unparseable states and throws on unreachable hosts (backoff).
// ---------------------------------------------------------------------------

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function cleanHost(host: string): string {
  return String(host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

function portOf(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid port: "${String(raw)}" (1-65535).`)
  return n
}

async function readWled(params: Record<string, unknown>): Promise<boolean | null> {
  const host = cleanHost(str(params.host) || str((params as any).wledHost))
  if (!host) return null
  const port = portOf((params as any).port, 80)
  const res = await fetchWithTimeout(`http://${host}:${port}/json/state`, { method: 'GET' })
  if (!res.ok) throw new Error(`WLED device returned error ${res.status} (read state)`)
  const json = await res.json().catch(() => null)
  if (!json || typeof json !== 'object') return null
  const on = (json as any).on
  return on === true ? true : on === false ? false : null
}

async function readShelly(params: Record<string, unknown>, getSetting?: (key: string) => string | null): Promise<boolean | null> {
  const host = cleanHost(str(params.host) || (getSetting?.('plugin.shelly.shellyHost') ?? ''))
  if (!host) return null
  const port = portOf((params as any).port ?? getSetting?.('plugin.shelly.shellyPort'), 80)
  const relayRaw = (params as any).relay
  const relay = relayRaw === undefined || relayRaw === '' || relayRaw === null ? 0 : Number(relayRaw)
  const ch = Number.isInteger(relay) && relay >= 0 && relay <= 3 ? relay : 0
  const base = `http://${host}:${port}`
  const gen1 = await fetchWithTimeout(`${base}/status`, { method: 'GET' }).catch(() => null)
  if (gen1 && gen1.status !== 404 && gen1.status < 500) {
    const json = await gen1.json().catch(() => null)
    const ison = Array.isArray((json as any)?.relays) ? (json as any).relays[ch]?.ison : undefined
    if (typeof ison === 'boolean') return ison
    if (json && typeof json === 'object') return null
  }
  const gen2 = await fetchWithTimeout(`${base}/rpc/Switch.GetStatus?id=${ch}`, { method: 'GET' })
  if (gen2.status === 404) throw new Error(`No Shelly relay found at ${base} (both Gen1 and Gen2 endpoints returned 404)`)
  if (!gen2.ok) throw new Error(`The Shelly relay at ${base} returned error ${gen2.status} (read state)`)
  const json = await gen2.json().catch(() => null)
  return typeof (json as any)?.output === 'boolean' ? (json as any).output : null
}

async function readNanoleaf(params: Record<string, unknown>, getSetting: (key: string) => string | null): Promise<boolean | null> {
  const host = cleanHost(str(params.host) || (getSetting('plugin.nanoleaf.nanoleafHost') ?? ''))
  const token = str((params as any).token) || (getSetting('plugin.nanoleaf.token') ?? '')
  if (!host || !token) return null
  const port = portOf((params as any).port ?? getSetting('plugin.nanoleaf.nanoleafPort'), 16021)
  const res = await fetchWithTimeout(`http://${host}:${port}/api/v1/${encodeURIComponent(token)}`, { method: 'GET' })
  if (res.status === 401 || res.status === 403) throw new Error('The Nanoleaf panel rejected the token (401/403)')
  if (!res.ok) throw new Error(`The Nanoleaf panel returned error ${res.status} (read state)`)
  const json = await res.json().catch(() => null)
  const on = (json as any)?.state?.on?.value
  return typeof on === 'boolean' ? on : null
}

async function readHue(params: Record<string, unknown>, getSetting: (key: string) => string | null): Promise<boolean | null> {
  const ip = cleanHost(str((params as any).bridgeIp) || (getSetting('plugin.hue-extra.bridgeIp') ?? ''))
  const key = str((params as any).apiKey) || (getSetting('plugin.hue-extra.apiKey') ?? '')
  const lightId = str((params as any).lightId)
  if (!ip || !key || !lightId) return null
  const res = await fetchWithTimeout(`http://${ip}/api/${key}/lights/${encodeURIComponent(lightId)}`, { method: 'GET' }, 10_000)
  if (res.status === 401 || res.status === 403) throw new Error('Hue bridge rejected the API key (401/403)')
  if (!res.ok) throw new Error(`Hue bridge returned error ${res.status} (read state)`)
  const json = await res.json().catch(() => null)
  const on = (json as any)?.state?.on
  return typeof on === 'boolean' ? on : null
}

async function readGovee(params: Record<string, unknown>, getSetting: (key: string) => string | null): Promise<boolean | null> {
  const apiKey = str((params as any).apiKey) || (getSetting('plugin.govee.apiKey') ?? '')
  const device = str((params as any).device) || str((params as any).deviceId)
  const model = str((params as any).model)
  if (!apiKey || !device || !model) return null
  const base = (process.env.GOVEE_API_BASE ?? '').trim().replace(/\/+$/, '') || 'https://developer-api.govee.com/v1/devices'
  const url = `${base}/state?device=${encodeURIComponent(device)}&model=${encodeURIComponent(model)}`
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: { 'Govee-API-Key': apiKey },
  }, 15_000)
  if (res.status === 401 || res.status === 403) throw new Error('Govee API key rejected (401/403)')
  if (res.status === 429) throw new Error('Govee rate limit exceeded (429)')
  if (!res.ok) throw new Error(`Govee returned error ${res.status} (read state)`)
  const json = await res.json().catch(() => null)
  const props: any[] = Array.isArray((json as any)?.data?.properties) ? (json as any).data.properties : []
  const power = props.find((p) => p && (p.powerState ?? p.power_state ?? p.onOff) !== undefined)
  const raw = power?.powerState ?? power?.power_state ?? power?.onOff
  if (raw === 'on' || raw === true || raw === 1) return true
  if (raw === 'off' || raw === false || raw === 0) return false
  const anyOn = props.find((p) => typeof p?.online === 'boolean')
  void anyOn
  return null
}

async function readTuya(target: SmartHomeTarget, getSetting: (key: string) => string | null): Promise<boolean | null> {
  const deviceId = str((target.params as any).deviceId)
  if (!deviceId) return null
  const accessToken = getSetting('plugin.tuya.accessToken')
  const refreshToken = getSetting('plugin.tuya.refreshToken')
  const endpoint = getSetting('plugin.tuya.endpoint')
  if (!accessToken || !refreshToken || !endpoint) return null
  try {
    const { TuyaPlugin } = await import('./tuya.plugin')
    const ctx = {
      log: () => {},
      getSetting: (k: string) => getSetting(`plugin.tuya.${k}`),
    }
    const plugin = new TuyaPlugin(ctx as any)
    const handlers = plugin.getActionHandlers()
    const run = handlers.get('device')
    if (!run) return null
    const result = await run({ deviceId, action: 'read' }, {})
    if (result?.state === 'on') return true
    if (result?.state === 'off') return false
    return typeof result?.on === 'boolean' ? result.on : null
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e))
  }
}

async function readTapo(target: SmartHomeTarget, getSetting: (key: string) => string | null): Promise<boolean | null> {
  const id = str((target.params as any).deviceIp) || str((target.params as any).deviceId)
  if (!id) return null
  const email = getSetting('plugin.tapo.email')
  const password = getSetting('plugin.tapo.password')
  if (!email || !password) return null
  try {
    const { TapoPlugin } = await import('./tapo.plugin')
    const ctx = {
      log: () => {},
      getSetting: (k: string) => getSetting(`plugin.tapo.${k}`),
    }
    const plugin = new TapoPlugin(ctx as any)
    const run = plugin.getActionHandlers().get('device')
    if (!run) return null
    const result = await run({ deviceIp: id, childId: str((target.params as any).childId) || undefined, action: 'read' }, {})
    if (result?.state === 'on') return true
    if (result?.state === 'off') return false
    return typeof result?.on === 'boolean' ? result.on : null
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e))
  }
}

// ---------------------------------------------------------------------------
// Push transports: Hue SSE eventstream + Shelly Gen2 websocket.
// Both are best-effort: any failure returns null and polling covers the gap.
// ---------------------------------------------------------------------------

/**
 * Hue Bridge v2 SSE eventstream (`GET http://<bridge>/eventstream/clip/v2`,
 * header `hue-application-key`, `Accept: text/event-stream`). Parses
 * `data:` JSON frames and reports the on/off of the tracked v1 light id.
 * Returns null when the bridge does not offer the stream (v1-only bridge,
 * network error): the caller falls back to 15 s polling.
 */
export function subscribeHueEventstream(
  target: SmartHomeTarget,
  getSetting: (key: string) => string | null,
  onEvent: (on: boolean) => void,
): { close(): void } | null {
  try {
    const ip = cleanHost(str((target.params as any).bridgeIp) || (getSetting('plugin.hue-extra.bridgeIp') ?? ''))
    const key = str((target.params as any).apiKey) || (getSetting('plugin.hue-extra.apiKey') ?? '')
    const lightId = str((target.params as any).lightId)
    if (!ip || !key || !lightId) return null
    const controller = new AbortController()
    let closed = false
    void (async () => {
      try {
        const res = await fetch(`http://${ip}/eventstream/clip/v2`, {
          headers: { Accept: 'text/event-stream', 'hue-application-key': key },
          signal: controller.signal,
        })
        if (!res.ok || !res.body) return
        const reader = (res.body as any).getReader?.()
        if (!reader) return
        const decoder = new TextDecoder()
        let buf = ''
        for (;;) {
          if (closed) break
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx: number
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line.startsWith('data:')) continue
            const on = parseHueEventLine(line.slice(5).trim(), lightId)
            if (on != null) {
              try { onEvent(on) } catch { /* noop */ }
            }
          }
        }
      } catch { /* stream down: polling covers it */ }
    })().catch(() => {})
    return { close: () => { closed = true; try { controller.abort() } catch { /* noop */ } } }
  } catch {
    return null
  }
}

/** Extract on/off for one v1 light id from an SSE `data:` JSON frame. Pure. */
export function parseHueEventLine(payload: string, lightId: string): boolean | null {
  try {
    const json: any = JSON.parse(payload)
    const events: any[] = Array.isArray(json) ? json : Array.isArray(json?.events) ? json.events : [json]
    for (const ev of events) {
      const id = str(ev?.id ?? ev?.light_id ?? ev?.resource?.id ?? ev?.data?.id)
      const on = ev?.on?.on ?? ev?.data?.on ?? ev?.state?.on
      if (id && id !== String(lightId)) continue
      if (typeof on === 'boolean') return on
      // Hue v2 wraps light state deeper; scan one level for a boolean `on`.
      if (ev && typeof ev === 'object') {
        for (const v of Object.values(ev)) {
          if (v && typeof v === 'object' && typeof (v as any).on === 'boolean') return (v as any).on
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Shelly Gen2 websocket push (`ws://<host>/rpc`, `NotifyStatus` frames with
 * `params["switch:<relay>"].output`). Gen1 devices speak CoIoT instead of
 * websockets: the factory throws/returns null there and polling covers them.
 */
export function subscribeShellyWs(
  target: SmartHomeTarget,
  onEvent: (on: boolean) => void,
): { close(): void } | null {
  try {
    const host = cleanHost(str((target.params as any).host))
    if (!host) return null
    const relayRaw = (target.params as any).relay
    const relay = relayRaw === undefined || relayRaw === '' || relayRaw === null ? 0 : Number(relayRaw)
    const socket: any = new (globalThis as any).WebSocket(`ws://${host}/rpc`)
    if (!socket || typeof socket.close !== 'function') return null
    socket.onmessage = (ev: any): void => {
      const on = parseShellyNotifyMessage(ev?.data, relay)
      if (on != null) {
        try { onEvent(on) } catch { /* noop */ }
      }
    }
    return { close: () => { try { socket.close() } catch { /* noop */ } } }
  } catch {
    return null
  }
}

/** Extract relay output from a Shelly `NotifyStatus` frame. Pure (null-safe). */
export function parseShellyNotifyMessage(data: unknown, relay: number): boolean | null {
  try {
    const msg: any = typeof data === 'string' ? JSON.parse(data) : data
    if (!msg || typeof msg !== 'object') return null
    const method = str(msg.method ?? msg.event)
    if (method && !/notifystatus/i.test(method)) return null
    const params = msg.params ?? msg.data ?? {}
    const direct = params[`switch:${relay}`]?.output ?? params[`switch:${relay}`]?.ison
    if (typeof direct === 'boolean') return direct
    const sw = params.switch ?? params.switches
    if (sw && typeof sw === 'object') {
      const byId = sw[String(relay)] ?? sw[relay]
      const out = byId?.output ?? byId?.ison
      if (typeof out === 'boolean') return out
    }
    return null
  } catch {
    return null
  }
}

/** Process-wide singleton (server.ts + plugin-loader share it). */
export const smartHomeLanWatcher = new SmartHomeLanWatcher()

export async function startSmartHomeLanWatcher(dbLike?: any): Promise<void> {
  await smartHomeLanWatcher.start(dbLike)
}

export async function restartSmartHomeLanWatcher(dbLike?: any): Promise<void> {
  await smartHomeLanWatcher.restart(dbLike)
}
