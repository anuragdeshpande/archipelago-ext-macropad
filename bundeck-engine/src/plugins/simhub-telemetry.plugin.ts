/**
 * Native SimHub Telemetry Plugin
 * Reads racing telemetry (speed, gear, fuel, pit limiter, flags) over HTTP
 * from a SimHub feed, plus iRacing-style fields when present. Works on any
 * OS: SimHub exposes the data over the network, so no local game install
 * is required. Native SimConnect/MSFS access is Windows-only and is
 * reported through explicit capability flags instead of crashing.
 *
 * Setup: point host/port/path at the JSON endpoint that serves the SimHub
 * telemetry snapshot (or any proxy that forwards SimHub/iRacing fields).
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const SIMHUB_DEFAULT_HOST = 'localhost'
const SIMHUB_DEFAULT_PORT = 8888
const SIMHUB_DEFAULT_PATH = '/api/telemetry'
const REQUEST_TIMEOUT_MS = 10000
const MAX_TIMEOUT_MS = 60000

export interface SimhubConnection {
    host: string
    port: number
    path: string
    url: string
    timeoutMs: number
}

export interface SimhubTelemetry {
    speedKmh: number | null
    speedMph: number | null
    gear: string | null
    fuelPercent: number | null
    fuelRemaining: number | null
    pitLimiter: boolean
    flag: string
    lap: number | null
    position: number | null
}

/** SimConnect/MSFS native bridge is only possible on Windows. Pure. */
export function simconnectSupport(platform: string = process.platform): { supported: boolean; reason: string } {
    if (platform === 'win32') {
        return { supported: true, reason: 'SimConnect runs on Windows (MSFS/iRacing local shared memory).' }
    }
    return { supported: false, reason: `SimConnect is only available on Windows (current platform: ${platform}). Use the SimHub HTTP feed instead.` }
}

/** Base URL of the SimHub JSON feed. Pure. */
export function simhubBaseUrl(host: string, port: number, path: string): string {
    const h = typeof host === 'string' && host.trim() ? host.trim() : SIMHUB_DEFAULT_HOST
    const p = typeof port === 'number' && Number.isFinite(port) && port > 0 ? Math.floor(port) : SIMHUB_DEFAULT_PORT
    let q = typeof path === 'string' && path.trim() ? path.trim() : SIMHUB_DEFAULT_PATH
    if (!q.startsWith('/')) q = `/${q}`
    return `http://${h}:${p}${q}`
}

function asNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value.trim())
        if (Number.isFinite(n)) return n
    }
    return null
}

function firstNumber(obj: Record<string, any>, keys: string[]): number | null {
    for (const k of keys) {
        const n = asNumber(obj?.[k])
        if (n !== null) return n
    }
    return null
}

function firstString(obj: Record<string, any>, keys: string[]): string | null {
    for (const k of keys) {
        const v = obj?.[k]
        if (typeof v === 'string' && v.trim()) return v.trim()
        if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    }
    return null
}

function firstBool(obj: Record<string, any>, keys: string[]): boolean {
    for (const k of keys) {
        const v = obj?.[k]
        if (v === true) return true
        if (v === false || v === null || v === undefined) continue
        if (typeof v === 'number') { if (v !== 0) return true; else continue }
        if (typeof v === 'string') {
            const s = v.trim().toLowerCase()
            if (['1', 'true', 'on', 'yes', 'engaged'].includes(s)) return true
            if (['0', 'false', 'off', 'no', ''].includes(s)) continue
        }
    }
    return false
}

/** iRacing SessionFlags bitmask (subset used for dash lights). */
const FLAG_BITS: Array<[number, string]> = [
    [0x0001, 'checkered'],
    [0x0010, 'red'],
    [0x0008, 'yellow'],
    [0x0002, 'white'],
    [0x0004, 'green'],
    [0x0020, 'blue'],
]

