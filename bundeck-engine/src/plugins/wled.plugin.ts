/**
 * Native WLED Plugin
 * Controls WLED LED strips over the local LAN via the WLED JSON HTTP API
 * (http://<host>/json/state): power, brightness, color, presets, effects
 * and per-segment power. Standard streamer gear, no cloud, no auth token.
 *
 * Flow:
 * 1. Flash WLED on the controller and join it to the same LAN as this daemon.
 * 2. Save its IP in this plugin settings (port 80 unless changed).
 * 3. Use the actions with preset/effect/segment ids (see them in the
 *    WLED web UI at http://<ip>).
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
const DEFAULT_HTTP_PORT = 80
const DEFAULT_UDP_PORT = 21324

/** WLED brightness percent (1-100) to device units (1-255). Pure. */
export function wledBrightnessToBri(percent: number): number {
    if (!Number.isInteger(percent) || percent < 1 || percent > 100) {
        throw new Error(`Invalid brightness: "${percent}". Use an integer from 1 to 100.`)
    }
    return Math.max(1, Math.min(255, Math.round((percent / 100) * 255)))
}

/** Device brightness units (0-255) to percent (0-100). Pure. */
export function briToPercent(bri: number): number {
    if (!Number.isFinite(bri)) return 0
    return Math.max(0, Math.min(100, Math.round((bri / 255) * 100)))
}

/** "#rrggbb" to [r, g, b]. Pure (throws on invalid input). */
export function hexToRgb(hex: string): [number, number, number] {
    const clean = String(hex ?? '').trim()
    if (!/^#[0-9a-fA-F]{6}$/.test(clean)) {
        throw new Error(`Invalid color: "${hex}". Use #rrggbb format (e.g. #ff8800).`)
    }
    return [
        Number.parseInt(clean.slice(1, 3), 16),
        Number.parseInt(clean.slice(3, 5), 16),
        Number.parseInt(clean.slice(5, 7), 16),
    ]
}

/** [r, g, b] to "#rrggbb". Pure. */
export function rgbToHex(r: number, g: number, b: number): string {
    const channel = (v: number) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, '0')
    return `#${channel(r)}${channel(g)}${channel(b)}`
}

