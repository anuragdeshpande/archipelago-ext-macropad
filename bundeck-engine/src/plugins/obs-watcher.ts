/**
 * OBS event-subscription watcher (daemon side).
 *
 * Problem: the OBS plugin only talks on demand (button press opens a short
 * obs-websocket session, runs one request, closes). External changes — user
 * toggles streaming/recording/mute in the OBS UI itself, a hotkey, another
 * client — never reach BunDeck, so `obsStreaming` / `obsRecording` /
 * `obsMuted` variables and button icons stay stale until the next press.
 *
 * This watcher keeps a single persistent obs-websocket v5 connection open:
 *   Hello (op 0) -> Identify (op 1, eventSubscriptions = Outputs|Inputs)
 *   -> Identified (op 2) -> initial state sync (GetStreamStatus,
 *   GetRecordStatus, GetInputMute per tracked source) -> live Event (op 5)
 *   handling (StreamStateChanged, RecordStateChanged, InputMuteStateChanged).
 *
 * It follows the `homeassistant-watcher.ts` / `audio-state-watcher.ts`
 * pattern instead of a parallel system:
 * - It tracks which buttons actually use OBS actions (same DB scan idea as
 *   `collectHomeAssistantEntities`, see `collectObsUsage` below). With no OBS
 *   buttons and no explicit plugin settings the watcher stays idle at zero
 *   cost instead of retrying localhost:4455 forever.
 * - It publishes through the shared `VariableStore`, which already broadcasts
 *   `variable.changed` (topic `variables`) to web + Stream Deck repaint.
 *   No new transport, no new widget protocol.
 *
 * Diff rules (no spam):
 * - Every reading (event or sync response) is compared against the stored
 *   variable value (a press may have written it without OBS changing),
 *   falling back to the watcher's own cache. Only actual changes publish.
 * - Mute events for sources no button uses are ignored, so one OBS instance
 *   with many inputs does not churn the store.
 * - `obsMuted` is a single global (last tracked change wins), matching the
 *   press-time `obs.mute` semantics in `variables/exposed.ts`.
 *
 * Graceful degradation (never crashes the daemon):
 * - OBS closed / unreachable: connection errors schedule a reconnect with
 *   exponential backoff (1s -> 2s -> 4s … capped at 30s, same ceiling as the
 *   HA watcher) and mark the three variables unavailable ("unknown") instead
 *   of leaving stale-wrong values. The unavailable flag clears on the next
 *   successful sync.
 * - Auth failure (close code 4009, or a challenge with no password
 *   configured): recorded in `lastError`, retried slowly (30s) instead of
 *   hot-looping; fixed by saving the right password (settings save restarts
 *   the watcher via `plugin-loader`).
 *
 * Lifecycle: started from `server.ts` after services init (next to the HA
 * and audio watchers); restarted when plugin settings change
 * (`plugin-loader.savePluginSettings` for `obs`). Best-effort everywhere:
 * never throws, never breaks daemon boot.
 */

import { createHash } from 'node:crypto'
import { getVariableStore } from '../variables/store'

/** obs-websocket v5 opcodes we speak. */
const OBS_OP_HELLO = 0
const OBS_OP_IDENTIFY = 1
const OBS_OP_IDENTIFIED = 2
const OBS_OP_EVENT = 5
const OBS_OP_REQUEST = 6
const OBS_OP_REQUEST_RESPONSE = 7

/** obs-websocket v5 EventSubscription bits (see protocol docs). */
const OBS_SUB_INPUTS = 1 << 2
const OBS_SUB_OUTPUTS = 1 << 5
/** Live sync needs output state (stream/record) + input mute state. */
export const OBS_WATCH_SUBSCRIPTIONS = OBS_SUB_INPUTS | OBS_SUB_OUTPUTS

/** Close code sent by obs-websocket v5 when authentication fails. */
const OBS_CLOSE_AUTH_FAILED = 4009
const OBS_RPC_VERSION = 1

const OBS_DEFAULT_HOST = '127.0.0.1'
const OBS_DEFAULT_PORT = 4455
const OBS_SYNC_TIMEOUT_MS = 10_000
const MAX_BACKOFF_MS = 30_000
const TRACK_REFRESH_MS = 15_000

