/**
 * discord-voice-watcher.ts — Live external-state sync for Discord voice.
 *
 * Problem: `discord.toggle-mute` / `discord.toggle-deafen` buttons only
 * published `discordMuted` / `discordDeafened` when the user pressed the key
 * (optimistic or RPC-read state in `variables/exposed.ts`). Muting or
 * deafening inside the Discord app itself left the buttons stale until the
 * next press.
 *
 * This watcher follows the `homeassistant-watcher.ts` / `audio-state-watcher.ts`
 * pattern instead of a parallel system:
 * - It reuses the existing `DiscordRpcConnection` (pipe IPC first, WS
 *   fallback) and subscribes to `VOICE_SETTINGS_UPDATE`, so Discord pushes
 *   every external mute/deafen change. No polling, no new transport.
 * - It publishes through the shared `VariableStore`, which already broadcasts
 *   `variable.changed` (topic `variables`) to web + Stream Deck repaint.
 *   No new widget protocol.
 *
 * Auth gating: no subscription without an access token. Without a token the
 * watcher stays idle (cheap supervisor only) and never touches the socket.
 * Reconnect uses exponential backoff (1s -> 2s -> ... -> max 30s, same
 * ceiling as the HA watcher) and never throws: Discord closed, expired token
 * or refused subscription all degrade to stale-idle buttons, never a daemon
 * crash. Unknown states are never published (mute/deaf `null` is skipped).
 *
 * Diff discipline: only actual changes are published (compared against the
 * stored variable so a press-time write the app later reverts still
 * converges). On disconnect the tracked variables are marked `unavailable`
 * (unknown) instead of keeping a possibly stale-wrong value; the flag is
 * cleared on the next confirmed state.
 *
 * Variables published (global scope, only while their button kind exists):
 * - `discordMuted`   (bool) — any `discord.toggle-mute` button.
 * - `discordDeafened` (bool) — any `discord.toggle-deafen` button.
 *
 * Lifecycle: started from `server.ts` after services init (next to the HA
 * and audio watchers); restarted when Discord plugin settings change
 * (`plugin-loader.savePluginSettings`). Best-effort everywhere: never throws,
 * never breaks daemon boot.
 */

import { DiscordRpcConnection, DiscordRpcError, resolveDiscordClientId, type RpcVoiceState } from './discord-rpc'
import { getVariableStore } from '../variables/store'

/** Supervisor tick: re-scan buttons + re-read auth, reconnect when due. */
export const DISCORD_VOICE_TRACK_REFRESH_MS = 15_000
/** Backoff ceiling on reconnect (matches the HA watcher). */
export const DISCORD_VOICE_MAX_BACKOFF_MS = 30_000

const MUTE_TYPES = new Set(['discord.toggle-mute'])
const DEAFEN_TYPES = new Set(['discord.toggle-deafen'])

export interface DiscordVoiceUsage {
  mute: boolean
  deafen: boolean
}

/** Scan saved buttons for Discord voice actions (any nesting, HA-scan style). */
export function collectDiscordVoiceUsage(dbLike: any): DiscordVoiceUsage {
  const out: DiscordVoiceUsage = { mute: false, deafen: false }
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
          if (out.mute && out.deafen) return out
        }
      }
    }
  } catch {
    /* best-effort */
  }
  return out
}

function scanValue(v: any, out: DiscordVoiceUsage): void {
  if (!v || typeof v !== 'object') return
  if (Array.isArray(v)) {
    for (const item of v) scanValue(item, out)
    return
  }
  const t = (v as any).type
  if (typeof t === 'string') {
    if (MUTE_TYPES.has(t)) out.mute = true
    if (DEAFEN_TYPES.has(t)) out.deafen = true
  }
  for (const k of Object.keys(v)) {
    const child = (v as any)[k]
    if (child && typeof child === 'object') scanValue(child, out)
  }
}

interface WatcherConfig {
  clientId: string
  accessToken: string
}

