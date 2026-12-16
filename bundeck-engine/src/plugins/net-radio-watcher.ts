/**
 * net-radio-watcher.ts — Live external-state sync for net radio (HA-watcher style).
 *
 * Problem: `net.wifi` / `net.bluetooth` / `net.vpn` buttons only updated
 * their `netWifiOn` / `netBluetoothOn` / `netVpnOn` variables when the user
 * pressed the key (press-time write in `variables/exposed.ts`). Toggling
 * WiFi, Bluetooth or a VPN in the OS settings (or with a hardware switch)
 * left the buttons stale until the next press.
 *
 * This watcher follows the `homeassistant-watcher.ts` pattern instead of a
 * parallel system:
 * - It tracks which buttons actually use net radio actions (same DB scan idea
 *   as `collectHomeAssistantEntities`, see `collectNetUsage` below), keeping
 *   the tracked interface and VPN names so reads stay param-aware.
 * - It publishes through the shared `VariableStore`, which already broadcasts
 *   `variable.changed` (topic `variables`) to web + Stream Deck repaint.
 *   No new transport, no new widget protocol.
 *
 * Mechanism (event-driven where the OS offers it, polling where it does not):
 * - Today all three desktop OSes go through lightweight polling via
 *   `net-radio-provider.ts` (see its capability matrix for what is readable
 *   where). None offers a cheap TS-level event feed without a native binding
 *   (Windows WMI/`WlanRegisterNotification` via FFI, Linux `nmcli monitor` /
 *   D-Bus `PropertiesChanged`, macOS SystemConfiguration callbacks), so
 *   polling is the portable baseline.
 * - Future event sources plug into `notifyExternalChange()` / the
 *   `subscribe` seam: an event triggers an immediate `syncOnce()`, the poll
 *   loop stays as fallback. No busy loops.
 *
 * Polling discipline (no battery/CPU abuse):
 * - NET_ACTIVE_POLL_MS = 5000 while at least one net radio button exists.
 *   Radio switches change rarely (unlike volume sliders), and each tick costs
 *   1+N short OS spawns; 5 s keeps the button lag acceptable without spawn
 *   churn. Windows PowerShell startup (~300 ms) is comfortable at this
 *   cadence (audio needs 3 s for slider feel; radio does not).
 * - NET_TRACK_REFRESH_MS = 15000 supervisor: re-scans saved buttons so adding
 *   the first net button starts polling (and removing the last one stops
 *   it) without a restart. One cheap DB scan; zero OS spawns while idle.
 * - Errors back off exponentially (5 s -> 10 s -> 20 s -> max 30 s, same
 *   ceiling as the HA watcher) and never throw: a missing `nmcli` or a
 *   denied PowerShell must degrade to stale buttons, never a daemon crash.
 *   Unreadable-but-expected states (simulated reads) back off the same way.
 * - Noise-safe: only actual changes are published (diff against the stored
 *   variable, so a press-time write that the OS later reverts still
 *   converges). Unknown reads (`null`) are never published: an unreadable
 *   kind stays at its last known value instead of flipping to a stale wrong
 *   one.
 *
 * Variables published (global scope):
 * - `netWifiOn` (bool, legacy): follows the primary tracked interface
 *   (alphabetically first; the untargeted `default` read when buttons carry
 *   no interface). Deterministic last-known value, never flapping between
 *   interfaces.
 * - `netwifi_<iface>` (bool) per tracked Windows interface name: each button
 *   follows its own interface (HA per-entity style); no cross-talk between
 *   two WiFi buttons.
 * - `netBluetoothOn` (bool): single global, Bluetooth has no per-device param.
 * - `netVpnOn` (bool, legacy): follows the primary tracked VPN name
 *   (alphabetically first), same deterministic rule as WiFi.
 * - `netvpn_<name>` (bool) per tracked VPN connection name: each button
 *   follows its own VPN.
 *
 * Lifecycle: started from `server.ts` after services init (next to the audio
 * watcher). Best-effort everywhere: never throws, never breaks daemon boot.
 */

import {
    DEFAULT_WIFI_KEY,
    readNetRadioState,
    type NetRadioState,
} from './net-radio-provider'
import { netVpnVarFor, netWifiVarFor } from '../variables/exposed'
import { getVariableStore } from '../variables/store'

/** Active poll while net radio buttons exist (see header for why 5 s). */
export const NET_ACTIVE_POLL_MS = 5000
/** Backoff ceiling on repeated read errors (matches the HA watcher). */
export const NET_MAX_BACKOFF_MS = 30_000
/**
 * Tracking refresh while idle or active: re-scans saved buttons so adding
 * the first net button starts polling (and removing the last one stops
 * it) without a daemon restart. 15 s keeps the steady-state cost to one
 * cheap DB scan; the active 5 s poll does its own refresh every tick.
 */
export const NET_TRACK_REFRESH_MS = 15_000

const WIFI_TYPES = new Set(['net.wifi'])
const BLUETOOTH_TYPES = new Set(['net.bluetooth'])
const VPN_TYPES = new Set(['net.vpn'])

