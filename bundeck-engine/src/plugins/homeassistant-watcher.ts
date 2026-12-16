/**
 * Home Assistant realtime watcher (daemon side).
 *
 * Problem: the HA plugin only talks REST on demand (button press). External
 * changes (phone app, automation, physical switch) never reach BunDeck, so
 * `ha_*` variables and button icons stay stale until the next press.
 *
 * This watcher keeps a single persistent connection to HA's websocket API:
 *   ws(s)://<baseUrl>/api/websocket
 *   1. wait `auth_required` -> send `{type:"auth",access_token}`
 *   2. wait `auth_ok` -> send `{id, type:"subscribe_events", event_type:"state_changed"}`
 *   3. on `event.state_changed` -> map `new_state.state` to bool and publish
 *      `ha_<domain>_<name>` (+ legacy `homeassistantOn`) via VariableStore,
 *      which already broadcasts `variable.changed` (topic `variables`) to
 *      web + StreamDeck HW repaint.
 *
 * Fallbacks for robustness:
 * - initial REST sync (`GET /api/states`) on (re)connect so boot state is
 *   correct even without pressing anything;
 * - REST poller (15s) while the socket is down, diffing tracked entities.
 *
 * Lifecycle: started from `server.ts` after services init; restarted when
 * plugin settings change (`plugin-loader.savePluginSettings`).
 * Best-effort everywhere: never throws, never breaks daemon boot.
 */

import { haVarNameFor } from '../variables/exposed'
import { getVariableStore } from '../variables/store'

const POLL_MS = 15_000
const PING_MS = 30_000
const MAX_BACKOFF_MS = 30_000

function normalizeBaseUrl(baseUrl: string): string {
  return (baseUrl || '').trim().replace(/\/+$/, '')
}

export function baseUrlToWsUrl(baseUrl: string): string {
  const base = normalizeBaseUrl(baseUrl)
  const http = base.match(/^https?:\/\//i)
    ? base
    : `http://${base}`
  const ws = http.replace(/^http/i, (m) => (m.toLowerCase() === 'https' ? 'wss' : 'ws'))
  return `${ws}/api/websocket`
}

function domainOf(entityId: string): string {
  return String(entityId ?? '').split('.')[0]?.trim().toLowerCase() ?? ''
}

/**
 * Map a raw HA state string to a boolean for icon variables.
 * Mirrors `variables/exposed.ts` + plugin cover/climate helpers:
 * - on/open/opening -> true, off/closed/closing -> false
 * - climate: any active hvac mode -> true, off -> false
 * - unavailable/unknown/empty or non-binary states (sensors) -> null
 */
export function haBoolFromState(entityId: unknown, rawState: unknown): boolean | null {
  const s = String(rawState ?? '').trim().toLowerCase()
  if (!s || s === 'unavailable' || s === 'unknown') return null
  if (s === 'on') return true
  if (s === 'off') return false
  if (s === 'open' || s === 'opening') return true
  if (s === 'closed' || s === 'closing') return false
  const domain = domainOf(String(entityId ?? ''))
  if (domain === 'climate') {
    // climateDiscreteState: off -> off, any other known mode -> on
    return s === 'off' ? false : true
  }
  if (domain === 'cover') {
    // coverDiscreteState without position fallback (WS has real state)
    return null
  }
  return null
}

function maskToken(token: string): string {
  if (!token || token.length <= 8) return '****'
  return `${token.slice(0, 4)}****${token.slice(-4)}`
}

/** Collect entityIds used by saved buttons (any homeassistant.* action). */
export function collectHomeAssistantEntities(dbLike: any): string[] {
  const out = new Set<string>()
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
        for (const b of buttons) {
          scanValue((b as any)?.data, out)
        }
      }
    }
  } catch { /* best-effort */ }
  return [...out]
}

function scanValue(v: any, out: Set<string>): void {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const item of v) scanValue(item, out)
    return
  }
  const t = (v as any).type
  const params = (v as any).parameters
  if (typeof t === 'string' && t.startsWith('homeassistant.') && params && typeof params.entityId === 'string') {
    const id = params.entityId.trim()
    if (id) out.add(id)
  }
  for (const k of Object.keys(v)) {
    const child = (v as any)[k]
    if (child && typeof child === 'object') scanValue(child, out)
  }
}

interface WatcherConfig {
  baseUrl: string
  token: string
}

interface WatcherDeps {
  getSettings?: () => WatcherConfig | null
  fetchStates?: () => Promise<any[]>
  publish?: (entityId: string, value: boolean) => Promise<void>
  /** Unit tests set false to avoid real sockets/timers. */
  autoConnect?: boolean
}

export interface HaWatcherStatus {
  configured: boolean
  connected: boolean
  tracked: number
  lastEventTs: number | null
  lastError: string | null
  retryCount: number
}

