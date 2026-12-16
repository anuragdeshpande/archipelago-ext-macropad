/**
 * Native Shelly Plugin
 * Controls Shelly relays over the local LAN via plain HTTP
 * (no cloud, no extra hardware): Gen1 HTTP (/relay, /status) with a Gen2
 * RPC fallback (/rpc/Switch.Set, /rpc/Switch.GetStatus): power and live
 * wattage.
 *
 * Flow:
 * 1. Join the relay to the same LAN as this daemon (fixed IPs help).
 * 2. Save the Shelly IP in the plugin settings.
 * 3. Use the actions per device.
 *
 * Transport: plain fetch with an 8s timeout. A missing device fails fast
 * with a readable error instead of hanging the daemon.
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

const REQUEST_TIMEOUT_MS = 8000
const DEFAULT_SHELLY_PORT = 80

/** Shelly relay channel, 0-3. Pure. */
export function shellyRelay(value: unknown): number {
    const ch = value === undefined || value === '' || value === null ? 0 : Number(value)
    if (!Number.isInteger(ch) || ch < 0 || ch > 3) {
        throw new Error(`Invalid relay channel: "${value}". Use an integer from 0 to 3.`)
    }
    return ch
}

/** Normalize a Gen1 /status payload for one relay. Pure (null-safe). */
export function parseShellyGen1Status(json: any, relay: number): { on: boolean | null; powerW: number | null } {
    const relays = Array.isArray(json?.relays) ? json.relays : []
    const meters = Array.isArray(json?.meters) ? json.meters : []
    const ison = relays?.[relay]?.ison
    const power = meters?.[relay]?.power
    return {
        on: typeof ison === 'boolean' ? ison : null,
        powerW: typeof power === 'number' ? power : null,
    }
}

/** Normalize a Gen2 Switch.GetStatus payload. Pure (null-safe). */
export function parseShellyGen2Status(json: any): { on: boolean | null; powerW: number | null } {
    return {
        on: typeof json?.output === 'boolean' ? json.output : null,
        powerW: typeof json?.apower === 'number' ? json.apower : null,
    }
}