export interface DiscordVoiceWatcherDeps {
  /** Override settings read (tests inject auth states). */
  getSettings?: () => WatcherConfig | null
  /** Override the RPC connection factory (tests inject a fake socket). */
  createConnection?: (opts: { clientId: string; accessToken: string }) => Pick<
    DiscordRpcConnection,
    'connect' | 'authenticate' | 'subscribeVoiceSettings' | 'disconnect' | 'lastVoiceState'
  > & { onVoiceSettings?: ((state: RpcVoiceState) => void) | null }
  /** Override the publish step (tests capture instead of touching the DB). */
  publish?: (name: string, value: boolean, type: string) => Promise<void> | void
  /** Override unknown-marking (tests capture instead of touching the DB). */
  markUnknown?: (name: string, unavailable: boolean) => Promise<void> | void
  /**
   * Read the currently stored variable value (production: VariableStore).
   * Lets the watcher converge when a press wrote the variable without
   * Discord changing. Omit (unit tests) for cache-only comparison.
   */
  readStore?: (name: string) => unknown
  /** Unit tests set false to avoid real sockets/timers. */
  autoReconnect?: boolean
}

export interface DiscordVoiceWatcherStatus {
  configured: boolean
  authorized: boolean
  connected: boolean
  trackedMute: boolean
  trackedDeafen: boolean
  subscribed: boolean
  lastEventTs: number | null
  lastError: string | null
  retryCount: number
}

export class DiscordVoiceWatcher {
  private rpc: any = null
  private supervisorTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private usage: DiscordVoiceUsage = { mute: false, deafen: false }
  private config: WatcherConfig | null = null
  private connected = false
  private subscribed = false
  private lastValues = new Map<string, boolean>()
  private lastEventTs: number | null = null
  private lastError: string | null = null
  private retryCount = 0
  private dbRef: any | null = null
  private starting = false
  private stopped = false
  private connecting = false
  private deps: DiscordVoiceWatcherDeps

  constructor(deps: DiscordVoiceWatcherDeps = {}) {
    this.deps = deps
  }

  getStatus(): DiscordVoiceWatcherStatus {
    return {
      configured: !!this.config,
      authorized: !!this.config?.accessToken,
      connected: this.connected,
      trackedMute: this.usage.mute,
      trackedDeafen: this.usage.deafen,
      subscribed: this.subscribed,
      lastEventTs: this.lastEventTs,
      lastError: this.lastError,
      retryCount: this.retryCount,
    }
  }