export class HomeAssistantWatcher {
  private ws: any | null = null
  private msgId = 1
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private config: WatcherConfig | null = null
  private tracked = new Set<string>()
  private lastValues = new Map<string, boolean>()
  private connected = false
  private lastEventTs: number | null = null
  private lastError: string | null = null
  private retryCount = 0
  private dbRef: any | null = null
  private starting = false
  private stopped = false
  private deps: WatcherDeps

  constructor(deps: WatcherDeps = {}) {
    this.deps = deps
  }

  getStatus(): HaWatcherStatus {
    return {
      configured: !!this.config,
      connected: this.connected,
      tracked: this.tracked.size,
      lastEventTs: this.lastEventTs,
      lastError: this.lastError,
      retryCount: this.retryCount,
    }
  }

  /** Read settings from DB (plugin.homeassistant.baseUrl/token). */
  private readConfig(dbLike?: any): WatcherConfig | null {
    try {
      if (this.deps.getSettings) return this.deps.getSettings()
      const db = dbLike ?? lazyDb()
      if (!db) return null
      const baseUrl = db.getSetting?.('plugin.homeassistant.baseUrl')
      const token = db.getSetting?.('plugin.homeassistant.token')
      if (!baseUrl || !token) return null
      return { baseUrl: normalizeBaseUrl(String(baseUrl)), token: String(token) }
    } catch {
      return null
    }
  }

