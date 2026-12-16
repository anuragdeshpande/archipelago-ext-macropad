/**
 * Native Nanoleaf Plugin
 * Controls Nanoleaf light panels over the local LAN via plain HTTP
 * (no cloud, no extra hardware) using the Nanoleaf OpenAPI on port 16021
 * (hold the power button to pair and get an auth token): power, brightness,
 * white color temperature and effects/scenes.
 *
 * Flow:
 * 1. Join the panels to the same LAN as this daemon (fixed IPs help).
 * 2. Save the Nanoleaf IP + token in the plugin settings (pair with the
 *    "Pair panel" action while holding its power button).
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
const DEFAULT_NANOLEAF_PORT = 16021
const NANOLEAF_CT_MIN = 1200
const NANOLEAF_CT_MAX = 6500

/** Clamp an integer percent to 1-100. Pure. */
export function nanoleafBrightness(value: unknown): number {
    const pct = Number(value)
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
        throw new Error(`Invalid brightness: "${value}". Use an integer from 1 to 100.`)
    }
    return pct
}

/** Validate a white temperature in kelvin. Pure. */
export function nanoleafColorTemp(value: unknown): number {
    const kelvin = Number(value)
    if (!Number.isInteger(kelvin) || kelvin < NANOLEAF_CT_MIN || kelvin > NANOLEAF_CT_MAX) {
        throw new Error(`Invalid color temperature: "${value}". Use an integer from ${NANOLEAF_CT_MIN} to ${NANOLEAF_CT_MAX} K.`)
    }
    return kelvin
}