export const OBS_VAR_STREAMING = 'obsStreaming'
export const OBS_VAR_RECORDING = 'obsRecording'
export const OBS_VAR_MUTED = 'obsMuted'
const OBS_WATCH_VARS = [OBS_VAR_STREAMING, OBS_VAR_RECORDING, OBS_VAR_MUTED]

function normalizeHost(host: string | null | undefined): string {
  const h = String(host ?? '').trim()
  return h.length > 0 ? h : OBS_DEFAULT_HOST
}

function normalizePort(port: unknown): number {
  const n = typeof port === 'string' && port.trim() !== '' ? Number(port) : (port as number)
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 65535
    ? Math.floor(n)
    : OBS_DEFAULT_PORT
}

/** Backoff for reconnect attempts (1-based): 1s, 2s, 4s … capped at 30s. */
export function obsReconnectDelayMs(retry: number): number {
  const r = Math.max(1, Math.floor(retry))
  return Math.min(1000 * Math.pow(2, Math.min(r - 1, 5)), MAX_BACKOFF_MS)
}

/**
 * obs-websocket v5 authentication challenge-response.
 *
 * The wire format is DICTATED by the obs-websocket v5 protocol, not a local
 * password-storage choice, so it cannot be replaced with bcrypt/scrypt:
 * authentication = base64(sha256(challenge + base64(sha256(password + salt)))).
 * The server closes the connection (close code 4009) unless the client sends
 * exactly this construction. See "Creating an authentication string" in
 * https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md
 * and the reference client implementation in
 * https://github.com/haganbmj/obs-websocket-js/blob/master/src/utils/authenticationHashing.ts
 * (Base64(SHA256(msg + salt)) then Base64(SHA256(hash + challenge))).
 *
 * This is a transient challenge-response over the local WebSocket session:
 * the password is never stored hashed here, only transformed per handshake.
 * That is why the CodeQL `js/insufficient-password-hash` finding on this
 * function is a false positive (accepted risk, protocol-mandated).
 * Keep the `// codeql[...]` suppression on its own line directly above the
 * hash: the `codeql` token only covers the next line (a trailing comment is ignored).
 */
export function obsComputeAuth(password: string, salt: string, challenge: string): string {
  // codeql[js/insufficient-password-hash]: protocol-mandated SHA-256 challenge-response, not password storage (see above).
  const secret = createHash('sha256').update(password + salt).digest('base64')
  return createHash('sha256').update(secret + challenge).digest('base64')
}

/** Buttons using OBS live state: streaming/recording tracked globally, mute per source. */
export interface ObsUsage {
  stream: boolean
  record: boolean
  /** Exact input names from `obs.mute` buttons. */
  muteSources: string[]
}

/** Scan saved buttons for OBS actions (any nesting, like the HA scan). */
export function collectObsUsage(dbLike: any): ObsUsage {
  const out: ObsUsage = { stream: false, record: false, muteSources: [] }
  const seen = new Set<string>()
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
        for (const b of buttons) scanValue((b as any)?.data, out, seen)
      }
    }
  } catch {
    /* best-effort */
  }
  return out
}

function scanValue(v: any, out: ObsUsage, seen: Set<string>): void {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const item of v) scanValue(item, out, seen)
    return
  }
  const t = (v as any).type
  const params = (v as any).parameters
  if (typeof t === 'string') {
    if (t === 'obs.stream') out.stream = true
    else if (t === 'obs.record') out.record = true
    else if (t === 'obs.mute' && params && typeof params.source === 'string') {
      const name = params.source.trim()
      if (name && !seen.has(name)) {
        seen.add(name)
        out.muteSources.push(name)
      }
    }
  }
  for (const k of Object.keys(v)) {
    const child = (v as any)[k]
    if (child && typeof child === 'object') scanValue(child, out, seen)
  }
}

export interface ObsWatcherConfig {
  host: string
  port: number
  password?: string
}

/** Minimal socket surface: real WebSocket satisfies it, tests inject fakes. */
export interface ObsSocketLike {
  send(data: string): void
  close(): void
  onopen: ((ev?: any) => void) | null
  onmessage: ((ev: any) => void) | null
  onerror: ((ev?: any) => void) | null
  onclose: ((ev?: any) => void) | null
}