function flagFromBits(bits: number): string | null {
    for (const [mask, flag] of FLAG_BITS) {
        if ((bits & mask) !== 0) return flag
    }
    return null
}

/** Normalize a raw flag value (string name or iRacing bitmask) to a canonical flag. Pure. */
export function normalizeFlag(raw: unknown): string {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        if (raw === 0) return 'none'
        return flagFromBits(Math.floor(raw)) ?? 'unknown'
    }
    if (typeof raw !== 'string') return 'unknown'
    const s = raw.trim().toLowerCase()
    if (!s || ['none', 'clear', 'green', '0'].includes(s)) return s === 'green' ? 'green' : 'none'
    if (s.includes('check')) return 'checkered'
    if (s.includes('red')) return 'red'
    if (s.includes('yellow') || s.includes('caution') || s.includes('full course')) return 'yellow'
    if (s.includes('white')) return 'white'
    if (s.includes('blue')) return 'blue'
    if (s.includes('green')) return 'green'
    if (s.includes('debris') || s.includes('surface')) return 'yellow'
    return 'unknown'
}

/** Fuel level bucket for dash lights. Pure. */
export function fuelState(fuelPercent: number | null): 'ok' | 'low' | 'critical' | 'unknown' {
    if (fuelPercent === null || !Number.isFinite(fuelPercent)) return 'unknown'
    if (fuelPercent < 8) return 'critical'
    if (fuelPercent < 20) return 'low'
    return 'ok'
}

/** Combined discrete state for dynamic icons. Pure. */
export function telemetryState(t: Pick<SimhubTelemetry, 'pitLimiter' | 'flag' | 'fuelPercent'>): string {
    if (t.pitLimiter) return 'pit'
    if (t.flag === 'red') return 'danger'
    if (t.flag === 'yellow') return 'caution'
    if (t.flag === 'checkered') return 'finished'
    const fuel = fuelState(t.fuelPercent)
    if (fuel === 'critical' || fuel === 'low') return 'low-fuel'
    return 'green'
}

/**
 * Normalize a SimHub/iRacing telemetry snapshot. Accepts flat SimHub
 * property bags, iRacing-style keys and payloads nested under
 * `data`/`telemetry`. Null-safe. Pure.
 */
export function parseTelemetry(payload: any): SimhubTelemetry {
    const root = payload && typeof payload === 'object' ? payload : {}
    const obj = (root.data && typeof root.data === 'object' ? root.data
        : root.telemetry && typeof root.telemetry === 'object' ? root.telemetry
        : root) as Record<string, any>

    let speedKmh = firstNumber(obj, ['SpeedKmh', 'speedKmh', 'speed_kmh', 'SpeedKMH'])
    const speedMph = firstNumber(obj, ['SpeedMph', 'speedMph', 'speed_mph'])
    const speedMs = firstNumber(obj, ['Speed', 'speed', 'SpeedMS', 'speed_ms'])
    if (speedKmh === null && speedMph !== null) speedKmh = speedMph * 1.60934
    else if (speedKmh === null && speedMs !== null) speedKmh = speedMs * 3.6
    if (speedKmh !== null) speedKmh = Math.round(speedKmh * 10) / 10

    let gear: string | null = null
    const rawGear = obj.Gear ?? obj.gear
    if (typeof rawGear === 'number' && Number.isFinite(rawGear)) {
        gear = rawGear === -1 ? 'R' : rawGear === 0 ? 'N' : String(Math.floor(rawGear))
    } else if (typeof rawGear === 'string' && rawGear.trim()) {
        const g = rawGear.trim().toUpperCase()
        gear = g === '-1' ? 'R' : g === '0' ? 'N' : rawGear.trim()
    }

    let fuelPercent = firstNumber(obj, ['FuelPercent', 'fuelPercent', 'fuel_pct', 'FuelPct', 'Fuel'])
    const fuelRemaining = firstNumber(obj, ['FuelRemaining', 'fuelRemaining', 'FuelLevel', 'fuelLevel', 'fuel'])
    const fuelCapacity = firstNumber(obj, ['FuelCapacity', 'fuelCapacity', 'FuelMax', 'fuelMax'])
    if (fuelPercent === null && fuelRemaining !== null && fuelCapacity !== null && fuelCapacity > 0) {
        fuelPercent = (fuelRemaining / fuelCapacity) * 100
    }
    if (fuelPercent !== null) fuelPercent = Math.round(fuelPercent * 10) / 10

    const pitLimiter = firstBool(obj, ['PitLimiter', 'pitLimiter', 'PitLimiterOn', 'pitLimiterOn', 'PitSpeedLimiter', 'SpeedLimiter'])
    const flag = normalizeFlag(obj.Flag ?? obj.flag ?? obj.SessionFlag ?? obj.sessionFlag ?? obj.SessionFlags ?? obj.sessionFlags ?? 'none')

    return {
        speedKmh,
        speedMph: speedMph !== null ? Math.round(speedMph * 10) / 10 : (speedKmh !== null ? Math.round((speedKmh / 1.60934) * 10) / 10 : null),
        gear,
        fuelPercent,
        fuelRemaining,
        pitLimiter,
        flag,
        lap: firstNumber(obj, ['Lap', 'lap', 'CurrentLap', 'currentLap', 'LapNumber']),
        position: firstNumber(obj, ['Position', 'position', 'Pos', 'pos']),
    }
}