/** Normalize a Nanoleaf GET state payload. Pure (null-safe). */
export function parseNanoleafState(json: any): {
    on: boolean | null
    brightness: number | null
    colorTemp: number | null
    scene: string | null
} {
    const state = json?.state ?? {}
    return {
        on: typeof state?.on?.value === 'boolean' ? state.on.value : null,
        brightness: typeof state?.brightness?.value === 'number' ? state.brightness.value : null,
        colorTemp: typeof state?.ct?.value === 'number' ? state.ct.value : null,
        scene: typeof json?.effects?.select === 'string' ? json.effects.select : null,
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

export class NanoleafPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const nanoleafHostProp = {
            type: 'string', title: 'Nanoleaf host',
            description: 'Panel controller IP on your LAN (settings value is used when omitted)',
            ui: { component: 'input', type: 'text', placeholder: '192.168.1.51' },
            i18n: {
                es: { title: 'Servidor Nanoleaf', description: 'IP del controlador de paneles en tu LAN (si se omite se usa la de ajustes)', placeholder: '192.168.1.51' },
                en: { title: 'Nanoleaf host', description: 'Panel controller IP on your LAN (settings value is used when omitted)', placeholder: '192.168.1.51' },
            },
        }
        const tokenProp = {
            type: 'string', title: 'Auth token',
            description: 'Panel token from pairing (settings value is used when omitted)',
            ui: { component: 'input', type: 'password', placeholder: 'Paste the panel token' },
            i18n: {
                es: { title: 'Token de acceso', description: 'Token del panel obtenido al vincular (si se omite se usa el de ajustes)', placeholder: 'Pega el token del panel' },
                en: { title: 'Auth token', description: 'Panel token from pairing (settings value is used when omitted)', placeholder: 'Paste the panel token' },
            },
        }
        return {
            id: 'nanoleaf',
            name: 'Nanoleaf',
            version: '1.0.0',
            description: 'Control Nanoleaf light panels on your local network over HTTP: power, brightness, white temperature, scenes and state',
            i18n: {
                es: {
                    name: 'Nanoleaf',
                    description: 'Controla paneles de luz Nanoleaf en tu red local por HTTP: encendido, brillo, temperatura de blanco, escenas y estado',
                    instructions: 'Paneles por red local (sin nube).\n\n1. Conecta los paneles a la misma LAN que este equipo (IPs fijas recomendadas).\n2. Mantén pulsado el botón de encendido del panel y usa "Vincular panel" para obtener el token; guárdalo en los ajustes.\n3. Usa los IDs de efecto que muestra la app de Nanoleaf para la acción de escena.',
                },
                en: {
                    name: 'Nanoleaf',
                    description: 'Control Nanoleaf light panels on your local network over HTTP: power, brightness, white temperature, scenes and state',
                    instructions: 'Panels over the local network (no cloud).\n\n1. Join the panels to the same LAN as this machine (static IPs recommended).\n2. Hold the panel power button and use "Pair panel" to get the token; save it in the settings.\n3. Use the effect ids shown in the Nanoleaf app for the scene action.',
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
                    nanoleafHost: {
                        type: 'string', title: 'Nanoleaf host',
                        description: 'Panel controller IP on your LAN',
                        ui: { component: 'input', type: 'text', placeholder: '192.168.1.51' },
                        i18n: {
                            es: { title: 'Servidor Nanoleaf', description: 'IP del controlador de paneles en tu LAN', placeholder: '192.168.1.51' },
                            en: { title: 'Nanoleaf host', description: 'Panel controller IP on your LAN', placeholder: '192.168.1.51' },
                        },
                    },
                    nanoleafPort: {
                        type: 'number', title: 'Nanoleaf port', description: 'Local API port (16021 by default)',
                        default: DEFAULT_NANOLEAF_PORT,
                        ui: { component: 'input', type: 'number', placeholder: '16021' },
                        i18n: {
                            es: { title: 'Puerto Nanoleaf', description: 'Puerto de la API local (16021 por defecto)', placeholder: '16021' },
                            en: { title: 'Nanoleaf port', description: 'Local API port (16021 by default)', placeholder: '16021' },
                        },
                    },
                    token: {
                        type: 'string', title: 'Auth token',
                        description: 'Panel token from pairing (get it with "Pair panel")',
                        ui: { component: 'input', type: 'password', placeholder: 'Paste the panel token' },
                        i18n: {
                            es: { title: 'Token de acceso', description: 'Token del panel obtenido al vincular (consíguelo con "Vincular panel")', placeholder: 'Pega el token del panel' },
                            en: { title: 'Auth token', description: 'Panel token from pairing (get it with "Pair panel")', placeholder: 'Paste the panel token' },
                        },
                    },
                },
            },
            instructions: 'Panels over the local network (no cloud).\n\n1. Join the panels to the same LAN as this machine (static IPs recommended).\n2. Hold the panel power button and use "Pair panel" to get the token; save it in the settings.\n3. Use the effect ids shown in the Nanoleaf app for the scene action.',
            widgets: [
                { id: 'nanoleaf-state', kind: 'toggle', title: 'Panel state', description: 'Nanoleaf panel on/off state', sourceAction: 'nanoleaf', refreshMs: 15000 },
            ],
            actions: [
                {
                    id: 'nanoleaf', name: 'Panel control', icon: 'Lightbulb',
                    description: 'Drive Nanoleaf panels: power, brightness, white temperature, scene or read state',
                    i18n: { es: { name: 'Control de panel', description: 'Maneja paneles Nanoleaf: encendido, brillo, temperatura de blanco, escena o leer estado' }, en: { name: 'Panel control', description: 'Drive Nanoleaf panels: power, brightness, white temperature, scene or read state' } },
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [{ name: 'nanoleafOn', type: 'bool', label: 'Nanoleaf panel on', i18n: { es: { label: 'Panel Nanoleaf encendido' }, en: { label: 'Nanoleaf panel on' } } }],
                    states: [
                        { value: 'on', label: 'On', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Off', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            host: nanoleafHostProp,
                            port: {
                                type: 'number', title: 'Nanoleaf port', description: 'Local API port (16021 by default)',
                                default: DEFAULT_NANOLEAF_PORT,
                                ui: { component: 'input', type: 'number', placeholder: '16021' },
                                i18n: {
                                    es: { title: 'Puerto Nanoleaf', description: 'Puerto de la API local (16021 por defecto)', placeholder: '16021' },
                                    en: { title: 'Nanoleaf port', description: 'Local API port (16021 by default)', placeholder: '16021' },
                                },
                            },
                            token: tokenProp,
                            action: {
                                type: 'string', title: 'Panel action',
                                description: 'What to do with the panels',
                                enum: ['on', 'off', 'toggle', 'brightness', 'color-temp', 'scene', 'read'], default: 'toggle',
                                ui: {
                                    component: 'chips',
                                    options: [
                                        { value: 'on', label: 'Turn on' },
                                        { value: 'off', label: 'Turn off' },
                                        { value: 'toggle', label: 'Toggle' },
                                        { value: 'brightness', label: 'Brightness' },
                                        { value: 'color-temp', label: 'White temp' },
                                        { value: 'scene', label: 'Scene' },
                                        { value: 'read', label: 'Read state' },
                                    ],
                                },
                                i18n: {
                                    es: { title: 'Acción del panel', description: 'Qué hacer con los paneles', options: { on: 'Encender', off: 'Apagar', toggle: 'Alternar', brightness: 'Brillo', 'color-temp': 'Blanco', scene: 'Escena', read: 'Leer estado' } },
                                    en: { title: 'Panel action', description: 'What to do with the panels', options: { on: 'Turn on', off: 'Turn off', toggle: 'Toggle', brightness: 'Brightness', 'color-temp': 'White temp', scene: 'Scene', read: 'Read state' } },
                                },
                            },
                            brightness: {
                                type: 'integer', title: 'Brightness',
                                description: 'Brightness in percent, 1 to 100 (brightness action only)',
                                minimum: 1, maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                i18n: {
                                    es: { title: 'Brillo', description: 'Brillo en porcentaje, 1 a 100 (solo acción de brillo)', placeholder: '80' },
                                    en: { title: 'Brightness', description: 'Brightness in percent, 1 to 100 (brightness action only)', placeholder: '80' },
                                },
                            },
                            colorTemp: {
                                type: 'integer', title: 'White temperature',
                                description: `White temperature in kelvin, ${NANOLEAF_CT_MIN} to ${NANOLEAF_CT_MAX} (white temp action only)`,
                                minimum: NANOLEAF_CT_MIN, maximum: NANOLEAF_CT_MAX,
                                ui: { component: 'gradient-slider', gradient: 'linear-gradient(90deg,#ffb45e,#fff3e0,#ffffff,#d8e6ff,#a9c4ff)' },
                                i18n: {
                                    es: { title: 'Temperatura de blanco', description: `Temperatura de blanco en kelvin, ${NANOLEAF_CT_MIN} a ${NANOLEAF_CT_MAX} (solo acción de blanco)`, placeholder: '4000' },
                                    en: { title: 'White temperature', description: `White temperature in kelvin, ${NANOLEAF_CT_MIN} to ${NANOLEAF_CT_MAX} (white temp action only)`, placeholder: '4000' },
                                },
                            },
                            scene: {
                                type: 'string', title: 'Scene',
                                description: 'Effect name from the Nanoleaf app (scene action only)',
                                ui: { component: 'input', type: 'text', placeholder: 'E.g. Fireworks' },
                                i18n: {
                                    es: { title: 'Escena', description: 'Nombre del efecto en la app de Nanoleaf (solo acción de escena)', placeholder: 'Ej. Fireworks' },
                                    en: { title: 'Scene', description: 'Effect name from the Nanoleaf app (scene action only)', placeholder: 'E.g. Fireworks' },
                                },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'pair', name: 'Pair panel', icon: 'KeyRound',
                    description: 'Request a Nanoleaf token (hold the panel power button first)',
                    i18n: { es: { name: 'Vincular panel', description: 'Solicita un token de Nanoleaf (mantén pulsado el botón del panel)' }, en: { name: 'Pair panel', description: 'Request a Nanoleaf token (hold the panel power button first)' } },
                    schema: {
                        type: 'object',
                        properties: {
                            host: nanoleafHostProp,
                            port: {
                                type: 'number', title: 'Nanoleaf port', description: 'Local API port (16021 by default)',
                                default: DEFAULT_NANOLEAF_PORT,
                                ui: { component: 'input', type: 'number', placeholder: '16021' },
                                i18n: {
                                    es: { title: 'Puerto Nanoleaf', description: 'Puerto de la API local (16021 por defecto)', placeholder: '16021' },
                                    en: { title: 'Nanoleaf port', description: 'Local API port (16021 by default)', placeholder: '16021' },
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
        handlers.set('nanoleaf', this.executeNanoleaf.bind(this))
        handlers.set('pair', this.executePair.bind(this))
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

    private resolveNanoleaf(params: any): { base: string; token: string } {
        const host = String(params?.host ?? this.setting('nanoleafHost') ?? '').trim()
        let port = DEFAULT_NANOLEAF_PORT
        const rawPort = params?.port ?? this.setting('nanoleafPort')
        if (rawPort !== undefined && rawPort !== '' && rawPort !== null) port = Number(rawPort)
        const token = String(params?.token ?? this.setting('token') ?? '').trim()
        if (!token) throw new Error('The Nanoleaf token is missing: hold the panel power button and run the "Pair panel" action first.')
        return { base: baseUrlOf(host, port), token }
    }

    private async nanoFetch(base: string, token: string, path: string, init: RequestInit, label: string): Promise<any> {
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/api/v1/${encodeURIComponent(token)}${path}`, init)
        } catch (error) {
            throw this.toConnectionError(error, base, `nanoleaf ${label}`)
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('The Nanoleaf panel rejected the token (401/403): pair again with the "Pair panel" action while holding the power button.')
        }
        if (response.status === 404) {
            throw new Error(`The Nanoleaf panel has no ${label} endpoint (404): is this a Nanoleaf panel with OpenAPI enabled?`)
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`The Nanoleaf panel returned error ${response.status} (${label})${detail ? `: ${detail}` : ''}`)
        }
        if (response.status === 204) return null
        return response.json().catch(() => null)
    }

    private async executeNanoleaf(params: any, _context: any): Promise<any> {
        const { base, token } = this.resolveNanoleaf(params)
        const action = params?.action ?? 'read'
        const valid = ['on', 'off', 'toggle', 'brightness', 'color-temp', 'scene', 'read']
        if (!valid.includes(action)) {
            throw new Error(`Invalid action: "${action}". Use ${valid.join(', ')}.`)
        }

        if (action === 'read') {
            const json = await this.nanoFetch(base, token, '', { method: 'GET' }, 'read state')
            const state = parseNanoleafState(json)
            this.context.log('info', `Nanoleaf: ${base} -> read state`)
            return { success: true, action: 'read', state: state.on === null ? 'unknown' : state.on ? 'on' : 'off', ...state }
        }

        if (action === 'toggle') {
            const json = await this.nanoFetch(base, token, '', { method: 'GET' }, 'read state')
            const target = !(parseNanoleafState(json).on === true)
            this.context.log('info', `Nanoleaf: ${base} -> power ${target ? 'on' : 'off'}`)
            await this.nanoFetch(base, token, '/state', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: { value: target } }),
            }, 'power')
            return { success: true, action: 'toggle', state: target ? 'on' : 'off', on: target }
        }

        if (action === 'on' || action === 'off') {
            const target = action === 'on'
            this.context.log('info', `Nanoleaf: ${base} -> power ${action}`)
            await this.nanoFetch(base, token, '/state', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: { value: target } }),
            }, 'power')
            return { success: true, action, state: target ? 'on' : 'off', on: target }
        }

        if (action === 'brightness') {
            const pct = nanoleafBrightness(params?.brightness)
            this.context.log('info', `Nanoleaf: ${base} -> brightness ${pct}`)
            await this.nanoFetch(base, token, '/state', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: { value: true }, brightness: { value: pct, duration: 0 } }),
            }, 'brightness')
            return { success: true, action, state: 'on', on: true, brightness: pct }
        }

        if (action === 'color-temp') {
            const kelvin = nanoleafColorTemp(params?.colorTemp)
            this.context.log('info', `Nanoleaf: ${base} -> white temperature ${kelvin}K`)
            await this.nanoFetch(base, token, '/state', {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: { value: true }, ct: { value: kelvin } }),
            }, 'color temperature')
            return { success: true, action, state: 'on', on: true, colorTemp: kelvin }
        }

        const scene = String(params?.scene ?? '').trim()
        if (!scene) throw new Error('The scene name is required (see the effect list in the Nanoleaf app).')
        this.context.log('info', `Nanoleaf: ${base} -> scene ${scene}`)
        await this.nanoFetch(base, token, '/effects', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ select: { value: scene } }),
        }, 'scene')
        return { success: true, action, state: 'on', on: true, scene }
    }

    private async executePair(params: any, _context: any): Promise<any> {
        const host = String(params?.host ?? this.setting('nanoleafHost') ?? '').trim()
        let port = DEFAULT_NANOLEAF_PORT
        const rawPort = params?.port ?? this.setting('nanoleafPort')
        if (rawPort !== undefined && rawPort !== '' && rawPort !== null) port = Number(rawPort)
        const base = baseUrlOf(host, port)
        this.context.log('info', `Nanoleaf: ${base} -> pair (hold the power button first)`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/api/v1/new`, { method: 'POST' })
        } catch (error) {
            throw this.toConnectionError(error, base, 'pair panel')
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('Pairing rejected (401/403): hold the panel power button for 5-7 seconds until it flashes, then retry within 30 seconds.')
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`The Nanoleaf panel returned error ${response.status} (pair panel)${detail ? `: ${detail}` : ''}`)
        }
        const json: any = await response.json().catch(() => null)
        const token = typeof json?.auth_token === 'string' ? json.auth_token : ''
        if (!token) throw new Error('Pairing returned no token: hold the power button until the panel flashes and retry.')
        return { success: true, action: 'pair', token, note: 'Save this token in the plugin settings.' }
    }

    public dispose(): void {
        // No persistent state.
    }
}