interface ObsWatcherDeps {
  getSettings?: () => ObsWatcherConfig | null
  /** Override the publish step (tests capture instead of touching the DB). */
  publish?: (name: string, value: boolean) => Promise<void> | void
  /** Override the unknown-marking step (tests capture instead of touching the DB). */
  markUnknown?: (name: string, unknown: boolean) => Promise<void> | void
  /**
   * Read the currently stored variable value (production: VariableStore).
   * Lets the watcher converge when a press wrote the variable without OBS
   * changing: the reading is compared against the store, not just the
   * watcher's cache. Omit (unit tests) for cache-only comparison.
   */
  readStore?: (name: string) => unknown
  /** Override socket creation (tests inject a fake feed). */
  createSocket?: (url: string) => ObsSocketLike
  /** Override backoff math (tests avoid real waiting). */
  reconnectDelayMs?: (retry: number) => number
  /** Unit tests set false to avoid real sockets/timers. */
  autoConnect?: boolean
  /** Unit tests set false to avoid the tracking supervisor timer. */
  autoTrack?: boolean
}

export interface ObsWatcherStatus {
  configured: boolean
  connected: boolean
  trackedStream: boolean
  trackedRecord: boolean
  trackedSources: string[]
  streaming: boolean | null
  recording: boolean | null
  lastEventTs: number | null
  lastError: string | null
  retryCount: number
}