function normalizeHost(host: string): string {
    return String(host ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
}

function baseUrlOf(host: string, port: number): string {
    const clean = normalizeHost(host)
    if (!clean) throw new Error('The WLED host is required: set it in the plugin settings or in host (e.g. 192.168.1.50).')
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: "${port}" (1-65535).`)
    }
    return `http://${clean}:${port}`
}

/** Normalize a GET /json/state payload. Pure (null-safe). */
export function parseWledStatus(json: any): {
    on: boolean
    brightness: number | null
    colorHex: string | null
    effectId: number | null
    presetId: number | null
    segments: number | null
} {
    const seg = Array.isArray(json?.seg) ? json.seg[0] ?? {} : {}
    const col = Array.isArray(seg?.col?.[0]) ? seg.col[0] : null
    return {
        on: json?.on === true,
        brightness: typeof json?.bri === 'number' ? briToPercent(json.bri) : null,
        colorHex: col && col.length >= 3 ? rgbToHex(col[0], col[1], col[2]) : null,
        effectId: typeof seg?.fx === 'number' ? seg.fx : null,
        presetId: typeof json?.ps === 'number' ? json.ps : null,
        segments: Array.isArray(json?.seg) ? json.seg.length : null,
    }
}

/** Build a POST /json/state body. Pure (throws on invalid ranges). */
export function buildStateBody(opts: {
    on?: boolean
    brightness?: number
    colorHex?: string
    presetId?: number
    effectId?: number
    speed?: number
    intensity?: number
    segmentId?: number
}): Record<string, unknown> {
    const body: Record<string, unknown> = {}
    if (opts.on !== undefined) {
        if (typeof opts.on !== 'boolean') throw new Error('The "on" parameter must be a boolean (true/false).')
        body.on = opts.on
    }
    if (opts.brightness !== undefined) body.bri = wledBrightnessToBri(Number(opts.brightness))
    if (opts.presetId !== undefined) {
        const ps = Number(opts.presetId)
        if (!Number.isInteger(ps) || ps < 1 || ps > 250) {
            throw new Error(`Invalid preset id: "${opts.presetId}". Use an integer from 1 to 250 (see the WLED web UI).`)
        }
        body.ps = ps
    }
    const seg: Record<string, unknown> = {}
    if (opts.segmentId !== undefined) {
        const id = Number(opts.segmentId)
        if (!Number.isInteger(id) || id < 0 || id > 255) {
            throw new Error(`Invalid segment id: "${opts.segmentId}". Use an integer from 0 to 255.`)
        }
        seg.id = id
    }
    if (opts.colorHex !== undefined) {
        const [r, g, b] = hexToRgb(opts.colorHex)
        seg.col = [[r, g, b]]
    }
    if (opts.effectId !== undefined) {
        const fx = Number(opts.effectId)
        if (!Number.isInteger(fx) || fx < 0 || fx > 255) {
            throw new Error(`Invalid effect id: "${opts.effectId}". Use an integer from 0 to 255 (see the WLED web UI).`)
        }
        seg.fx = fx
    }
    if (opts.speed !== undefined) {
        const sx = Number(opts.speed)
        if (!Number.isInteger(sx) || sx < 0 || sx > 255) {
            throw new Error(`Invalid speed: "${opts.speed}". Use an integer from 0 to 255.`)
        }
        seg.sx = sx
    }
    if (opts.intensity !== undefined) {
        const ix = Number(opts.intensity)
        if (!Number.isInteger(ix) || ix < 0 || ix > 255) {
            throw new Error(`Invalid intensity: "${opts.intensity}". Use an integer from 0 to 255.`)
        }
        seg.ix = ix
    }
    if (Object.keys(seg).length > 0) body.seg = [seg]
    if (Object.keys(body).length === 0) throw new Error('Nothing to send: set on, brightness, colorHex, presetId, effectId, speed or intensity.')
    return body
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

export class WledPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const hostProp = {
            type: 'string', title: 'WLED host',
            description: 'WLED controller IP or hostname on your LAN (settings value is used when omitted)',
            ui: { component: 'input', type: 'text', placeholder: '192.168.1.50' },
            i18n: {
                es: { title: 'Servidor WLED', description: 'IP o nombre del controlador WLED en tu LAN (si se omite se usa el de ajustes)', placeholder: '192.168.1.50' },
                en: { title: 'WLED host', description: 'WLED controller IP or hostname on your LAN (settings value is used when omitted)', placeholder: '192.168.1.50' },
            },
        }
        const portProp = {
            type: 'number', title: 'HTTP port',
            description: 'WLED web server port (80 by default)',
            default: DEFAULT_HTTP_PORT,
            ui: { component: 'input', type: 'number', placeholder: '80' },
            i18n: {
                es: { title: 'Puerto HTTP', description: 'Puerto del servidor web WLED (80 por defecto)', placeholder: '80' },
                en: { title: 'HTTP port', description: 'WLED web server port (80 by default)', placeholder: '80' },
            },
        }
        return {
            id: 'wled',
            name: 'WLED Strip',
            version: '1.0.0',
            description: 'Control WLED LED strips on your local network over HTTP JSON: power, brightness, color, presets, effects and segments',
            i18n: {
                es: {
                    name: 'Tira WLED',
                    description: 'Controla tiras LED WLED en tu red local por JSON sobre HTTP: encendido, brillo, color, presets, efectos y segmentos',
                    instructions: 'Tira LED por red local (sin nube ni cuentas).\n\n1. Instala WLED en el controlador y conéctalo a la misma Wi-Fi que este equipo.\n2. Guarda su IP en los ajustes del plugin (puerto 80 salvo que lo cambiaras).\n3. Mira los IDs de preset, efecto y segmento en la web del WLED (http://<ip>).\n4. El puerto UDP solo lo usan programas externos de directo (xLights); el control JSON usa el puerto HTTP.',
                },
                en: {
                    name: 'WLED Strip',
                    description: 'Control WLED LED strips on your local network over HTTP JSON: power, brightness, color, presets, effects and segments',
                    instructions: 'LED strip over the local network (no cloud or accounts).\n\n1. Flash WLED on the controller and join the same Wi-Fi as this machine.\n2. Save its IP in the plugin settings (port 80 unless you changed it).\n3. Find the preset, effect and segment ids in the WLED web UI (http://<ip>).\n4. The UDP port is only used by external show software (xLights); JSON control uses the HTTP port.',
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
                        type: 'string', title: 'WLED host',
                        description: 'Controller IP on your LAN (each action can override it)',
                        ui: { component: 'input', type: 'text', placeholder: '192.168.1.50' },
                        i18n: {
                            es: { title: 'Servidor WLED', description: 'IP del controlador en tu LAN (cada acción puede cambiarla)', placeholder: '192.168.1.50' },
                            en: { title: 'WLED host', description: 'Controller IP on your LAN (each action can override it)', placeholder: '192.168.1.50' },
                        },
                    },
                    port: {
                        type: 'number', title: 'HTTP port', description: 'WLED web server port (80 by default)',
                        default: DEFAULT_HTTP_PORT,
                        ui: { component: 'input', type: 'number', placeholder: '80' },
                        i18n: {
                            es: { title: 'Puerto HTTP', description: 'Puerto del servidor web WLED (80 por defecto)', placeholder: '80' },
                            en: { title: 'HTTP port', description: 'WLED web server port (80 by default)', placeholder: '80' },
                        },
                    },
                    udpPort: {
                        type: 'number', title: 'UDP realtime port',
                        description: 'UDP realtime port for external show software (21324 by default; JSON control always uses HTTP)',
                        default: DEFAULT_UDP_PORT,
                        ui: { component: 'input', type: 'number', placeholder: '21324' },
                        i18n: {
                            es: { title: 'Puerto UDP de directo', description: 'Puerto UDP de directo para programas externos (21324 por defecto; el control JSON siempre usa HTTP)', placeholder: '21324' },
                            en: { title: 'UDP realtime port', description: 'UDP realtime port for external show software (21324 by default; JSON control always uses HTTP)', placeholder: '21324' },
                        },
                    },
                },
            },
            instructions: 'LED strip over the local network (no cloud or accounts).\n\n1. Flash WLED on the controller and join the same Wi-Fi as this machine.\n2. Save its IP in the plugin settings (port 80 unless you changed it).\n3. Find the preset, effect and segment ids in the WLED web UI (http://<ip>).\n4. The UDP port is only used by external show software (xLights); JSON control uses the HTTP port.',
            widgets: [
                { id: 'state', kind: 'toggle', title: 'State', description: 'Strip on/off state', sourceAction: 'status', refreshMs: 15000 },
                { id: 'color', kind: 'text', title: 'Color', description: 'Current strip color', sourceAction: 'status', refreshMs: 15000 },
            ],
            actions: [
                {
                    id: 'power', name: 'Turn on / off', icon: 'Lightbulb',
                    description: 'Turn the WLED strip on, off or toggle it',
                    i18n: { es: { name: 'Encender / apagar', description: 'Enciende, apaga o alterna la tira WLED' }, en: { name: 'Turn on / off', description: 'Turn the WLED strip on, off or toggle it' } },
                    surface: 'control',
                    component: 'smart-home',
                    variables: [{ name: 'wledOn', type: 'bool', label: 'WLED strip on', i18n: { es: { label: 'Tira WLED encendida' }, en: { label: 'WLED strip on' } } }],
                    states: [
                        { value: 'on', label: 'On', icon: 'ToggleRight', i18n: { es: { label: 'Encendida' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Off', icon: 'ToggleLeft', i18n: { es: { label: 'Apagada' }, en: { label: 'Off' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp, port: portProp,
                            action: {
                                type: 'string', title: 'Power action',
                                description: 'What to do with the strip',
                                enum: ['on', 'off', 'toggle'], default: 'toggle',
                                ui: { component: 'select', options: [{ value: 'on', label: 'Turn on' }, { value: 'off', label: 'Turn off' }, { value: 'toggle', label: 'Toggle' }] },
                                i18n: {
                                    es: { title: 'Acción de encendido', description: 'Qué hacer con la tira', options: { on: 'Encender', off: 'Apagar', toggle: 'Alternar' } },
                                    en: { title: 'Power action', description: 'What to do with the strip', options: { on: 'Turn on', off: 'Turn off', toggle: 'Toggle' } },
                                },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'brightness', name: 'Brightness', icon: 'Sun',
                    description: 'Set the strip brightness from 1 to 100',
                    i18n: { es: { name: 'Brillo', description: 'Ajusta el brillo de la tira de 1 a 100' }, en: { name: 'Brightness', description: 'Set the strip brightness from 1 to 100' } },
                    surface: 'control',
                    component: 'smart-home',
                    variables: [{ name: 'wledOn', type: 'bool', label: 'WLED strip on', i18n: { es: { label: 'Tira WLED encendida' }, en: { label: 'WLED strip on' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp, port: portProp,
                            brightness: {
                                type: 'integer', title: 'Brightness',
                                description: 'Brightness in percent, 1 to 100',
                                minimum: 1, maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                i18n: {
                                    es: { title: 'Brillo', description: 'Brillo en porcentaje, de 1 a 100', placeholder: '80' },
                                    en: { title: 'Brightness', description: 'Brightness in percent, 1 to 100', placeholder: '80' },
                                },
                            },
                        },
                        required: ['brightness'],
                    },
                },
                {
                    id: 'color', name: 'Color', icon: 'Palette',
                    description: 'Set the strip color with swatches, hue and saturation',
                    i18n: { es: { name: 'Color', description: 'Fija el color de la tira con muestras, tono y saturación' }, en: { name: 'Color', description: 'Set the strip color with swatches, hue and saturation' } },
                    surface: 'control',
                    component: 'smart-home',
                    variables: [{ name: 'wledOn', type: 'bool', label: 'WLED strip on', i18n: { es: { label: 'Tira WLED encendida' }, en: { label: 'WLED strip on' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp, port: portProp,
                            colorHex: {
                                type: 'string', title: 'Color',
                                description: 'Pick the color; it maps to the segment color slot',
                                ui: { component: 'hsl-color' },
                                i18n: {
                                    es: { title: 'Color', description: 'Elige el color; se aplica al canal de color del segmento' },
                                    en: { title: 'Color', description: 'Pick the color; it maps to the segment color slot' },
                                },
                            },
                            segmentId: {
                                type: 'integer', title: 'Segment id',
                                description: 'Target segment (0 for the main one)',
                                minimum: 0, maximum: 255, default: 0,
                                ui: { component: 'input', type: 'number', placeholder: '0' },
                                i18n: {
                                    es: { title: 'ID de segmento', description: 'Segmento objetivo (0 para el principal)', placeholder: '0' },
                                    en: { title: 'Segment id', description: 'Target segment (0 for the main one)', placeholder: '0' },
                                },
                            },
                        },
                        required: ['colorHex'],
                    },
                },
                {
                    id: 'preset', name: 'Apply preset', icon: 'Bookmark',
                    description: 'Recall a saved WLED preset by id (1 to 250)',
                    i18n: { es: { name: 'Aplicar preset', description: 'Recupera un preset guardado de WLED por id (1 a 250)' }, en: { name: 'Apply preset', description: 'Recall a saved WLED preset by id (1 to 250)' } },
                    surface: 'control',
                    component: 'smart-home',
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp, port: portProp,
                            presetId: {
                                type: 'integer', title: 'Preset id',
                                description: 'Preset number saved in the WLED web UI (1 to 250)',
                                minimum: 1, maximum: 250,
                                ui: { component: 'input', type: 'number', placeholder: '1' },
                                i18n: {
                                    es: { title: 'ID de preset', description: 'Número de preset guardado en la web de WLED (1 a 250)', placeholder: '1' },
                                    en: { title: 'Preset id', description: 'Preset number saved in the WLED web UI (1 to 250)', placeholder: '1' },
                                },
                            },
                        },
                        required: ['presetId'],
                    },
                },
                {
                    id: 'effect', name: 'Apply effect', icon: 'Sparkles',
                    description: 'Run a WLED effect by id with optional speed and intensity',
                    i18n: { es: { name: 'Aplicar efecto', description: 'Ejecuta un efecto WLED por id con velocidad e intensidad opcionales' }, en: { name: 'Apply effect', description: 'Run a WLED effect by id with optional speed and intensity' } },
                    surface: 'control',
                    component: 'smart-home',
                    variables: [{ name: 'wledOn', type: 'bool', label: 'WLED strip on', i18n: { es: { label: 'Tira WLED encendida' }, en: { label: 'WLED strip on' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp, port: portProp,
                            effectId: {
                                type: 'integer', title: 'Effect id',
                                description: 'Effect number from the WLED web UI list (0 to 255)',
                                minimum: 0, maximum: 255,
                                ui: { component: 'input', type: 'number', placeholder: '0' },
                                i18n: {
                                    es: { title: 'ID de efecto', description: 'Número de efecto de la lista web de WLED (0 a 255)', placeholder: '0' },
                                    en: { title: 'Effect id', description: 'Effect number from the WLED web UI list (0 to 255)', placeholder: '0' },
                                },
                            },
                            speed: {
                                type: 'integer', title: 'Speed',
                                description: 'Effect speed (0 to 255; empty keeps the current one)',
                                minimum: 0, maximum: 255,
                                ui: { component: 'input', type: 'number', placeholder: '128' },
                                i18n: {
                                    es: { title: 'Velocidad', description: 'Velocidad del efecto (0 a 255; vacío mantiene la actual)', placeholder: '128' },
                                    en: { title: 'Speed', description: 'Effect speed (0 to 255; empty keeps the current one)', placeholder: '128' },
                                },
                            },
                            intensity: {
                                type: 'integer', title: 'Intensity',
                                description: 'Effect intensity (0 to 255; empty keeps the current one)',
                                minimum: 0, maximum: 255,
                                ui: { component: 'input', type: 'number', placeholder: '128' },
                                i18n: {
                                    es: { title: 'Intensidad', description: 'Intensidad del efecto (0 a 255; vacío mantiene la actual)', placeholder: '128' },
                                    en: { title: 'Intensity', description: 'Effect intensity (0 to 255; empty keeps the current one)', placeholder: '128' },
                                },
                            },
                            segmentId: {
                                type: 'integer', title: 'Segment id',
                                description: 'Target segment (0 for the main one)',
                                minimum: 0, maximum: 255, default: 0,
                                ui: { component: 'input', type: 'number', placeholder: '0' },
                                i18n: {
                                    es: { title: 'ID de segmento', description: 'Segmento objetivo (0 para el principal)', placeholder: '0' },
                                    en: { title: 'Segment id', description: 'Target segment (0 for the main one)', placeholder: '0' },
                                },
                            },
                        },
                        required: ['effectId'],
                    },
                },
                {
                    id: 'segment', name: 'Control segment', icon: 'Rows3',
                    description: 'Turn a single segment on or off with its own brightness',
                    i18n: { es: { name: 'Controlar segmento', description: 'Enciende o apaga un segmento con su propio brillo' }, en: { name: 'Control segment', description: 'Turn a single segment on or off with its own brightness' } },
                    surface: 'control',
                    component: 'smart-home',
                    variables: [{ name: 'wledOn', type: 'bool', label: 'WLED strip on', i18n: { es: { label: 'Tira WLED encendida' }, en: { label: 'WLED strip on' } } }],
                    states: [
                        { value: 'on', label: 'On', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Off', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            host: hostProp, port: portProp,
                            segmentId: {
                                type: 'integer', title: 'Segment id',
                                description: 'Segment number from the WLED web UI (0 for the main one)',
                                minimum: 0, maximum: 255,
                                ui: { component: 'input', type: 'number', placeholder: '1' },
                                i18n: {
                                    es: { title: 'ID de segmento', description: 'Número de segmento de la web de WLED (0 para el principal)', placeholder: '1' },
                                    en: { title: 'Segment id', description: 'Segment number from the WLED web UI (0 for the main one)', placeholder: '1' },
                                },
                            },
                            action: {
                                type: 'string', title: 'Segment action',
                                description: 'What to do with the segment',
                                enum: ['on', 'off', 'toggle'], default: 'toggle',
                                ui: { component: 'select', options: [{ value: 'on', label: 'Turn on' }, { value: 'off', label: 'Turn off' }, { value: 'toggle', label: 'Toggle' }] },
                                i18n: {
                                    es: { title: 'Acción de segmento', description: 'Qué hacer con el segmento', options: { on: 'Encender', off: 'Apagar', toggle: 'Alternar' } },
                                    en: { title: 'Segment action', description: 'What to do with the segment', options: { on: 'Turn on', off: 'Turn off', toggle: 'Toggle' } },
                                },
                            },
                            brightness: {
                                type: 'integer', title: 'Brightness',
                                description: 'Segment brightness in percent, 1 to 100 (empty keeps the current one)',
                                minimum: 1, maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                i18n: {
                                    es: { title: 'Brillo', description: 'Brillo del segmento en porcentaje, 1 a 100 (vacío mantiene el actual)', placeholder: '80' },
                                    en: { title: 'Brightness', description: 'Segment brightness in percent, 1 to 100 (empty keeps the current one)', placeholder: '80' },
                                },
                            },
                        },
                        required: ['segmentId'],
                    },
                },
                {
                    id: 'status', name: 'Read state', icon: 'Activity',
                    description: 'Read power, brightness, color, effect and preset',
                    i18n: { es: { name: 'Leer estado', description: 'Lee encendido, brillo, color, efecto y preset' }, en: { name: 'Read state', description: 'Read power, brightness, color, effect and preset' } },
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [{ name: 'wledOn', type: 'bool', label: 'WLED strip on', i18n: { es: { label: 'Tira WLED encendida' }, en: { label: 'WLED strip on' } } }],
                    schema: {
                        type: 'object',
                        properties: { host: hostProp, port: portProp },
                        required: [],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('power', this.executePower.bind(this))
        handlers.set('brightness', this.executeBrightness.bind(this))
        handlers.set('color', this.executeColor.bind(this))
        handlers.set('preset', this.executePreset.bind(this))
        handlers.set('effect', this.executeEffect.bind(this))
        handlers.set('segment', this.executeSegment.bind(this))
        handlers.set('status', this.executeStatus.bind(this))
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

    private resolveBase(params: any): string {
        const host = String(params?.host ?? this.setting('host') ?? '').trim()
        let port = DEFAULT_HTTP_PORT
        const rawPort = params?.port ?? this.setting('port')
        if (rawPort !== undefined && rawPort !== '' && rawPort !== null) port = Number(rawPort)
        return baseUrlOf(host, port)
    }

    private toConnectionError(error: any, base: string, label: string): Error {
        if (error instanceof Error && error.name === 'AbortError') {
            return new Error(`The WLED device at ${base} did not respond within 8s (${label}): is it powered and on the same LAN?`)
        }
        const msg = error instanceof Error ? error.message : String(error)
        if (/ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|fetch failed|network/i.test(msg)) {
            return new Error(`Could not reach the WLED device at ${base} (${label}): device not found on the LAN. Use a fixed IP. Detail: ${msg.slice(0, 160)}`)
        }
        return new Error(`WLED request failed (${label}): ${msg.slice(0, 200)}`)
    }

    private async postState(base: string, body: Record<string, unknown>, label: string): Promise<any> {
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/json/state`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        } catch (error) {
            throw this.toConnectionError(error, base, label)
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`The WLED device returned error ${response.status} (${label})${detail ? `: ${detail}` : ''}`)
        }
        return response.json().catch(() => null)
    }

    private async readState(base: string): Promise<any> {
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/json/state`, { method: 'GET' })
        } catch (error) {
            throw this.toConnectionError(error, base, 'read state')
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`The WLED device returned error ${response.status} (read state)${detail ? `: ${detail}` : ''}`)
        }
        return response.json().catch(() => null)
    }

    private async executePower(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        const action = params?.action ?? 'toggle'
        if (!['on', 'off', 'toggle'].includes(action)) {
            throw new Error(`Invalid action: "${action}". Use on, off or toggle.`)
        }
        let target: boolean
        if (action === 'toggle') {
            const state = await this.readState(base)
            target = !(state?.on === true)
        } else {
            target = action === 'on'
        }
        this.context.log('info', `WLED: ${base} -> power ${target ? 'on' : 'off'}`)
        await this.postState(base, { on: target }, 'power')
        return { success: true, action: 'power', state: target ? 'on' : 'off', on: target }
    }

    private async executeBrightness(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        const pct = Number(params?.brightness)
        if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
            throw new Error(`Invalid brightness: "${params?.brightness}". Use an integer from 1 to 100.`)
        }
        this.context.log('info', `WLED: ${base} -> brightness ${pct}`)
        await this.postState(base, { on: true, bri: wledBrightnessToBri(pct) }, 'brightness')
        return { success: true, action: 'brightness', state: 'on', on: true, brightness: pct }
    }

    private async executeColor(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        const hex = String(params?.colorHex ?? '').trim()
        const [r, g, b] = hexToRgb(hex)
        const segmentId = params?.segmentId === undefined || params?.segmentId === '' ? 0 : Number(params.segmentId)
        if (!Number.isInteger(segmentId) || segmentId < 0 || segmentId > 255) {
            throw new Error(`Invalid segment id: "${params?.segmentId}". Use an integer from 0 to 255.`)
        }
        this.context.log('info', `WLED: ${base} -> color ${hex} (segment ${segmentId})`)
        await this.postState(base, { on: true, seg: [{ id: segmentId, col: [[r, g, b]] }] }, 'color')
        return { success: true, action: 'color', state: 'on', on: true, colorHex: hex, segmentId }
    }

    private async executePreset(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        const body = buildStateBody({ presetId: Number(params?.presetId) })
        this.context.log('info', `WLED: ${base} -> preset ${body.ps}`)
        await this.postState(base, body, 'preset')
        return { success: true, action: 'preset', presetId: body.ps }
    }

    private async executeEffect(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        const body = buildStateBody({
            effectId: Number(params?.effectId),
            speed: params?.speed === undefined || params?.speed === '' ? undefined : Number(params.speed),
            intensity: params?.intensity === undefined || params?.intensity === '' ? undefined : Number(params.intensity),
            segmentId: params?.segmentId === undefined || params?.segmentId === '' ? 0 : Number(params.segmentId),
        })
        this.context.log('info', `WLED: ${base} -> effect ${(body.seg as any[])[0]?.fx}`)
        await this.postState(base, { on: true, ...body }, 'effect')
        const seg = (body.seg as any[])[0] ?? {}
        return { success: true, action: 'effect', state: 'on', on: true, effectId: seg.fx, segmentId: seg.id ?? 0 }
    }

    private async executeSegment(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        const segmentId = Number(params?.segmentId)
        if (!Number.isInteger(segmentId) || segmentId < 0 || segmentId > 255) {
            throw new Error(`Invalid segment id: "${params?.segmentId}". Use an integer from 0 to 255.`)
        }
        const action = params?.action ?? 'toggle'
        if (!['on', 'off', 'toggle'].includes(action)) {
            throw new Error(`Invalid action: "${action}". Use on, off or toggle.`)
        }
        let target: boolean
        if (action === 'toggle') {
            const state = await this.readState(base)
            const seg = (Array.isArray(state?.seg) ? state.seg : []).find((s: any) => Number(s?.id) === segmentId) ?? state?.seg?.[0]
            target = !(seg?.on === true)
        } else {
            target = action === 'on'
        }
        const segBody: Record<string, unknown> = { id: segmentId, on: target }
        if (params?.brightness !== undefined && params?.brightness !== '') {
            const pct = Number(params.brightness)
            if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
                throw new Error(`Invalid brightness: "${params?.brightness}". Use an integer from 1 to 100.`)
            }
            segBody.bri = wledBrightnessToBri(pct)
        }
        this.context.log('info', `WLED: ${base} -> segment ${segmentId} ${target ? 'on' : 'off'}`)
        await this.postState(base, { seg: [segBody] }, 'segment')
        return { success: true, action: 'segment', state: target ? 'on' : 'off', on: target, segmentId }
    }

    private async executeStatus(params: any, _context: any): Promise<any> {
        const base = this.resolveBase(params)
        this.context.log('info', `WLED: ${base} -> read state`)
        const json = await this.readState(base)
        const status = parseWledStatus(json)
        return { success: true, action: 'status', state: status.on ? 'on' : 'off', ...status }
    }

    public dispose(): void {
        // No persistent state.
    }
}