  /** Read auth from the Discord plugin settings (never subscribes without it). */
  private readConfig(dbLike?: any): WatcherConfig | null {
    try {
      if (this.deps.getSettings) return this.deps.getSettings()
      const db = dbLike ?? lazyDb()
      if (!db) return null
      const settings = typeof db.getPluginSettings === 'function' ? db.getPluginSettings('discord') : {}
      const accessToken = String(settings?.accessToken ?? '').trim()
      if (!accessToken) return null
      const clientId = resolveDiscordClientId(settings?.clientId) ?? ''
      if (!clientId) return null
      return { clientId, accessToken }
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
      this.config = this.readConfig(dbLike ?? this.dbRef)
      this.refreshTracked(dbLike ?? this.dbRef)
      if (this.deps.autoReconnect === false) return
      this.ensureSupervisor()
      // Immediate attempt so an already-authorized daemon follows Discord
      // without waiting for the first supervisor tick.
      void this.ensureActive().catch(() => {})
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
    this.stopSupervisor()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    void this.disconnectRpc()
  }

  refreshTracked(dbLike?: any): void {
    try {
      const db = dbLike ?? this.dbRef ?? lazyDb()
      if (!db) return
      this.usage = collectDiscordVoiceUsage(db)
    } catch {
      /* keep previous */
    }
  }

  /**
   * Re-read auth + usage and connect when everything is due (called by the
   * supervisor tick and after settings saves). Safe to call at any rate:
   * concurrent attempts collapse into one.
   */
  async ensureActive(): Promise<void> {
    if (this.stopped) return
    if (this.dbRef) this.refreshTracked(this.dbRef)
    // Re-read auth every time: a null read means logged out (or revoked),
    // so it clears the cached config instead of keeping a stale token.
    this.config = this.readConfig(this.dbRef ?? undefined)
    // Auth revoked or never granted: no subscription without auth. Drop any
    // live socket so a stale connection cannot publish after logout.
    if (!this.config?.accessToken || !this.config?.clientId) {
      if (this.connected || this.rpc) await this.disconnectRpc()
      return
    }
    if (!this.usage.mute && !this.usage.deafen) return
    if (this.connected && this.subscribed) return
    if (this.connecting) return
    await this.connectLoop()
  }

  /** Entry point for VOICE_SETTINGS_UPDATE pushes (also used by tests). */
  async handleVoiceSettings(state: RpcVoiceState): Promise<void> {
    try {
      let updated = 0
      if (this.usage.mute && typeof state.mute === 'boolean') {
        if (this.differs('discordMuted', state.mute)) {
          await this.publish('discordMuted', state.mute, 'bool')
          this.lastValues.set('discordMuted', state.mute)
          updated++
        }
      }
      if (this.usage.deafen && typeof state.deaf === 'boolean') {
        if (this.differs('discordDeafened', state.deaf)) {
          await this.publish('discordDeafened', state.deaf, 'bool')
          this.lastValues.set('discordDeafened', state.deaf)
          updated++
        }
      }
      // A confirmed state clears a previous unknown flag and any error.
      if (updated > 0) {
        this.lastEventTs = Date.now()
        this.lastError = null
        await this.clearUnknown()
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
    }
  }

  /** True when the Discord push differs from the stored (or cached) value. */
  private differs(name: string, value: boolean): boolean {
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

  private async publish(name: string, value: boolean, type: string): Promise<void> {
    if (this.deps.publish) {
      await this.deps.publish(name, value, type)
      return
    }
    const store = getVariableStore()
    await store.set(name, value, { type, source: 'integration:discord' })
  }

  /**
   * Mark tracked variables unknown when the socket drops (unknown rather
   * than stale-wrong). Cleared on the next confirmed push or seed.
   */
  private async markUnknown(): Promise<void> {
    const names: string[] = []
    if (this.usage.mute) names.push('discordMuted')
    if (this.usage.deafen) names.push('discordDeafened')
    for (const name of names) {
      try {
        if (this.deps.markUnknown) await this.deps.markUnknown(name, true)
        else await getVariableStore().setUnavailable(name, true)
      } catch {
        /* best-effort */
      }
    }
  }

  private async clearUnknown(): Promise<void> {
    const names = [...this.lastValues.keys()]
    for (const name of names) {
      try {
        if (this.deps.markUnknown) await this.deps.markUnknown(name, false)
        else await getVariableStore().setUnavailable(name, false)
      } catch {
        /* best-effort */
      }
    }
  }

  private async connectLoop(): Promise<void> {
    if (this.connecting) return
    this.connecting = true
    try {
      const cfg = this.config
      if (!cfg) return
      if (!this.rpc) {
        this.rpc = this.deps.createConnection
          ? this.deps.createConnection({ clientId: cfg.clientId, accessToken: cfg.accessToken })
          : new DiscordRpcConnection({ clientId: cfg.clientId, accessToken: cfg.accessToken })
      }
      try {
        ;(this.rpc as any).onVoiceSettings = (st: RpcVoiceState) => {
          void this.handleVoiceSettings(st).catch(() => {})
        }
      } catch {
        /* fake without the hook: seed-only */
      }
      await this.rpc.connect()
      try {
        await this.rpc.authenticate(cfg.accessToken)
      } catch (err) {
        await this.disconnectRpc()
        // Auth rejected: retrying hot would spam Discord. Back off hard and
        // surface a clear, actionable error (reauthorize, do not crash).
        if (err instanceof DiscordRpcError && (err.code === 'needs-auth' || err.code === 'token-expired')) {
          this.lastError = `Discord rejected the token (${err.code}): reauthorize with discord.connect`
          this.scheduleReconnect(DISCORD_VOICE_MAX_BACKOFF_MS)
          return
        }
        throw err
      }
      this.connected = true
      this.retryCount = 0
      let seed: any = null
      try {
        seed = await this.rpc.subscribeVoiceSettings()
      } catch (err) {
        // Subscribe refused but auth is fine: keep the socket for future
        // pushes, seed from the last known cache, retry subscribe later.
        this.lastError = err instanceof Error ? err.message : String(err)
        this.subscribed = false
        try {
          const cached = this.readLastVoiceState()
          if (cached) await this.handleVoiceSettings(cached)
        } catch {
          /* seed is best-effort */
        }
        this.scheduleReconnect()
        return
      }
      this.subscribed = true
      this.lastError = null
      // Seed from the subscribe result so boot state is correct even when
      // nothing changed since Discord started.
      try {
        if (seed && typeof seed === 'object') await this.handleVoiceSettings(seed as RpcVoiceState)
        else {
          const cached = this.readLastVoiceState()
          if (cached) await this.handleVoiceSettings(cached)
        }
      } catch {
        /* seed is best-effort */
      }
    } catch (err) {
      this.connected = false
      this.subscribed = false
      this.lastError = err instanceof Error ? err.message : String(err)
      await this.disconnectRpc()
      await this.markUnknown()
      this.scheduleReconnect()
    } finally {
      this.connecting = false
    }
  }

  private async disconnectRpc(): Promise<void> {
    this.connected = false
    this.subscribed = false
    const rpc = this.rpc
    this.rpc = null
    if (rpc) {
      try {
        ;(rpc as any).onVoiceSettings = null
      } catch {
        /* noop */
      }
      try {
        await rpc.disconnect()
      } catch {
        /* noop */
      }
    }
  }

  /** Normalize the connection cache (property on real, method on fakes). */
  private readLastVoiceState(): RpcVoiceState | null {
    try {
      const raw = typeof this.rpc?.lastVoiceState === 'function'
        ? this.rpc.lastVoiceState()
        : this.rpc?.lastVoiceState
      if (raw && (raw.mute !== null || raw.deaf !== null)) return raw as RpcVoiceState
    } catch {
      /* best-effort */
    }
    return null
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.stopped || this.deps.autoReconnect === false) return
    if (this.reconnectTimer) return
    this.retryCount += 1
    const backoff = Math.min(1000 * Math.pow(2, Math.min(this.retryCount, 5)), DISCORD_VOICE_MAX_BACKOFF_MS)
    const delay = delayMs ?? backoff
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.stopped) return
      void this.ensureActive().catch(() => {})
    }, delay)
  }

  private ensureSupervisor(): void {
    if (this.supervisorTimer || this.stopped || this.deps.autoReconnect === false) return
    this.supervisorTimer = setInterval(() => {
      if (this.stopped) return
      void this.ensureActive().catch(() => {})
    }, DISCORD_VOICE_TRACK_REFRESH_MS)
    const t = this.supervisorTimer as unknown as { unref?: () => void }
    if (typeof t?.unref === 'function') {
      try {
        t.unref()
      } catch {
        /* noop */
      }
    }
  }

  private stopSupervisor(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer)
      this.supervisorTimer = null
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

/** Process-wide singleton (server.ts shares it like the HA/audio watchers). */
export const discordVoiceWatcher = new DiscordVoiceWatcher()

export async function startDiscordVoiceWatcher(dbLike?: any): Promise<void> {
  await discordVoiceWatcher.start(dbLike)
}

export async function restartDiscordVoiceWatcher(dbLike?: any): Promise<void> {
  await discordVoiceWatcher.restart(dbLike)
}