  async start(dbLike?: any): Promise<void> {
    if (this.starting) return
    this.starting = true
    this.stopped = false
    try {
      if (dbLike) this.dbRef = dbLike
      const cfg = this.readConfig(dbLike ?? this.dbRef)
      if (!cfg) {
        this.config = null
        this.tracked.clear()
        this.stopSocket()
        this.stopPoller()
        return
      }
      const same =
        this.config?.baseUrl === cfg.baseUrl && this.config?.token === cfg.token
      this.config = cfg
      this.refreshTracked(dbLike ?? this.dbRef)
      if (same && this.connected) return
      if (this.deps.autoConnect === false) return
      this.stopSocket()
      this.connect()
      this.ensurePoller()
      // Initial REST sync so boot state is correct without pressing.
      void this.syncAllFromRest().catch(() => {})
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
    this.stopSocket()
    this.stopPoller()
    this.stopPing()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  refreshTracked(dbLike?: any): void {
    try {
      const db = dbLike ?? lazyDb()
      if (!db) return
      const entities = collectHomeAssistantEntities(db)
      this.tracked = new Set(entities)
    } catch { /* keep previous */ }
  }

  /** Entry point for WS `state_changed` events (also used by tests). */
  async handleStateChanged(entityId: string, newState: any): Promise<void> {
    try {
      const id = String(entityId ?? '').trim()
      if (!id) return
      const raw = typeof newState === 'string' ? newState : newState?.state
      const v = haBoolFromState(id, raw)
      if (v == null) return
      // Only publish tracked entities or already-known variables to avoid
      // creating hundreds of rows for an entire HA instance.
      if (!this.shouldPublish(id)) return
      if (this.lastValues.get(id) === v) {
        // Still refresh timestamp? No: avoid WS churn when nothing changed.
      }
      await this.publish(id, v)
      this.lastValues.set(id, v)
      this.lastEventTs = Date.now()
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
    }
  }

  private shouldPublish(entityId: string): boolean {
    if (this.tracked.size === 0) {
      // No buttons yet: only update variables that already exist (created by
      // a previous press) so we don't spam the DB with the whole HA state.
      try {
        const store = getVariableStore()
        const perEntity = haVarNameFor(entityId)
        if (perEntity && store.get(perEntity, 'global', '')) return true
      } catch { /* no store */ }
      return false
    }
    return this.tracked.has(entityId)
  }

  private async publish(entityId: string, value: boolean): Promise<void> {
    if (this.deps.publish) {
      await this.deps.publish(entityId, value)
      return
    }
    const store = getVariableStore()
    const perEntity = haVarNameFor(entityId)
    if (perEntity) {
      await store.set(perEntity, value, { type: 'bool', source: 'integration:homeassistant' })
    }
    // Legacy global (last changed entity wins), keeps old looks working.
    await store.set('homeassistantOn', value, { type: 'bool', source: 'integration:homeassistant' })
  }

  private connect(): void {
    if (!this.config || this.stopped) return
    const url = baseUrlToWsUrl(this.config.baseUrl)
    let socket: any
    try {
      socket = new (globalThis as any).WebSocket(url)
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
      this.scheduleReconnect()
      return
    }
    this.ws = socket
    try {
      socket.onopen = () => {
        // HA starts with auth_required; auth is sent on that message.
      }
      socket.onmessage = (ev: any) => {
        void this.onSocketMessage(ev?.data).catch(() => {})
      }
      socket.onerror = () => {
        // onclose follows; reconnect is handled there.
      }
      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null
          this.connected = false
        }
        if (!this.stopped) {
          this.ensurePoller()
          this.scheduleReconnect()
        }
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
      this.scheduleReconnect()
    }
  }

  private async onSocketMessage(raw: any): Promise<void> {
    let msg: any
    try {
      msg = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch {
      return
    }
    const type = msg?.type
    if (type === 'auth_required') {
      this.send({ type: 'auth', access_token: this.config?.token })
      return
    }
    if (type === 'auth_ok') {
      this.connected = true
      this.retryCount = 0
      this.lastError = null
      this.stopPoller()
      this.startPing()
      const id = this.msgId++
      this.send({ id, type: 'subscribe_events', event_type: 'state_changed' })
      // Re-sync right after (re)connect: covers changes missed offline.
      void this.syncAllFromRest().catch(() => {})
      return
    }
    if (type === 'auth_invalid') {
      this.lastError = `Home Assistant rejected the token (${maskToken(this.config?.token ?? '')}): check the long-lived access token`
      try {
        this.ws?.close?.()
      } catch { /* noop */ }
      // Don't hot-loop on a bad token; retry in 30s (or on settings change).
      this.scheduleReconnect(MAX_BACKOFF_MS)
      return
    }
    if (type === 'event' && msg?.event?.event_type === 'state_changed') {
      const data = msg.event.data ?? {}
      const entityId = data.entity_id
      const newState = data.new_state
      if (entityId && newState) {
        await this.handleStateChanged(entityId, newState)
      }
      return
    }
    // result/pong/etc: ignore (best-effort).
  }

  private send(obj: any): void {
    try {
      this.ws?.send?.(JSON.stringify(obj))
    } catch { /* best-effort */ }
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.stopped) return
    if (this.reconnectTimer) return
    this.retryCount += 1
    const backoff = Math.min(1000 * Math.pow(2, Math.min(this.retryCount, 5)), MAX_BACKOFF_MS)
    const delay = delayMs ?? backoff
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      if (this.dbRef) this.refreshTracked(this.dbRef)
      // Re-read config (token may have been fixed while offline).
      const cfg = this.readConfig(this.dbRef ?? undefined)
      if (cfg) this.config = cfg
      if (!this.config) return
      this.connect()
    }, delay)
  }

  private ensurePoller(): void {
    if (this.pollTimer || this.stopped) return
    // REST fallback while the socket is down.
    this.pollTimer = setInterval(() => {
      if (this.connected) return
      void this.syncAllFromRest().catch(() => {})
    }, POLL_MS)
  }

  private stopPoller(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  private startPing(): void {
    this.stopPing()
    this.pingTimer = setInterval(() => {
      try {
        if (this.connected) this.send({ id: this.msgId++, type: 'ping' })
      } catch { /* noop */ }
    }, PING_MS)
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private stopSocket(): void {
    this.connected = false
    try {
      this.ws?.close?.()
    } catch { /* noop */ }
    this.ws = null
    this.stopPing()
  }

  /** REST full sync with diff: only publishes actual changes. */
  async syncAllFromRest(dbLike?: any): Promise<number> {
    if (!this.config) return 0
    if (dbLike) this.dbRef = dbLike
    if (this.dbRef) this.refreshTracked(this.dbRef)
    let states: any[]
    if (this.deps.fetchStates) {
      states = await this.deps.fetchStates()
    } else {
      const res = await fetch(`${this.config.baseUrl}/api/states`, {
        headers: { Authorization: `Bearer ${this.config.token}` },
      })
      if (!res.ok) {
        if (res.status === 401) {
          this.lastError = 'Home Assistant rejected the token (401): check the long-lived access token'
        }
        return 0
      }
      states = await res.json().catch(() => [])
    }
    if (!Array.isArray(states)) return 0
    let updated = 0
    const byId = new Map<string, any>()
    for (const s of states) {
      if (s && typeof s.entity_id === 'string') byId.set(s.entity_id, s)
    }
    const targets = this.tracked.size > 0 ? [...this.tracked] : [...byId.keys()].filter((id) => this.shouldPublish(id))
    for (const id of targets) {
      const st = byId.get(id)
      if (!st) continue
      const v = haBoolFromState(id, st.state)
      if (v == null) continue
      if (this.lastValues.get(id) === v) continue
      // Avoid flip-flop on first sync when DB already has the value.
      try {
        const store = getVariableStore()
        const perEntity = haVarNameFor(id)
        const current = perEntity ? store.get(perEntity, 'global', '')?.value : undefined
        if (current === v && this.lastValues.get(id) === undefined) {
          this.lastValues.set(id, v)
          continue
        }
      } catch { /* fall through to publish */ }
      await this.publish(id, v)
      this.lastValues.set(id, v)
      updated++
    }
    if (updated > 0) this.lastEventTs = Date.now()
    return updated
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

/** Process-wide singleton (server.ts + plugin-loader share it). */
export const homeAssistantWatcher = new HomeAssistantWatcher()

export async function startHomeAssistantWatcher(dbLike?: any): Promise<void> {
  await homeAssistantWatcher.start(dbLike)
}

export async function restartHomeAssistantWatcher(dbLike?: any): Promise<void> {
  await homeAssistantWatcher.restart(dbLike)
}