function normalizeHost(host: string): string {
    return String(host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

function baseUrlOf(host: string, port: number): string {
    const clean = normalizeHost(host)
    if (!clean) throw new Error('A device host is required: set it in the plugin settings or in host (e.g. 192.168.1.50).')
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: "${port}" (1-65535).`)
    }
    return `http://${clean}:${port}`
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        return await fetch(url, { ...init, signal: controller.signal })
    } finally {
        clearTimeout(timer)
    }
}

export class ShellyPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const shellyHostProp = {
            type: 'string', title: 'Shelly host',
            description: 'Relay IP on your LAN (settings value is used when omitted)',
            ui: { component: 'input', type: 'text', placeholder: '192.168.1.52' },
            i18n: {
                es: { title: 'Servidor Shelly', description: 'IP del relé en tu LAN (si se omite se usa la de ajustes)', placeholder: '192.168.1.52' },
                en: { title: 'Shelly host', description: 'Relay IP on your LAN (settings value is used when omitted)', placeholder: '192.168.1.52' },
            },
        }
        return {
            id: 'shelly',
            name: 'Shelly',
            version: '1.0.0',
            description: 'Control Shelly relays on your local network over HTTP: power, toggle, read state and power metering',
            i18n: {
                es: {
                    name: 'Shelly',
                    description: 'Controla relés Shelly en tu red local por HTTP: encendido, alternar, leer estado y medir consumo',
                    instructions: 'Relés por red local (sin nube).\n\n1. Conecta el relé a la misma LAN que este equipo (IP fija recomendada).\n2. Guarda su IP en los ajustes (puerto 80 salvo que lo cambiaras; vale Gen1 y Gen2).\n3. Usa las acciones para encender, alternar, leer estado o medir consumo.',
                },
                en: {
                    name: 'Shelly',
                    description: 'Control Shelly relays on your local network over HTTP: power, toggle, read state and power metering',
                    instructions: 'Relays over the local network (no cloud).\n\n1. Join the relay to the same LAN as this machine (static IP recommended).\n2. Save its IP in the settings (port 80 unless you changed it; Gen1 and Gen2 both work).\n3. Use the actions to switch, toggle, read state or meter power.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    shellyHost: {
                        type: 'string', title: 'Shelly host',
                        description: 'Relay IP on your LAN',
                        ui: { component: 'input', type: 'text', placeholder: '192.168.1.52' },
                        i18n: {
                            es: { title: 'Servidor Shelly', description: 'IP del relé en tu LAN', placeholder: '192.168.1.52' },
                            en: { title: 'Shelly host', description: 'Relay IP on your LAN', placeholder: '192.168.1.52' },
                        },
                    },
                    shellyPort: {
                        type: 'number', title: 'Shelly port', description: 'Relay web port (80 by default)',
                        default: DEFAULT_SHELLY_PORT,
                        ui: { component: 'input', type: 'number', placeholder: '80' },
                        i18n: {
                            es: { title: 'Puerto Shelly', description: 'Puerto web del relé (80 por defecto)', placeholder: '80' },
                            en: { title: 'Shelly port', description: 'Relay web port (80 by default)', placeholder: '80' },
                        },
                    },
                },
            },
            instructions: 'Relays over the local network (no cloud).\n\n1. Join the relay to the same LAN as this machine (static IP recommended).\n2. Save its IP in the settings (port 80 unless you changed it; Gen1 and Gen2 both work).\n3. Use the actions to switch, toggle, read state or meter power.',
            widgets: [
                { id: 'shelly-power', kind: 'text', title: 'Relay power', description: 'Shelly relay state and wattage', sourceAction: 'shelly', refreshMs: 15000 },
            ],
            actions: [
                {
                    id: 'shelly', name: 'Relay control', icon: 'Plug',
                    description: 'Drive a Shelly relay: power, toggle, read state or meter wattage',
                    i18n: { es: { name: 'Control de relé', description: 'Maneja un relé Shelly: encendido, alternar, leer estado o medir consumo' }, en: { name: 'Relay control', description: 'Drive a Shelly relay: power, toggle, read state or meter wattage' } },
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [{ name: 'shellyOn', type: 'bool', label: 'Shelly relay on', i18n: { es: { label: 'Relé Shelly encendido' }, en: { label: 'Shelly relay on' } } }],
                    states: [
                        { value: 'on', label: 'On', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Off', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            host: shellyHostProp,
                            port: {
                                type: 'number', title: 'Shelly port', description: 'Relay web port (80 by default)',
                                default: DEFAULT_SHELLY_PORT,
                                ui: { component: 'input', type: 'number', placeholder: '80' },
                                i18n: {
                                    es: { title: 'Puerto Shelly', description: 'Puerto web del relé (80 por defecto)', placeholder: '80' },
                                    en: { title: 'Shelly port', description: 'Relay web port (80 by default)', placeholder: '80' },
                                },
                            },
                            relay: {
                                type: 'integer', title: 'Relay channel',
                                description: 'Relay output channel (0 for single relays)',
                                minimum: 0, maximum: 3, default: 0,
                                ui: { component: 'input', type: 'number', placeholder: '0' },
                                i18n: {
                                    es: { title: 'Canal del relé', description: 'Canal de salida del relé (0 en relés simples)', placeholder: '0' },
                                    en: { title: 'Relay channel', description: 'Relay output channel (0 for single relays)', placeholder: '0' },
                                },
                            },
                            action: {
                                type: 'string', title: 'Relay action',
                                description: 'What to do with the relay',
                                enum: ['on', 'off', 'toggle', 'read', 'power'], default: 'toggle',
                                ui: {
                                    component: 'chips',
                                    options: [
                                        { value: 'on', label: 'Turn on' },
                                        { value: 'off', label: 'Turn off' },
                                        { value: 'toggle', label: 'Toggle' },
                                        { value: 'read', label: 'Read state' },
                                        { value: 'power', label: 'Meter power' },
                                    ],
                                },
                                i18n: {
                                    es: { title: 'Acción del relé', description: 'Qué hacer con el relé', options: { on: 'Encender', off: 'Apagar', toggle: 'Alternar', read: 'Leer estado', power: 'Medir consumo' } },
                                    en: { title: 'Relay action', description: 'What to do with the relay', options: { on: 'Turn on', off: 'Turn off', toggle: 'Toggle', read: 'Read state', power: 'Meter power' } },
                                },
                            },
                        },
                        required: [],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('shelly', this.executeShelly.bind(this))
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

    private toConnectionError(error: any, base: string, label: string): Error {
        if (error instanceof Error && error.name === 'AbortError') {
            return new Error(`The device at ${base} did not respond within 8s (${label}): is it powered and on the same LAN?`)
        }
        const msg = error instanceof Error ? error.message : String(error)
        if (/ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|fetch failed|network/i.test(msg)) {
            return new Error(`Could not reach the device at ${base} (${label}): device not found on the LAN. Use a fixed IP. Detail: ${msg.slice(0, 160)}`)
        }
        return new Error(`Device request failed (${label}): ${msg.slice(0, 200)}`)
    }

    private resolveShelly(params: any): { base: string; relay: number } {
        const host = String(params?.host ?? this.setting('shellyHost') ?? '').trim()
        let port = DEFAULT_SHELLY_PORT
        const rawPort = params?.port ?? this.setting('shellyPort')
        if (rawPort !== undefined && rawPort !== '' && rawPort !== null) port = Number(rawPort)
        return { base: baseUrlOf(host, port), relay: shellyRelay(params?.relay) }
    }

    private async shellyGet(base: string, path: string, label: string): Promise<{ status: number; json: any }> {
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}${path}`, { method: 'GET' })
        } catch (error) {
            throw this.toConnectionError(error, base, `shelly ${label}`)
        }
        const json = response.status === 404 ? null : await response.json().catch(() => null)
        return { status: response.status, json }
    }

    private async shellyRead(base: string, relay: number): Promise<{ on: boolean | null; powerW: number | null; gen: string }> {
        const gen1 = await this.shellyGet(base, '/status', 'read state')
        if (gen1.status !== 404 && gen1.status < 500 && gen1.json) {
            return { ...parseShellyGen1Status(gen1.json, relay), gen: 'gen1' }
        }
        const gen2 = await this.shellyGet(base, `/rpc/Switch.GetStatus?id=${relay}`, 'read state')
        if (gen2.status === 200 && gen2.json) {
            return { ...parseShellyGen2Status(gen2.json), gen: 'gen2' }
        }
        if (gen1.status === 404 && gen2.status === 404) {
            throw new Error(`No Shelly relay found at ${base} (both Gen1 and Gen2 endpoints returned 404): check the IP and port.`)
        }
        throw new Error(`The Shelly relay at ${base} returned error ${gen2.status} (read state).`)
    }

    private async executeShelly(params: any, _context: any): Promise<any> {
        const { base, relay } = this.resolveShelly(params)
        const action = params?.action ?? 'read'
        const valid = ['on', 'off', 'toggle', 'read', 'power']
        if (!valid.includes(action)) {
            throw new Error(`Invalid action: "${action}". Use ${valid.join(', ')}.`)
        }

        if (action === 'read' || action === 'power') {
            const state = await this.shellyRead(base, relay)
            this.context.log('info', `Shelly: ${base} -> ${action} (relay ${relay}, ${state.gen})`)
            return {
                success: true, action, relay, gen: state.gen,
                state: state.on === null ? 'unknown' : state.on ? 'on' : 'off', on: state.on, powerW: state.powerW,
            }
        }

        let target: boolean
        if (action === 'toggle') {
            const state = await this.shellyRead(base, relay)
            target = !(state.on === true)
        } else {
            target = action === 'on'
        }
        this.context.log('info', `Shelly: ${base} -> power ${target ? 'on' : 'off'} (relay ${relay})`)

        const gen1 = await this.shellyGet(base, `/relay/${relay}?turn=${target ? 'on' : 'off'}`, 'power')
        if (gen1.status === 200) {
            const ison = (gen1.json as any)?.ison
            return { success: true, action, relay, gen: 'gen1', state: target ? 'on' : 'off', on: typeof ison === 'boolean' ? ison : target }
        }
        const gen2 = await this.shellyGet(base, `/rpc/Switch.Set?id=${relay}&on=${target}`, 'power')
        if (gen2.status === 200) {
            return { success: true, action, relay, gen: 'gen2', state: target ? 'on' : 'off', on: target }
        }
        if (gen1.status === 404 && gen2.status === 404) {
            throw new Error(`No Shelly relay found at ${base} (both Gen1 and Gen2 endpoints returned 404): check the IP and port.`)
        }
        throw new Error(`The Shelly relay at ${base} returned error ${gen2.status} (power).`)
    }

    public dispose(): void {
        // No persistent state.
    }
}