export interface NetUsage {
    wifi: boolean
    /** Interface names as written on buttons (may be empty: default read). */
    wifiInterfaces: string[]
    bluetooth: boolean
    /** VPN names as written on buttons. */
    vpnNames: string[]
}

/** Scan saved buttons for net radio actions (any nesting, like the HA scan). */
export function collectNetUsage(dbLike: any): NetUsage {
    const out: NetUsage = { wifi: false, wifiInterfaces: [], bluetooth: false, vpnNames: [] }
    const ifaces = new Set<string>()
    const vpns = new Set<string>()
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
                    scanValue((b as any)?.data, out, ifaces, vpns)
                    if (out.wifi && out.bluetooth && vpns.size > 0) {
                        // Keep scanning: wifi interfaces accumulate per button.
                    }
                }
            }
        }
    } catch {
        /* best-effort */
    }
    out.wifiInterfaces = [...ifaces].sort()
    out.vpnNames = [...vpns].sort()
    return out
}

function scanValue(v: any, out: NetUsage, ifaces: Set<string>, vpns: Set<string>): void {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) {
        for (const item of v) scanValue(item, out, ifaces, vpns)
        return
    }
    const t = (v as any).type
    if (typeof t === 'string') {
        const params = (v as any).parameters
        if (WIFI_TYPES.has(t)) {
            out.wifi = true
            const iface = typeof params?.interface === 'string' ? params.interface.trim() : ''
            if (iface) ifaces.add(iface)
        }
        if (BLUETOOTH_TYPES.has(t)) out.bluetooth = true
        if (VPN_TYPES.has(t)) {
            const name = typeof params?.name === 'string' ? params.name.trim() : ''
            // Buttons without a name cannot be read back; track the kind so
            // the legacy variable still follows other named VPNs, but do not
            // invent a target for the nameless one.
            if (name) {
                vpns.add(name)
            }
        }
    }
    for (const k of Object.keys(v)) {
        const child = (v as any)[k]
        if (child && typeof child === 'object') scanValue(child, out, ifaces, vpns)
    }
}

export interface NetWatcherDeps {
    /** Override the OS read (tests inject a fake feed). */
    readState?: () => Promise<NetRadioState>
    /** Override the publish step (tests capture instead of touching the DB). */
    publish?: (name: string, value: boolean, type: string) => Promise<void> | void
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

export interface NetWatcherStatus {
    active: boolean
    trackedWifi: boolean
    trackedBluetooth: boolean
    trackedVpn: boolean
    wifiInterfaces: string[]
    vpnNames: string[]
    lastEventTs: number | null
    lastError: string | null
    pollMs: number
    simulated: boolean
    source: string | null
}

export class NetRadioWatcher {
    private activeTimer: ReturnType<typeof setInterval> | null = null
    private supervisorTimer: ReturnType<typeof setInterval> | null = null
    private usage: NetUsage = { wifi: false, wifiInterfaces: [], bluetooth: false, vpnNames: [] }
    private lastValues = new Map<string, boolean>()
    private lastEventTs: number | null = null
    private lastError: string | null = null
    private failures = 0
    private currentDelay = NET_ACTIVE_POLL_MS
    private simulated = false
    private source: string | null = null
    private dbRef: any | null = null
    private starting = false
    private stopped = false
    private syncing = false
    private deps: NetWatcherDeps

    constructor(deps: NetWatcherDeps = {}) {
        this.deps = deps
    }

