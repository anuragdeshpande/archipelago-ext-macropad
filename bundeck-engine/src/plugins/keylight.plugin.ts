/**
 * Native Key Light Plugin
 * Elgato Key Light / Key Light Air / Ring Light over the local LAN API
 * (http://<light>:9123/elgato/lights): power, brightness, color
 * temperature and one-tap presets. Complements the `webcam` plugin
 * (light) with the camera side, and OBS scenes stay in the `obs` plugin.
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

const REQUEST_TIMEOUT_MS = 10000
const DEFAULT_PORT = 9123

/** Elgato units = round(1e6 / kelvin), clamped to the device range. Pure. */
export function kelvinToElgato(kelvin: number): number {
    if (!Number.isFinite(kelvin)) throw new Error(`Temperatura no válida: "${kelvin}". Usa kelvin entre 2900 y 7000.`)
    if (kelvin < 2900 || kelvin > 7000) {
        throw new Error(`Temperatura fuera de rango: ${kelvin} K (la Key Light admite 2900–7000 K).`)
    }
    return Math.min(344, Math.max(143, Math.round(1_000_000 / kelvin)))
}

/** Elgato units back to kelvin. Pure. */
export function elgatoToKelvin(units: number): number {
    if (!Number.isFinite(units) || units <= 0) throw new Error(`Unidades de temperatura no válidas: "${units}".`)
    return Math.round(1_000_000 / units)
}

/** PUT /elgato/lights body. Pure (throws on invalid ranges). */
export function buildLightsBody(opts: { on?: boolean; brightness?: number; kelvin?: number }): Record<string, unknown> {
    const light: Record<string, unknown> = {}
    if (opts.on !== undefined) {
        if (typeof opts.on !== 'boolean') throw new Error('El parámetro "on" debe ser booleano (true/false).')
        light.on = opts.on ? 1 : 0
    }
    if (opts.brightness !== undefined) {
        const b = Number(opts.brightness)
        if (!Number.isInteger(b) || b < 1 || b > 100) {
            throw new Error(`Brillo fuera de rango: "${opts.brightness}" (usa un entero de 1 a 100).`)
        }
        light.brightness = b
    }
    if (opts.kelvin !== undefined) light.temperature = kelvinToElgato(Number(opts.kelvin))
    if (Object.keys(light).length === 0) throw new Error('Indica al menos "on", "brightness" o "kelvin".')
    return { numberOfLights: 1, lights: [light] }
}

/** Normalize a GET /elgato/lights response. Pure (null-safe). */
export function parseLightsStatus(json: any): { on: boolean; brightness: number | null; kelvin: number | null } {
    const light = json?.lights?.[0] ?? {}
    return {
        on: light?.on === 1,
        brightness: typeof light?.brightness === 'number' ? light.brightness : null,
        kelvin: typeof light?.temperature === 'number' ? elgatoToKelvin(light.temperature) : null,
    }
}