export class ObsEventWatcher {
  private ws: ObsSocketLike | null = null
  private pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; requestType: string }>()
  private requestCounter = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private supervisorTimer: ReturnType<typeof setInterval> | null = null
  private config: ObsWatcherConfig | null = null
  private usage: ObsUsage = { stream: false, record: false, muteSources: [] }
  private lastValues = new Map<string, boolean>()
  private connected = false
  private identified = false
  private lastEventTs: number | null = null
  private lastError: string | null = null
  private retryCount = 0
  private dbRef: any | null = null
  private starting = false
  private stopped = false
  private deps: ObsWatcherDeps

  constructor(deps: ObsWatcherDeps = {}) {
    this.deps = deps
  }

  getStatus(): ObsWatcherStatus {
    return {
      configured: !!this.config,
      connected: this.connected,
      trackedStream: this.usage.stream,
      trackedRecord: this.usage.record,
      trackedSources: [...this.usage.muteSources],
      streaming: this.lastValues.get(OBS_VAR_STREAMING) ?? null,
      recording: this.lastValues.get(OBS_VAR_RECORDING) ?? null,
      lastEventTs: this.lastEventTs,
      lastError: this.lastError,
      retryCount: this.retryCount,
    }
  }

  /** Read connection settings from DB (plugin.obs.host/port/password). */
  private readConfig(dbLike?: any): { config: ObsWatcherConfig | null; explicit: boolean } {
    try {
      if (this.deps.getSettings) {
        const c = this.deps.getSettings()
        return c ? { config: c, explicit: true } : { config: null, explicit: false }
      }
      const db = dbLike ?? lazyDb()
      const hostRaw = db?.getSetting?.('plugin.obs.host')
      const portRaw = db?.getSetting?.('plugin.obs.port')
      const passwordRaw = db?.getSetting?.('plugin.obs.password')
      const explicit = hostRaw != null || portRaw != null || passwordRaw != null
      const password = typeof passwordRaw === 'string' && passwordRaw.length > 0 ? passwordRaw : undefined
      // Defaults (localhost:4455, no password) always resolve; `explicit`
      // tells idle detection whether the user configured OBS on purpose.
      return {
        config: { host: normalizeHost(hostRaw), port: normalizePort(portRaw), password },
        explicit,
      }
    } catch {
      return { config: null, explicit: false }
    }
  }

  async start(dbLike?: any, opts?: { readStore?: (name: string) => unknown }): Promise<void> {
    if (this.starting) return
    this.starting = true
    this.stopped = false
    try {
      if (dbLike) this.dbRef = dbLike
      if (opts?.readStore) this.deps.readStore = opts.readStore
      const { config } = this.readConfig(dbLike ?? this.dbRef)
      this.config = config
      this.refreshTracked(dbLike ?? this.dbRef)
      // The supervisor always runs (one cheap DB scan per tick, like the
      // audio watcher): adding the first OBS button starts watching, and
      // removing the last one hangs up, without a daemon restart. The
      // socket itself only opens while buttons (or explicit settings plus
      // buttons) need it, so machines without OBS stay at zero cost.
      if (this.deps.autoTrack !== false) this.ensureSupervisor()
      if (this.deps.autoConnect === false) return
      this.refreshTrackedAndEnsure()
    } finally {
      this.starting = false
    }
  }

  async restart(dbLike?: any): Promise<void> {
    this.stop()
    this.stopped = false
    await this.start(dbLike)
  }

  stop(): void {
    this.stopped = true
    this.stopSocket()
    this.stopSupervisor()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  refreshTracked(dbLike?: any): void {
    try {
      const db = dbLike ?? this.dbRef ?? lazyDb()
      if (!db) return
      this.usage = collectObsUsage(db)
    } catch {
      /* keep previous */
    }
  }

  /**
   * Re-scan buttons and connect/disconnect accordingly. Called by the
   * supervisor tick; button-mutation paths can call it too for an immediate
   * reaction instead of waiting for the next tick.
   */
  refreshTrackedAndEnsure(dbLike?: any): void {
    this.refreshTracked(dbLike ?? this.dbRef)
    if (this.deps.autoConnect === false || this.stopped) return
    if (!this.config) {
      const { config } = this.readConfig(this.dbRef ?? undefined)
      if (config) this.config = config
      else return
    }
    if (this.hasUsage()) {
      if (!this.connected && !this.ws) this.connect()
    } else {
      // Last OBS button removed: hang up instead of idling connected.
      this.stopSocket()
    }
  }

  private hasUsage(): boolean {
    return this.usage.stream || this.usage.record || this.usage.muteSources.length > 0
  }

  private connect(): void {
    if (!this.config || this.stopped) return
    const url = `ws://${this.config.host}:${this.config.port}`
    let socket: ObsSocketLike
    try {
      socket = this.deps.createSocket
        ? this.deps.createSocket(url)
        : new (globalThis as any).WebSocket(url)
    } catch (e) {
      this.noteConnectFailure(e instanceof Error ? e.message : String(e))
      return
    }
    this.ws = socket
    this.identified = false
    try {
      socket.onopen = () => {
        // The server starts with Hello; Identify goes out on that message.
      }
      socket.onmessage = (ev: any) => {
        void this.onSocketMessage(ev?.data).catch(() => {})
      }
      socket.onerror = () => {
        // onclose follows; reconnect is handled there.
      }
      socket.onclose = (ev: any) => {
        if (this.ws === socket) {
          this.ws = null
          this.connected = false
          this.identified = false
        }
        if (this.stopped) return
        if (ev?.code === OBS_CLOSE_AUTH_FAILED) {
          this.lastError =
            'OBS rejected the password (close 4009): check the WebSocket server password in the OBS plugin settings'
          // A wrong password never fixes itself: retry slowly (or wait for
          // a settings save, which restarts the watcher).
          this.scheduleReconnect(MAX_BACKOFF_MS)
          return
        }
        this.onDisconnect()
      }
    } catch (e) {
      this.noteConnectFailure(e instanceof Error ? e.message : String(e))
    }
  }

  private noteConnectFailure(message: string): void {
    this.lastError = `Cannot reach OBS: ${message}`
    this.ws = null
    this.connected = false
    if (!this.stopped) {
      // OBS closed: mark unknown rather than leaving stale-wrong values.
      void this.markAllUnknown().catch(() => {})
      this.scheduleReconnect()
    }
  }

  /** Shared disconnect path: unexpected close, never throws. */
  private onDisconnect(): void {
    this.failPending(new Error('OBS connection closed before answering'))
    if (!this.stopped) {
      void this.markAllUnknown().catch(() => {})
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
    if (!msg || typeof msg.op !== 'number') return
    if (msg.op === OBS_OP_HELLO) {
      this.answerHello(msg.d?.authentication)
      return
    }
    if (msg.op === OBS_OP_IDENTIFIED) {
      this.identified = true
      this.connected = true
      this.retryCount = 0
      this.lastError = null
      // Re-sync right after (re)connect: covers changes missed offline.
      void this.syncAllFromObs().catch(() => {})
      return
    }
    if (msg.op === OBS_OP_EVENT) {
      await this.handleObsEvent(msg.d?.eventType, msg.d?.eventData)
      return
    }
    if (msg.op === OBS_OP_REQUEST_RESPONSE) {
      const d = msg.d ?? {}
      const entry = typeof d.requestId === 'string' ? this.pending.get(d.requestId) : undefined
      if (!entry) return
      this.pending.delete(d.requestId)
      const status = d.requestStatus ?? {}
      if (status.result) entry.resolve(d.responseData ?? {})
      else {
        const code = status.code ?? '?'
        const comment = status.comment ? `: ${status.comment}` : ''
        entry.reject(new Error(`OBS rejected "${entry.requestType}" (code ${code})${comment}`))
      }
      return
    }
    // Other opcodes (e.g. RequestBatch): ignore, best-effort.
  }

  private answerHello(auth?: { challenge: string; salt: string }): void {
    const payload: Record<string, any> = {
      rpcVersion: OBS_RPC_VERSION,
      eventSubscriptions: OBS_WATCH_SUBSCRIPTIONS,
    }
    if (auth?.challenge && auth?.salt) {
      const password = this.config?.password
      if (!password) {
        this.lastError =
          'OBS requires a password: set it in the OBS plugin settings (OBS → Tools → WebSocket Server Settings)'
        try {
          this.ws?.close?.()
        } catch {
          /* noop */
        }
        // Wait for the user to configure the password; retry slowly.
        this.scheduleReconnect(MAX_BACKOFF_MS)
        return
      }
      payload.authentication = obsComputeAuth(password, auth.salt, auth.challenge)
    }
    this.send({ op: OBS_OP_IDENTIFY, d: payload })
  }

  /** Entry point for obs-websocket events (also used by tests). */
  async handleObsEvent(eventType: unknown, eventData: any): Promise<void> {
    try {
      const type = String(eventType ?? '')
      if (type === 'StreamStateChanged') {
        const active = eventData?.outputActive
        if (typeof active === 'boolean' && this.usage.stream) {
          await this.publishIfChanged(OBS_VAR_STREAMING, active)
        }
        return
      }
      if (type === 'RecordStateChanged') {
        const active = eventData?.outputActive
        if (typeof active === 'boolean' && this.usage.record) {
          await this.publishIfChanged(OBS_VAR_RECORDING, active)
        }
        return
      }
      if (type === 'InputMuteStateChanged') {
        const name = typeof eventData?.inputName === 'string' ? eventData.inputName : ''
        const muted = eventData?.inputMuted
        // Only tracked sources publish (avoids churning the store with
        // every input in the OBS instance); the global is last-change-wins,
        // matching press-time `obs.mute` semantics.
        if (typeof muted === 'boolean' && name && this.usage.muteSources.includes(name)) {
          await this.publishIfChanged(OBS_VAR_MUTED, muted)
        }
        return
      }
      // Scene changes, transitions, filters…: not tracked (out of scope).
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
    }
  }

  /** Initial + re-connect sync: request current state, diff-publish. */
  async syncAllFromObs(): Promise<number> {
    if (!this.identified) return 0
    let updated = 0
    try {
      if (this.dbRef) this.refreshTracked(this.dbRef)
      if (this.usage.stream) {
        const res = await this.request('GetStreamStatus')
        if (typeof res?.outputActive === 'boolean') {
          updated += (await this.publishIfChanged(OBS_VAR_STREAMING, res.outputActive)) ? 1 : 0
        }
      }
      if (this.usage.record) {
        const res = await this.request('GetRecordStatus')
        if (typeof res?.outputActive === 'boolean') {
          updated += (await this.publishIfChanged(OBS_VAR_RECORDING, res.outputActive)) ? 1 : 0
        }
      }
      for (const source of this.usage.muteSources) {
        try {
          const res = await this.request('GetInputMute', { inputName: source })
          if (typeof res?.inputMuted === 'boolean') {
            updated += (await this.publishIfChanged(OBS_VAR_MUTED, res.inputMuted)) ? 1 : 0
          }
        } catch {
          // Unknown source name (renamed in OBS): skip, keep others fresh.
        }
      }
    } catch (e) {
      // A failed sync (OBS restarted mid-handshake) surfaces via close;
      // record it but never throw out of the background path.
      this.lastError = e instanceof Error ? e.message : String(e)
    }
    return updated
  }

  /**
   * Publish when the OBS reading differs from the stored (or cached) value.
   * Returns true when something was published.
   */
  private async publishIfChanged(name: string, value: boolean): Promise<boolean> {
    let current: unknown
    let haveStore = false
    try {
      if (this.deps.readStore) {
        current = this.deps.readStore(name)
        haveStore = current !== undefined
      }
    } catch {
      /* fall through to the cache */
    }
    if (haveStore ? current === value : this.lastValues.get(name) === value) return false
    await this.publish(name, value)
    this.lastValues.set(name, value)
    this.lastEventTs = Date.now()
    return true
  }

  private async publish(name: string, value: boolean): Promise<void> {
    if (this.deps.publish) {
      await this.deps.publish(name, value)
      return
    }
    const store = getVariableStore()
    await store.set(name, value, { type: 'bool', source: 'integration:obs' })
  }

  /** Mark every known variable unknown so widgets never show stale-wrong state. */
  private async markAllUnknown(): Promise<void> {
    for (const name of OBS_WATCH_VARS) {
      try {
        if (this.deps.markUnknown) {
          await this.deps.markUnknown(name, true)
        } else {
          const store = getVariableStore()
          await store.setUnavailable(name, true)
        }
      } catch {
        /* best-effort: the variable may not exist yet */
      }
    }
  }

  private request(requestType: string, requestData: Record<string, any> = {}): Promise<any> {
    const socket = this.ws
    if (!socket) {
      return Promise.reject(new Error('No OBS connection: is OBS Studio running with the WebSocket server enabled?'))
    }
    this.requestCounter += 1
    const requestId = `bundeck-obs-watch-${Date.now()}-${this.requestCounter}`
    return new Promise<any>((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject, requestType })
      try {
        socket.send(JSON.stringify({ op: OBS_OP_REQUEST, d: { requestType, requestId, requestData } }))
      } catch (err) {
        this.pending.delete(requestId)
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      // A hung OBS must not wedge the sync: time out like a press would.
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(new Error(`OBS did not answer "${requestType}" within ${OBS_SYNC_TIMEOUT_MS} ms`))
        }
      }, OBS_SYNC_TIMEOUT_MS)
      if (typeof (timer as any)?.unref === 'function') {
        try {
          ;(timer as any).unref()
        } catch {
          /* noop */
        }
      }
    })
  }

  private send(obj: any): void {
    try {
      this.ws?.send?.(JSON.stringify(obj))
    } catch {
      /* best-effort */
    }
  }

  private failPending(err: Error): void {
    for (const entry of this.pending.values()) entry.reject(err)
    this.pending.clear()
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.stopped) return
    if (this.reconnectTimer) return
    this.retryCount += 1
    const backoff = (this.deps.reconnectDelayMs ?? obsReconnectDelayMs)(this.retryCount)
    const delay = delayMs ?? backoff
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      if (this.dbRef) this.refreshTracked(this.dbRef)
      // Re-read config (a wrong password may have been fixed while offline).
      const { config } = this.readConfig(this.dbRef ?? undefined)
      if (config) this.config = config
      if (!this.config || !this.hasUsage()) return
      this.connect()
    }, delay)
    unrefTimer(this.reconnectTimer)
  }

  private ensureSupervisor(): void {
    if (this.supervisorTimer || this.stopped || this.deps.autoTrack === false) return
    // Re-scan saved buttons so adding the first OBS button starts watching
    // (and removing the last one hangs up) without a daemon restart. One
    // cheap DB scan; zero socket churn while idle.
    this.supervisorTimer = setInterval(() => {
      if (this.stopped) return
      try {
        this.refreshTrackedAndEnsure()
      } catch {
        /* best-effort */
      }
    }, TRACK_REFRESH_MS)
    unrefTimer(this.supervisorTimer)
  }

  private stopSupervisor(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer)
      this.supervisorTimer = null
    }
  }

  private stopSocket(): void {
    this.connected = false
    this.identified = false
    this.failPending(new Error('OBS watcher stopped'))
    try {
      this.ws?.close?.()
    } catch {
      /* noop */
    }
    this.ws = null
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

/** Process-wide singleton (server.ts + plugin-loader share it). */
export const obsEventWatcher = new ObsEventWatcher()

export async function startObsEventWatcher(dbLike?: any): Promise<void> {
  await obsEventWatcher.start(dbLike)
}

export async function restartObsEventWatcher(dbLike?: any): Promise<void> {
  await obsEventWatcher.restart(dbLike)
}