    getStatus(): NetWatcherStatus {
        return {
            active: this.activeTimer != null,
            trackedWifi: this.usage.wifi,
            trackedBluetooth: this.usage.bluetooth,
            trackedVpn: this.usage.vpnNames.length > 0,
            wifiInterfaces: [...this.usage.wifiInterfaces],
            vpnNames: [...this.usage.vpnNames],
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
            this.currentDelay = NET_ACTIVE_POLL_MS
            this.lastError = null
            this.refreshTracked(dbLike ?? this.dbRef)
            if (this.deps.autoPoll === false) return
            this.ensureSupervisor()
            // The supervisor starts active polling when net buttons appear, so
            // a daemon booted with no net buttons still picks them up later.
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
            this.usage = collectNetUsage(db)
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
        if (this.hasTargets()) {
            const wasActive = this.activeTimer != null
            this.ensureActive()
            // Transition idle -> tracked: sync now instead of waiting one tick.
            if (!wasActive) void this.syncOnce().catch(() => {})
        } else {
            this.stopActive()
        }
    }

    /**
     * External-event seam (future `nmcli monitor` / WMI / SC callbacks): an
     * OS event calls this to sync immediately instead of waiting for the
     * next poll tick. Safe to call at any rate: concurrent syncs collapse
     * into one.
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
            if (!this.hasTargets()) {
                this.stopActive()
                return 0
            }
            let state: NetRadioState
            if (this.deps.readState) {
                state = await this.deps.readState()
            } else {
                state = await readNetRadioState(
                    { wifiInterfaces: this.usage.wifiInterfaces, vpnNames: this.usage.vpnNames },
                    this.deps.platform ?? process.platform,
                )
            }
            this.simulated = state.simulated
            this.source = state.source ?? null
            if (state.simulated) {
                // Nothing readable right now (missing tool, unsupported
                // platform): never publish, but back off like a read error
                // instead of spawning failing processes every 5 s forever.
                this.noteSoftFailure('OS net radio state is currently unreadable (missing tool or unsupported platform)')
                return 0
            }
            let updated = 0
            let readReal = false
            // WiFi per tracked interface; the legacy global follows the
            // primary (alphabetically first) interface deterministically so
            // two interfaces never flap it back and forth.
            if (this.usage.wifi) {
                const keys = Object.keys(state.wifi ?? {}).sort()
                const known = keys.filter((k) => typeof state.wifi[k] === 'boolean')
                if (known.length > 0) {
                    readReal = true
                    for (const key of known) {
                        const value = state.wifi[key] as boolean
                        const perVar = key === DEFAULT_WIFI_KEY ? null : netWifiVarFor(key)
                        if (perVar && this.differs(perVar, value)) {
                            await this.publish(perVar, value, 'bool')
                            this.lastValues.set(perVar, value)
                            updated++
                        }
                    }
                    const primary = known[0]
                    const primaryValue = state.wifi[primary] as boolean
                    if (this.differs('netWifiOn', primaryValue)) {
                        await this.publish('netWifiOn', primaryValue, 'bool')
                        this.lastValues.set('netWifiOn', primaryValue)
                        updated++
                    }
                }
            }
            // Bluetooth has no per-device param: one global variable.
            if (this.usage.bluetooth && typeof state.bluetooth === 'boolean') {
                readReal = true
                if (this.differs('netBluetoothOn', state.bluetooth)) {
                    await this.publish('netBluetoothOn', state.bluetooth, 'bool')
                    this.lastValues.set('netBluetoothOn', state.bluetooth)
                    updated++
                }
            }
            // VPN per tracked name; legacy follows the primary name.
            if (this.usage.vpnNames.length > 0) {
                const keys = Object.keys(state.vpn ?? {}).sort()
                const known = keys.filter((k) => typeof state.vpn[k] === 'boolean')
                if (known.length > 0) {
                    readReal = true
                    for (const key of known) {
                        const value = state.vpn[key] as boolean
                        const perVar = netVpnVarFor(key)
                        if (perVar && this.differs(perVar, value)) {
                            await this.publish(perVar, value, 'bool')
                            this.lastValues.set(perVar, value)
                            updated++
                        }
                    }
                    const primary = known[0]
                    const primaryValue = state.vpn[primary] as boolean
                    if (this.differs('netVpnOn', primaryValue)) {
                        await this.publish('netVpnOn', primaryValue, 'bool')
                        this.lastValues.set('netVpnOn', primaryValue)
                        updated++
                    }
                }
            }
            // A successful real read clears failure state even when nothing
            // changed; only the event timestamp waits for an actual publication.
            // Partial reads (some kinds null) still count as success: the
            // unknown kinds are skipped, never published as stale-wrong.
            if (readReal) {
                if (this.failures !== 0 || this.currentDelay !== NET_ACTIVE_POLL_MS || this.lastError !== null) {
                    this.failures = 0
                    this.currentDelay = NET_ACTIVE_POLL_MS
                    this.lastError = null
                    this.recreateActive()
                }
            } else {
                this.noteSoftFailure('OS net radio state is currently unreadable (missing tool or unsupported platform)')
            }
            if (updated > 0) this.lastEventTs = Date.now()
            return updated
        } catch (e) {
            this.lastError = e instanceof Error ? e.message : String(e)
            this.failures++
            // Exponential backoff with the same 30 s ceiling as the HA watcher.
            this.currentDelay = Math.min(
                NET_ACTIVE_POLL_MS * Math.pow(2, Math.min(this.failures, 4)),
                NET_MAX_BACKOFF_MS,
            )
            this.reschedule()
            return 0
        } finally {
            this.syncing = false
        }
    }

    private hasTargets(): boolean {
        return this.usage.wifi || this.usage.bluetooth || this.usage.vpnNames.length > 0
    }

    /** True when the OS reading differs from the stored (or cached) value. */
    private differs(name: string, value: boolean | number): boolean {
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
            NET_ACTIVE_POLL_MS * Math.pow(2, Math.min(this.failures, 4)),
            NET_MAX_BACKOFF_MS,
        )
        this.reschedule()
    }

    private async publish(name: string, value: boolean | number, type: string): Promise<void> {
        if (this.deps.publish) {
            await this.deps.publish(name, value, type)
            return
        }
        const store = getVariableStore()
        await store.set(name, value, { type, source: 'integration:net' })
    }

    private ensureActive(): void {
        if (this.activeTimer || this.stopped || this.deps.autoPoll === false) return
        if (!this.hasTargets()) return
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
        }, NET_TRACK_REFRESH_MS)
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
        if (!this.hasTargets()) return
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
export const netRadioWatcher = new NetRadioWatcher()

export async function startNetRadioWatcher(dbLike?: any): Promise<void> {
    await netRadioWatcher.start(dbLike)
}

export async function restartNetRadioWatcher(dbLike?: any): Promise<void> {
    await netRadioWatcher.restart(dbLike)
}