function connectionProps(): Record<string, any> {
    return {
        host: {
            type: 'string', title: 'SimHub host',
            description: 'Machine serving the SimHub JSON feed (normally localhost)',
            default: 'localhost',
            ui: { component: 'input', type: 'text', placeholder: 'localhost' },
            i18n: { es: { 'title': 'Servidor de SimHub', 'description': 'Equipo que sirve el feed JSON de SimHub (normalmente localhost)', 'placeholder': 'localhost' }, en: { 'title': 'SimHub host', 'description': 'Machine serving the SimHub JSON feed (normally localhost)', 'placeholder': 'localhost' } },
        },
        port: {
            type: 'number', title: 'Feed port',
            description: 'Port of the SimHub JSON endpoint',
            default: 8888, minimum: 1, maximum: 65535,
            ui: { component: 'input', type: 'number', min: 1, max: 65535, placeholder: '8888' },
            i18n: { es: { 'title': 'Puerto del feed', 'description': 'Puerto del endpoint JSON de SimHub', 'placeholder': '8888' }, en: { 'title': 'Feed port', 'description': 'Port of the SimHub JSON endpoint', 'placeholder': '8888' } },
        },
        path: {
            type: 'string', title: 'Feed path',
            description: 'Path of the telemetry snapshot endpoint',
            default: '/api/telemetry',
            ui: { component: 'input', type: 'text', placeholder: '/api/telemetry' },
            i18n: { es: { 'title': 'Ruta del feed', 'description': 'Ruta del endpoint de telemetría', 'placeholder': '/api/telemetry' }, en: { 'title': 'Feed path', 'description': 'Path of the telemetry snapshot endpoint', 'placeholder': '/api/telemetry' } },
        },
        url: {
            type: 'string', title: 'Full URL override',
            description: 'Full feed URL (takes priority over host/port/path; useful for proxies and tests)',
            ui: { component: 'hidden' },
            i18n: { es: { 'title': 'URL completa', 'description': 'URL completa del feed (tiene prioridad sobre servidor/puerto/ruta; útil para proxies y pruebas)' }, en: { 'title': 'Full URL override', 'description': 'Full feed URL (takes priority over host/port/path; useful for proxies and tests)' } },
        },
        timeoutMs: {
            type: 'number', title: 'Timeout (ms)',
            description: 'Maximum wait for the SimHub feed response in milliseconds',
            default: 10000, minimum: 500, maximum: 60000,
            ui: { component: 'hidden' },
            i18n: { es: { 'title': 'Tiempo límite (ms)', 'description': 'Espera máxima de la respuesta del feed de SimHub en milisegundos' }, en: { 'title': 'Timeout (ms)', 'description': 'Maximum wait for the SimHub feed response in milliseconds' } },
        },
    }
}