function baseUrlOf(host: string, port: number): string {
    const clean = String(host ?? '').trim()
    if (!clean) throw new Error('Indica el host de la Key Light (su IP en la LAN, ej. 192.168.1.50) en ajustes o parámetros.')
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Puerto no válido: "${port}" (1–65535).`)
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

export class KeylightPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const hostProp = {
            type: 'string', title: 'IP local',
            description: 'IP de la Key Light en tu LAN (si se omite usa la de ajustes)',
            ui: { component: 'input', type: 'text', placeholder: '192.168.1.50' },
            i18n: { es: { title: 'IP local', description: 'IP de la Key Light en tu LAN (si se omite usa la de ajustes)', placeholder: '192.168.1.50' }, en: { title: 'Host', description: 'Key Light IP on your LAN (when omitted the settings one is used)', placeholder: '192.168.1.50' } },
        }
        return {
            id: 'keylight',
            name: 'Key Light',
            version: '1.0.0',
            description: 'Elgato Key Light on/dim, color temperature and presets over LAN',
            i18n: {
                es: {
                    name: 'Key Light',
                    description: 'Enciende/atenta tu Elgato Key Light, cambia su temperatura y aplica presets por LAN',
                    instructions: 'Luz de cámara por red local (sin nube).\n\n1. En la app Elgato Control Center / Camera Hub apunta tu IP y deja la luz en la misma Wi-Fi que este equipo.\n2. Guarda su IP en los ajustes del plugin (puerto 9123 salvo que lo cambiaras).\n3. "preset" aplica brillo + temperatura de un toque (ej. día 5600 K, noche 3200 K).',
                },
                en: {
                    name: 'Key Light',
                    description: 'Turn your Elgato Key Light on/dim, change its temperature and apply presets over LAN',
                    instructions: 'Camera light over the local network (no cloud).\n\n1. In the Elgato Control Center / Camera Hub app note its IP and keep the light on the same Wi-Fi as this machine.\n2. Save its IP in the plugin settings (port 9123 unless you changed it).\n3. "preset" applies brightness + temperature in one tap (e.g. daylight 5600 K, night 3200 K).',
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
                    host: {
                        type: 'string', title: 'Host de la Key Light',
                        description: 'IP de tu Key Light en la LAN',
                        ui: { component: 'input', type: 'text', placeholder: '192.168.1.50' },
                        i18n: { es: { title: 'Host de la Key Light', description: 'IP de tu Key Light en la LAN', placeholder: '192.168.1.50' }, en: { title: 'Key Light host', description: 'Your Key Light IP on the LAN', placeholder: '192.168.1.50' } },
                    },
                    port: {
                        type: 'number', title: 'Puerto', description: 'Puerto de la API local (por defecto 9123)',
                        default: DEFAULT_PORT,
                        ui: { component: 'input', type: 'number', placeholder: '9123' },
                        i18n: { es: { title: 'Puerto', description: 'Puerto de la API local (por defecto 9123)', placeholder: '9123' }, en: { title: 'Port', description: 'Local API port (9123 by default)', placeholder: '9123' } },
                    },
                },
            },
            instructions: 'Camera light over the local network (no cloud).\n\n1. In the Elgato Control Center / Camera Hub app note its IP and keep the light on the same Wi-Fi as this machine.\n2. Save its IP in the plugin settings (port 9123 unless you changed it).\n3. "preset" applies brightness + temperature in one tap (e.g. daylight 5600 K, night 3200 K).',
            actions: [
                {
                    id: 'power', name: 'Encender / apagar', icon: 'Lightbulb',
                    description: 'Enciende o apaga la Key Light',
                    i18n: { es: { name: 'Encender / apagar', description: 'Enciende o apaga la Key Light' }, en: { name: 'Turn on / off', description: 'Turn the Key Light on or off' } },
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp,
                            on: {
                                type: 'boolean', title: 'Encendida',
                                description: 'true enciende, false apaga',
                                ui: { component: 'toggle', labelOn: 'Encendida', labelOff: 'Apagada' },
                                i18n: { es: { title: 'Encendida', description: 'true enciende, false apaga' }, en: { title: 'On', description: 'true turns on, false turns off' } },
                            },
                        },
                        required: ['on'],
                    },
                },
                {
                    id: 'brightness', name: 'Brillo', icon: 'Sun',
                    description: 'Ajusta el brillo de 1 a 100',
                    i18n: { es: { name: 'Brillo', description: 'Ajusta el brillo de 1 a 100' }, en: { name: 'Brightness', description: 'Set brightness from 1 to 100' } },
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp,
                            brightness: {
                                type: 'number', title: 'Brillo', description: 'Entero de 1 a 100',
                                minimum: 1, maximum: 100,
                                ui: { component: 'input', type: 'number', placeholder: '80' },
                                i18n: { es: { title: 'Brillo', description: 'Entero de 1 a 100', placeholder: '80' }, en: { title: 'Brightness', description: 'Integer from 1 to 100', placeholder: '80' } },
                            },
                        },
                        required: ['brightness'],
                    },
                },
                {
                    id: 'temperature', name: 'Temperatura de color', icon: 'Thermometer',
                    description: 'Blanco cálido a frío (2900–7000 K)',
                    i18n: { es: { name: 'Temperatura de color', description: 'Blanco cálido a frío (2900–7000 K)' }, en: { name: 'Color temperature', description: 'Warm to daylight white (2900–7000 K)' } },
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp,
                            kelvin: {
                                type: 'number', title: 'Kelvin', description: '2900 (cálido) a 7000 (frío)',
                                minimum: 2900, maximum: 7000,
                                ui: { component: 'input', type: 'number', placeholder: '5600' },
                                i18n: { es: { title: 'Kelvin', description: '2900 (cálido) a 7000 (frío)', placeholder: '5600' }, en: { title: 'Kelvin', description: '2900 (warm) to 7000 (cool)', placeholder: '5600' } },
                            },
                        },
                        required: ['kelvin'],
                    },
                },
                {
                    id: 'preset', name: 'Aplicar preset', icon: 'Palette',
                    description: 'Brillo + temperatura + encendido de un toque',
                    i18n: { es: { name: 'Aplicar preset', description: 'Brillo + temperatura + encendido de un toque' }, en: { name: 'Apply preset', description: 'Brightness + temperature + power in one tap' } },
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp,
                            on: {
                                type: 'boolean', title: 'Encendida', description: 'Estado tras el preset',
                                default: true,
                                ui: { component: 'toggle', labelOn: 'Encendida', labelOff: 'Apagada' },
                                i18n: { es: { title: 'Encendida', description: 'Estado tras el preset' }, en: { title: 'On', description: 'State after the preset' } },
                            },
                            brightness: {
                                type: 'number', title: 'Brillo', description: 'Entero de 1 a 100',
                                minimum: 1, maximum: 100,
                                ui: { component: 'input', type: 'number', placeholder: '80' },
                                i18n: { es: { title: 'Brillo', description: 'Entero de 1 a 100', placeholder: '80' }, en: { title: 'Brightness', description: 'Integer from 1 to 100', placeholder: '80' } },
                            },
                            kelvin: {
                                type: 'number', title: 'Kelvin', description: '2900 (cálido) a 7000 (frío)',
                                minimum: 2900, maximum: 7000,
                                ui: { component: 'input', type: 'number', placeholder: '5600' },
                                i18n: { es: { title: 'Kelvin', description: '2900 (cálido) a 7000 (frío)', placeholder: '5600' }, en: { title: 'Kelvin', description: '2900 (warm) to 7000 (cool)', placeholder: '5600' } },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'status', name: 'Ver estado', icon: 'Activity',
                    description: 'Lee encendido, brillo y temperatura actuales',
                    i18n: { es: { name: 'Ver estado', description: 'Lee encendido, brillo y temperatura actuales' }, en: { name: 'Check status', description: 'Read current power, brightness and temperature' } },
                    surface: 'control',
                    component: 'status-cards',
                    schema: { type: 'object', properties: { host: hostProp }, required: [] },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('power', (p, c) => this.executePut(p, c, { on: p?.on }))
        handlers.set('brightness', (p, c) => this.executePut(p, c, { brightness: p?.brightness }))
        handlers.set('temperature', (p, c) => this.executePut(p, c, { kelvin: p?.kelvin }))
        handlers.set('preset', (p, c) => this.executePut(p, c, { on: p?.on ?? true, brightness: p?.brightness, kelvin: p?.kelvin }))
        handlers.set('status', this.executeStatus.bind(this))
        return handlers
    }

    private resolveBase(params: any): string {
        const host = (typeof params?.host === 'string' && params.host.trim())
            ? params.host.trim()
            : (() => { try { return this.context.getSetting?.('host') ?? ''; } catch { return ''; } })()
        let port = DEFAULT_PORT
        try {
            const raw = this.context.getSetting?.('port')
            const n = Number(raw)
            if (Number.isInteger(n) && n > 0) port = n
        } catch { /* puerto por defecto */ }
        if (params?.port !== undefined) port = Number(params.port)
        return baseUrlOf(host, port)
    }

    private async executePut(params: any, _context: any, opts: { on?: unknown; brightness?: unknown; kelvin?: unknown }): Promise<any> {
        const base = this.resolveBase(params)
        const body = buildLightsBody({
            on: opts.on as boolean | undefined,
            brightness: opts.brightness as number | undefined,
            kelvin: opts.kelvin as number | undefined,
        })
        this.context.log('info', `Key Light: PUT ${base}/elgato/lights`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/elgato/lights`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error(`La Key Light no responde en ${base} (timeout de 10s): ¿misma Wi-Fi y encendida?).`)
            throw new Error(`No se pudo contactar con la Key Light en ${base}: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (!response.ok) {
            throw new Error(`La Key Light devolvió el error ${response.status} (¿IP correcta y API local activada?).`)
        }
        return { action: 'put', applied: (body as any).lights[0], ok: true }
    }

    private async executeStatus(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        this.context.log('info', `Key Light: GET ${base}/elgato/lights`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/elgato/lights`, { method: 'GET' })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error(`La Key Light no responde en ${base} (timeout de 10s): ¿misma Wi-Fi y encendida?).`)
            throw new Error(`No se pudo contactar con la Key Light en ${base}: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (!response.ok) {
            throw new Error(`La Key Light devolvió el error ${response.status} (¿IP correcta y API local activada?).`)
        }
        const json: any = await response.json().catch(() => null)
        const status = parseLightsStatus(json)
        return { action: 'status', ...status }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