export class SimhubTelemetryPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const connection = connectionProps()
        return {
            id: 'simhub-telemetry',
            name: 'SimHub Telemetry',
            version: '1.0.0',
            description: 'Race telemetry (speed, gear, fuel, pit limiter, flags) from a SimHub JSON feed; SimConnect pieces are Windows-only',
            i18n: {
                es: {
                    name: 'Telemetría SimHub',
                    description: 'Telemetría de carrera (velocidad, marcha, combustible, limitador de boxes, banderas) desde un feed JSON de SimHub; SimConnect solo en Windows',
                    instructions: 'Para leer la telemetría:\n\n1. Expón los datos de SimHub como JSON por HTTP (host, puerto y ruta configurables; 8888 y /api/telemetry por defecto).\n2. Guarda esos valores aquí o en cada acción. Los parámetros de cada botón tienen prioridad.\n3. Funciona en cualquier sistema operativo: los datos viajan por red, no requieren el juego instalado aquí.\n4. Las piezas nativas SimConnect/MSFS solo existen en Windows: usa "SimConnect status" para ver la capacidad de este equipo.',
                },
                en: {
                    name: 'SimHub Telemetry',
                    description: 'Race telemetry (speed, gear, fuel, pit limiter, flags) from a SimHub JSON feed; SimConnect pieces are Windows-only',
                    instructions: 'To read telemetry:\n\n1. Expose the SimHub data as JSON over HTTP (configurable host, port and path; 8888 and /api/telemetry by default).\n2. Save those values here or on each action. Each button parameters take priority over these values.\n3. It works on any OS: data travels over the network, no local game install is required.\n4. Native SimConnect/MSFS pieces only exist on Windows: use "SimConnect status" to see this machine capabilities.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['network'],
            widgets: [
                { id: 'race', kind: 'text', title: 'Speed / gear / fuel', description: 'Live speed, gear and fuel from the SimHub feed', sourceAction: 'telemetry', refreshMs: 2000 },
            ],
            settingsSchema: {
                type: 'object',
                properties: {
                    host: {
                        type: 'string', title: 'SimHub host',
                        description: 'Machine serving the SimHub JSON feed. Each action parameters take priority over these values.',
                        default: 'localhost',
                        ui: { component: 'input', type: 'text', placeholder: 'localhost' },
                        i18n: { es: { 'title': 'Servidor de SimHub', 'description': 'Equipo que sirve el feed JSON de SimHub. Los parámetros de cada acción tienen prioridad sobre estos valores.', 'placeholder': 'localhost' }, en: { 'title': 'SimHub host', 'description': 'Machine serving the SimHub JSON feed. Each action parameters take priority over these values.', 'placeholder': 'localhost' } },
                    },
                    port: {
                        type: 'number', title: 'Feed port',
                        description: 'Port of the SimHub JSON endpoint',
                        default: 8888, minimum: 1, maximum: 65535,
                        ui: { component: 'input', type: 'number', placeholder: '8888' },
                        i18n: { es: { 'title': 'Puerto del feed', 'description': 'Puerto del endpoint JSON de SimHub', 'placeholder': '8888' }, en: { 'title': 'Feed port', 'description': 'Port of the SimHub JSON endpoint', 'placeholder': '8888' } },
                    },
                    path: {
                        type: 'string', title: 'Feed path',
                        description: 'Path of the telemetry snapshot endpoint',
                        default: '/api/telemetry',
                        ui: { component: 'input', type: 'text', placeholder: '/api/telemetry' },
                        i18n: { es: { 'title': 'Ruta del feed', 'description': 'Ruta del endpoint de telemetría', 'placeholder': '/api/telemetry' }, en: { 'title': 'Feed path', 'description': 'Path of the telemetry snapshot endpoint', 'placeholder': '/api/telemetry' } },
                    },
                },
            },
            instructions: 'To read telemetry:\n\n1. Expose the SimHub data as JSON over HTTP (configurable host, port and path; 8888 and /api/telemetry by default).\n2. Save those values here or on each action. Each button parameters take priority over these values.\n3. It works on any OS: data travels over the network, no local game install is required.\n4. Native SimConnect/MSFS pieces only exist on Windows: use "SimConnect status" to see this machine capabilities.',
            actions: [
                {
                    id: 'telemetry', name: 'Race telemetry',
                    description: 'Read speed, gear, fuel, pit limiter and flag from the SimHub feed (widget source)',
                    i18n: { es: { name: 'Telemetría de carrera', description: 'Lee velocidad, marcha, combustible, limitador de boxes y bandera del feed de SimHub (fuente del widget)' }, en: { name: 'Race telemetry', description: 'Read speed, gear, fuel, pit limiter and flag from the SimHub feed (widget source)' } },
                    icon: 'Gauge',
                    dynamic: true,
                    surface: 'control',
                    component: 'status-cards',
                    pollMs: 2000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [
                        { name: 'simhubSpeed', type: 'number', label: 'Speed (km/h)', i18n: { es: { label: 'Velocidad (km/h)' }, en: { label: 'Speed (km/h)' } } },
                        { name: 'simhubGear', type: 'string', label: 'Gear', i18n: { es: { label: 'Marcha' }, en: { label: 'Gear' } } },
                        { name: 'simhubFuel', type: 'number', label: 'Fuel (%)', i18n: { es: { label: 'Combustible (%)' }, en: { label: 'Fuel (%)' } } },
                    ],
                    states: [
                        { value: 'green', label: 'Green', icon: 'Flag', i18n: { es: { label: 'Verde' }, en: { label: 'Green' } } },
                        { value: 'caution', label: 'Caution', icon: 'TriangleAlert', i18n: { es: { label: 'Precaución' }, en: { label: 'Caution' } } },
                        { value: 'danger', label: 'Danger', icon: 'OctagonAlert', i18n: { es: { label: 'Peligro' }, en: { label: 'Danger' } } },
                        { value: 'pit', label: 'Pit limiter', icon: 'OctagonPause', i18n: { es: { label: 'Limitador de boxes' }, en: { label: 'Pit limiter' } } },
                        { value: 'finished', label: 'Finished', icon: 'FlagOff', i18n: { es: { label: 'Finalizada' }, en: { label: 'Finished' } } },
                        { value: 'low-fuel', label: 'Low fuel', icon: 'Fuel', i18n: { es: { label: 'Poco combustible' }, en: { label: 'Low fuel' } } },
                    ],
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'flag-lights', name: 'Flag and fuel lights',
                    description: 'Read the current flag and the fuel level bucket for dash lights',
                    i18n: { es: { name: 'Banderas y combustible', description: 'Lee la bandera actual y el nivel de combustible para las luces del salpicadero' }, en: { name: 'Flag and fuel lights', description: 'Read the current flag and the fuel level bucket for dash lights' } },
                    icon: 'Flag',
                    states: [
                        { value: 'green', label: 'Green', icon: 'Flag', i18n: { es: { label: 'Verde' }, en: { label: 'Green' } } },
                        { value: 'caution', label: 'Caution', icon: 'TriangleAlert', i18n: { es: { label: 'Precaución' }, en: { label: 'Caution' } } },
                        { value: 'danger', label: 'Danger', icon: 'OctagonAlert', i18n: { es: { label: 'Peligro' }, en: { label: 'Danger' } } },
                        { value: 'pit', label: 'Pit limiter', icon: 'OctagonPause', i18n: { es: { label: 'Limitador de boxes' }, en: { label: 'Pit limiter' } } },
                        { value: 'finished', label: 'Finished', icon: 'FlagOff', i18n: { es: { label: 'Finalizada' }, en: { label: 'Finished' } } },
                        { value: 'low-fuel', label: 'Low fuel', icon: 'Fuel', i18n: { es: { label: 'Poco combustible' }, en: { label: 'Low fuel' } } },
                    ],
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'pit-limiter', name: 'Pit limiter status',
                    description: 'Read whether the pit speed limiter is engaged (control stays in the game)',
                    i18n: { es: { name: 'Estado del limitador', description: 'Lee si el limitador de velocidad de boxes está activado (el control sigue en el juego)' }, en: { name: 'Pit limiter status', description: 'Read whether the pit speed limiter is engaged (control stays in the game)' } },
                    icon: 'OctagonPause',
                    states: [
                        { value: 'on', label: 'Limiter on', icon: 'OctagonPause', i18n: { es: { label: 'Limitador activado' }, en: { label: 'Limiter on' } } },
                        { value: 'off', label: 'Limiter off', icon: 'Play', i18n: { es: { label: 'Limitador desactivado' }, en: { label: 'Limiter off' } } },
                    ],
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'simconnect-status', name: 'SimConnect status',
                    description: 'Check native SimConnect/MSFS availability on this machine (Windows-only)',
                    i18n: { es: { name: 'Estado de SimConnect', description: 'Comprueba la disponibilidad nativa de SimConnect/MSFS en este equipo (solo Windows)' }, en: { name: 'SimConnect status', description: 'Check native SimConnect/MSFS availability on this machine (Windows-only)' } },
                    icon: 'Activity',
                    schema: { type: 'object', properties: {}, required: [] },
                },
                {
                    id: 'device-info', name: 'Feed status',
                    description: 'Check SimHub feed reachability and this machine telemetry capabilities',
                    i18n: { es: { name: 'Estado del feed', description: 'Comprueba el alcance del feed de SimHub y las capacidades de telemetría de este equipo' }, en: { name: 'Feed status', description: 'Check SimHub feed reachability and this machine telemetry capabilities' } },
                    icon: 'Radio',
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('telemetry', this.executeTelemetry.bind(this))
        handlers.set('flag-lights', this.executeFlagLights.bind(this))
        handlers.set('pit-limiter', this.executePitLimiter.bind(this))
        handlers.set('simconnect-status', this.executeSimconnectStatus.bind(this))
        handlers.set('device-info', this.executeDeviceInfo.bind(this))
        return handlers
    }

    private setting(key: string): string | null {
        try {
            const v = this.context.getSetting?.(key)
            return typeof v === 'string' && v.length > 0 ? v : null
        } catch {
            return null
        }
    }

    private resolveConnection(params: any): SimhubConnection {
        const host = (typeof params?.host === 'string' && params.host.trim() ? params.host.trim() : null) ?? this.setting('host') ?? SIMHUB_DEFAULT_HOST
        const rawPort = params?.port ?? (this.setting('port') ? Number(this.setting('port')) : undefined)
        const port = typeof rawPort === 'number' && Number.isFinite(rawPort) && rawPort > 0 ? Math.floor(rawPort) : SIMHUB_DEFAULT_PORT
        const path = (typeof params?.path === 'string' && params.path.trim() ? params.path.trim() : null) ?? this.setting('path') ?? SIMHUB_DEFAULT_PATH
        const url = typeof params?.url === 'string' && params.url.trim() ? params.url.trim() : simhubBaseUrl(host, port, path)
        const rawTimeout = params?.timeoutMs
        const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.min(Math.floor(rawTimeout), MAX_TIMEOUT_MS)
            : REQUEST_TIMEOUT_MS
        return { host, port, path, url, timeoutMs }
    }

    private async fetchSnapshot(conn: SimhubConnection): Promise<any> {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), conn.timeoutMs)
        try {
            this.context.log('info', `SimHub: reading feed ${conn.url}`)
            const response = await fetch(conn.url, { method: 'GET', signal: controller.signal })
            if (!response.ok) {
                throw new Error(`The SimHub feed returned HTTP ${response.status}. Check the host, port and path (is the feed endpoint exposed?).`)
            }
            return await response.json().catch(() => {
                throw new Error('The SimHub feed did not return JSON. Point the action at a JSON telemetry snapshot endpoint.')
            })
        } catch (error) {
            if (error instanceof Error && error.name === 'AbortError') {
                throw new Error(`SimHub feed at ${conn.url} did not answer within ${conn.timeoutMs} ms. Is SimHub running and the feed exposed?`)
            }
            if (error instanceof Error && /SimHub feed|did not return JSON/.test(error.message)) throw error
            throw new Error(`SimHub feed at ${conn.url} is not reachable: ${error instanceof Error ? error.message : String(error)}. Is SimHub running?`)
        } finally {
            clearTimeout(timer)
        }
    }

    private async executeTelemetry(params: any, _context: any): Promise<any> {
        const conn = this.resolveConnection(params)
        const data = parseTelemetry(await this.fetchSnapshot(conn))
        const state = telemetryState(data)
        this.context.log('info', `SimHub: ${data.speedKmh ?? '?'} km/h gear ${data.gear ?? '?'} fuel ${data.fuelPercent ?? '?'}% flag ${data.flag}`, { state })
        return { action: 'telemetry', connected: true, ...data, fuelState: fuelState(data.fuelPercent), state, url: conn.url }
    }

    private async executeFlagLights(params: any, _context: any): Promise<any> {
        const conn = this.resolveConnection(params)
        const data = parseTelemetry(await this.fetchSnapshot(conn))
        return {
            action: 'flag-lights', connected: true,
            flag: data.flag, fuelPercent: data.fuelPercent,
            fuelState: fuelState(data.fuelPercent), pitLimiter: data.pitLimiter,
            state: telemetryState(data), url: conn.url,
        }
    }

    private async executePitLimiter(params: any, _context: any): Promise<any> {
        const conn = this.resolveConnection(params)
        const data = parseTelemetry(await this.fetchSnapshot(conn))
        return {
            action: 'pit-limiter', connected: true,
            pitLimiter: data.pitLimiter, active: data.pitLimiter,
            state: data.pitLimiter ? 'on' : 'off', url: conn.url,
            note: data.pitLimiter
                ? 'Pit limiter is ENGAGED. Disengage it in the game (the feed is read-only).'
                : 'Pit limiter is off. Engage it in the game when entering the pit lane.',
        }
    }

    private async executeSimconnectStatus(_params: any, _context: any): Promise<any> {
        const support = simconnectSupport()
        if (!support.supported) throw new Error(`${support.reason} The SimHub HTTP feed works on any OS — use the "Race telemetry" action.`)
        this.context.log('info', 'SimHub: SimConnect native bridge requested on Windows')
        return {
            action: 'simconnect-status',
            supported: true,
            available: false,
            platform: process.platform,
            note: 'The SimConnect native bridge is not bundled with BunDeck (optional native dependency). Use the SimHub HTTP feed for telemetry on this machine.',
        }
    }

    private async executeDeviceInfo(params: any, _context: any): Promise<any> {
        const conn = this.resolveConnection(params)
        const support = simconnectSupport()
        let reachable = false
        let sample: SimhubTelemetry | null = null
        try {
            sample = parseTelemetry(await this.fetchSnapshot(conn))
            reachable = true
        } catch (error) {
            this.context.log('info', `SimHub: feed not reachable (${error instanceof Error ? error.message : String(error)})`)
        }
        return {
            action: 'device-info',
            platform: process.platform,
            simhub: {
                reachable,
                url: conn.url,
                hint: reachable ? undefined : 'Start SimHub, expose the JSON feed and check host/port/path.',
            },
            simconnect: { supported: support.supported, reason: support.reason, available: false },
            sample,
        }
    }

    public dispose(): void {
        // No persistent state.
    }
}
