/**
 * Native HTTP Plugin
 * Make HTTP requests (con timeout, límite de tamaño y métodos validados).
 * Includes a generic polling action (http.api-poll) that maps JSON fields
 * to global variables for live titles and looks.
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { getVariableStore } from '../variables/store'
import { validateVarName } from '../variables/types'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const REQUEST_TIMEOUT_MS = 15000
const MAX_BODY_CHARS = 2 * 1024 * 1024 // 2MB
const ALLOWED_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']
const POLL_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

export const API_POLL_DEFAULT_TIMEOUT_MS = 15000
export const API_POLL_PREVIEW_MAX_CHARS = 20000
export const API_POLL_DEFAULT_INTERVAL_MS = 60000
export const API_POLL_MIN_TIMEOUT_MS = 500
export const API_POLL_MAX_TIMEOUT_MS = 30000
export const API_POLL_MIN_INTERVAL_MS = 5000
export const API_POLL_MAX_INTERVAL_MS = 600000

const VAR_NAME_MAX = 40

export type ApiPollVarType = 'bool' | 'numeric' | 'txt'

/** Split a `data[0].readings[0].glucose` style path into tokens. Pure. */
export function parsePathTokens(path: string): Array<string | number> {
    const out: Array<string | number> = []
    const re = /([^.[\]]+)|\[(\d+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\]/g
    const src = String(path ?? '')
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) !== null) {
        if (m[1] !== undefined) {
            out.push(m[1])
        } else if (m[2] !== undefined) {
            const inner = m[2]
            if (/^\d+$/.test(inner)) {
                out.push(Number(inner))
            } else {
                const quote = inner[0]
                let s = inner.slice(1, -1)
                try {
                    s = JSON.parse(`${quote}${s}${quote}`)
                } catch {
                    // single-quoted escapes (e.g. ['a\'b']) are not valid
                    // JSON, so unescape backslash sequences manually
                    s = s.replace(/\\(.)/g, '$1')
                }
                out.push(s)
            }
        }
    }
    return out
}

/** Null-safe read of a dot+bracket path. Returns undefined when missing. Pure. */
export function resolvePath(root: unknown, path: string): unknown {
    if (!path || typeof path !== 'string') return undefined
    const tokens = parsePathTokens(path)
    if (tokens.length === 0) return undefined
    let cur: any = root
    for (const t of tokens) {
        if (cur === null || cur === undefined) return undefined
        if (typeof t === 'number') {
            if (!Array.isArray(cur) || t < 0 || t >= cur.length) return undefined
            cur = cur[t]
        } else {
            if (typeof cur !== 'object') return undefined
            if (!(t in cur)) return undefined
            cur = (cur as Record<string, unknown>)[t]
        }
    }
    return cur
}

const TRUE_STRINGS = new Set(['1', 'true', 'on', 'yes', 'y', 'enabled', 'engaged', 'open', 'up', 'ok'])
const FALSE_STRINGS = new Set(['0', 'false', 'off', 'no', 'n', 'disabled', 'closed', 'down', '', 'none', 'null', 'nil'])

/** Coerce a JSON value to the declared mapping type. Pure. */
export function coerceType(value: unknown, type: string): boolean | number | string {
    const t = String(type ?? '').trim().toLowerCase()
    if (t === 'bool' || t === 'boolean') {
        if (typeof value === 'boolean') return value
        if (typeof value === 'number') {
            if (!Number.isFinite(value)) return false
            return value !== 0
        }
        if (typeof value === 'string') {
            const s = value.trim().toLowerCase()
            if (TRUE_STRINGS.has(s)) return true
            if (FALSE_STRINGS.has(s)) return false
            return s.length > 0
        }
        if (value === null || value === undefined) return false
        return Boolean(value)
    }
    if (t === 'numeric' || t === 'number' || t === 'num') {
        if (typeof value === 'number') return Number.isFinite(value) ? value : 0
        if (typeof value === 'boolean') return value ? 1 : 0
        if (typeof value === 'string') {
            const n = Number(value.trim())
            return Number.isFinite(n) ? n : 0
        }
        const n = Number(value as any)
        return Number.isFinite(n) ? n : 0
    }
    // txt / text / string (default)
    if (value === null || value === undefined) return ''
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    try {
        return JSON.stringify(value) ?? ''
    } catch {
        return String(value)
    }
}

/** VariableStore type for a mapping type. Pure. */
export function varStoreTypeFor(type: string): 'bool' | 'numeric' | 'text' {
    const t = String(type ?? '').trim().toLowerCase()
    if (t === 'bool' || t === 'boolean') return 'bool'
    if (t === 'numeric' || t === 'number' || t === 'num') return 'numeric'
    return 'text'
}

const DUNDER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Validate a mapping varName with the shared VariableStore rules. Pure. */
export function isValidMappingVarName(name: unknown): boolean {
    if (typeof name !== 'string') return false
    const s = name.trim()
    if (DUNDER_KEYS.has(s)) return false
    try {
        validateVarName(s)
        return true
    } catch {
        return false
    }
}

/** Normalize a mapping entry; returns null when unusable. Pure. */
export function normalizeMapping(entry: any): { path: string; varName: string; type: ApiPollVarType } | null {
    if (!entry || typeof entry !== 'object') return null
    const path = String((entry as any).path ?? '').trim()
    const varName = String((entry as any).varName ?? (entry as any).name ?? '').trim()
    const rawType = String((entry as any).type ?? 'txt').trim().toLowerCase()
    const type: ApiPollVarType =
        rawType === 'bool' || rawType === 'boolean' ? 'bool'
        : rawType === 'numeric' || rawType === 'number' || rawType === 'num' ? 'numeric'
        : 'txt'
    if (!path || !isValidMappingVarName(varName)) return null
    return { path, varName, type }
}

/** Accept an array or a JSON string of mappings. Pure. */
export function normalizeMappings(input: unknown): Array<{ path: string; varName: string; type: ApiPollVarType }> {
    let list: unknown = input
    if (typeof list === 'string') {
        const s = list.trim()
        if (!s) return []
        try {
            list = JSON.parse(s)
        } catch {
            return []
        }
    }
    if (!Array.isArray(list)) return []
    const out: Array<{ path: string; varName: string; type: ApiPollVarType }> = []
    for (const e of list) {
        const n = normalizeMapping(e)
        if (n) out.push(n)
    }
    return out
}

/** Accept an object or a JSON string of string key-values. Pure. */
export function normalizeStringMap(input: unknown): Record<string, string> {
    const empty = (): Record<string, string> => Object.create(null)
    let obj: unknown = input
    if (typeof obj === 'string') {
        const s = obj.trim()
        if (!s) return empty()
        try {
            obj = JSON.parse(s)
        } catch {
            return empty()
        }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return empty()
    // Null-prototype: user-supplied keys such as __proto__ must survive
    // as own properties instead of hitting Object.prototype setters.
    const out: Record<string, string> = empty()
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        if (v === undefined || v === null) continue
        out[String(k)] = typeof v === 'string' ? v : String(v)
    }
    return out
}

/** Append query params to a URL (values are stringified). Pure. */
export function buildUrlWithQuery(url: string, queryParams: unknown): string {
    const map = normalizeStringMap(queryParams)
    const keys = Object.keys(map)
    if (keys.length === 0) return String(url)
    const u = new URL(String(url))
    for (const k of keys) u.searchParams.append(k, map[k])
    return u.toString()
}

/** Copy of headers with secret values redacted for logs. Pure. */
export function sanitizeHeadersForLog(headers: unknown): Record<string, string> {
    const map = normalizeStringMap(headers)
    const out: Record<string, string> = Object.create(null)
    for (const [k, v] of Object.entries(map)) {
        if (k.toLowerCase() === 'authorization') out[k] = '[redacted]'
        else out[k] = v
    }
    return out
}

/** Try to parse body text as JSON. Pure. */
export function parseJsonSafe(text: string): { ok: boolean; data?: unknown; error?: string } {
    try {
        return { ok: true, data: JSON.parse(text) }
    } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'Invalid JSON' }
    }
}

/**
 * Apply mappings to a parsed JSON payload. Pure (no store writes).
 * Mappings whose path is absent (undefined) are SKIPPED so the previously
 * published global value is retained; an explicit JSON null IS published
 * (coerced to the declared type).
 */
export function extractMappedValues(
    payload: unknown,
    mappings: Array<{ path: string; varName: string; type: ApiPollVarType }>,
): Record<string, boolean | number | string> {
    const values: Record<string, boolean | number | string> = {}
    for (const m of mappings) {
        const raw = resolvePath(payload, m.path)
        if (raw === undefined) continue
        values[m.varName] = coerceType(raw, m.type)
    }
    return values
}

const SUGGEST_RESERVED = new Set([
    'y', 'o', 'no', 'and', 'or', 'not', 'true', 'false', 'verdadero', 'falso',
    'hora', 'minuto', 'segundo', 'dia', 'perfil', 'pagina', 'vars',
])

/** Suggest a variable name from a path's last segment. Pure. */
export function suggestVarName(path: string): string {
    const tokens = parsePathTokens(path)
    for (let i = tokens.length - 1; i >= 0; i--) {
        const t = tokens[i]
        if (typeof t === 'string' && t.trim()) {
            let s = t.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
            if (/^[0-9]/.test(s)) s = `v_${s}`
            if (!s) continue
            // The VariableStore rejects reserved names: prefix them so the
            // suggestion is always usable as-is.
            if (SUGGEST_RESERVED.has(s)) s = `v_${s}`
            return s.slice(0, VAR_NAME_MAX)
        }
    }
    return 'apiValue'
}

/** Infer a mapping type from a sample JSON value. Pure. */
export function inferMappingType(value: unknown): ApiPollVarType {
    if (typeof value === 'boolean') return 'bool'
    if (typeof value === 'number' && Number.isFinite(value)) return 'numeric'
    return 'txt'
}

export class HttpPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'http',
            name: 'HTTP Requests',
            version: '1.2.0',
            description: 'Make HTTP/HTTPS requests to APIs and webhooks, or poll a JSON API into live variables',
            i18n: { es: { name: 'Peticiones HTTP', description: 'Realiza peticiones HTTP/HTTPS a APIs y webhooks, o sondea una API JSON hacia variables en vivo' }, en: { name: 'HTTP Requests', description: 'Make HTTP/HTTPS requests to APIs and webhooks, or poll a JSON API into live variables' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['http', 'network'],
            actions: [
                {
                    id: 'http',
                    name: 'HTTP Request',
                    description: 'Make an HTTP request',
                    i18n: { es: { name: 'Petición HTTP', description: 'Realiza una petición HTTP' }, en: { name: 'HTTP Request', description: 'Make an HTTP request' } },
                    icon: 'Globe',
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            url: {
                                type: 'string',
                                format: 'uri',
                                title: 'URL',
                                description: 'The URL to request. Supports {{variables}}.',
                                ui: {
                                    component: 'input',
                                    type: 'url',
                                    placeholder: 'https://api.example.com/endpoint'
                                }
                            ,
                                i18n: { es: { 'title': 'URL', 'description': 'La URL a solicitar. Admite {{variables}}.', 'placeholder': 'https://api.example.com/endpoint' }, en: { 'title': 'URL', 'description': 'The URL to request. Supports {{variables}}.', 'placeholder': 'https://api.example.com/endpoint' } },},
                            method: {
                                type: 'string',
                                title: 'Método',
                                enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
                                default: 'GET',
                                description: 'HTTP method',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'GET', label: 'GET' },
                                        { value: 'POST', label: 'POST' },
                                        { value: 'PUT', label: 'PUT' },
                                        { value: 'DELETE', label: 'DELETE' },
                                        { value: 'PATCH', label: 'PATCH' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Método', 'description': 'Método HTTP', 'options': { 'GET': 'GET', 'POST': 'POST', 'PUT': 'PUT', 'DELETE': 'DELETE', 'PATCH': 'PATCH' } }, en: { 'title': 'Method', 'description': 'HTTP method', 'options': { 'GET': 'GET', 'POST': 'POST', 'PUT': 'PUT', 'DELETE': 'DELETE', 'PATCH': 'PATCH' } } },},
                            headers: {
                                type: 'object',
                                title: 'Headers',
                                description: 'HTTP headers as JSON (e.g. {"Authorization":"Bearer ..."}). Values support {{variables}}. Shown in advanced mode.',
                                default: {},
                                ui: {
                                    component: 'json',
                                    placeholder: '{"Authorization": "Bearer ..."}'
                                }
                            ,
                                i18n: { es: { 'title': 'Cabeceras', 'description': 'Cabeceras HTTP en JSON (p. ej. {"Authorization":"Bearer ..."}). Los valores admiten {{variables}}. Visible en modo avanzado.', 'placeholder': '{"Authorization": "Bearer ..."}' }, en: { 'title': 'Headers', 'description': 'HTTP headers as JSON (e.g. {"Authorization":"Bearer ..."}). Values support {{variables}}. Shown in advanced mode.', 'placeholder': '{"Authorization": "Bearer ..."}' } },},
                            queryParams: {
                                type: 'object',
                                title: 'Query',
                                description: 'Query string parameters as JSON (e.g. {"q":"bun"}). Values support {{variables}}.',
                                default: {},
                                ui: {
                                    component: 'json',
                                    placeholder: '{"q": "bun"}'
                                }
                            ,
                                i18n: { es: { 'title': 'Consulta', 'description': 'Parámetros de la query en JSON (p. ej. {"q":"bun"}). Los valores admiten {{variables}}.', 'placeholder': '{"q": "bun"}' }, en: { 'title': 'Query', 'description': 'Query string parameters as JSON (e.g. {"q":"bun"}). Values support {{variables}}.', 'placeholder': '{"q": "bun"}' } },},
                            body: {
                                title: 'Cuerpo de la petición',
                                description: 'Request body (for POST/PUT/PATCH). Object is sent as JSON, string is sent raw. Supports {{variables}}.',
                                default: null,
                                ui: {
                                    component: 'textarea',
                                    placeholder: '{"key": "value"}',
                                    rows: 4
                                }
                            ,
                                i18n: { es: { 'title': 'Cuerpo de la petición', 'description': 'Cuerpo de la petición (para POST/PUT/PATCH). Un objeto se envía como JSON, un texto se envía tal cual. Admite {{variables}}.', 'placeholder': '{"key": "value"}' }, en: { 'title': 'Request body', 'description': 'Request body (for POST/PUT/PATCH). An object is sent as JSON, a string is sent raw. Supports {{variables}}.', 'placeholder': '{"key": "value"}' } },},
                            timeoutMs: {
                                type: 'number',
                                title: 'Tiempo límite (ms)',
                                description: 'Timeout de la petición (por defecto 15000, máx 60000)',
                                default: REQUEST_TIMEOUT_MS,
                                minimum: 500,
                                maximum: 60000,
                                ui: { component: 'input', type: 'number', min: 500, max: 60000, placeholder: '15000' }
                            ,
                                i18n: { es: { 'title': 'Tiempo límite (ms)', 'description': 'Timeout de la petición (por defecto 15000, máx 60000)', 'placeholder': '15000' }, en: { 'title': 'Timeout (ms)', 'description': 'Request timeout (15000 by default, 60000 max)', 'placeholder': '15000' } },}
                        },
                        required: ['url']
                    }
                },
                {
                    id: 'api-poll',
                    name: 'HTTP API Poll',
                    description: 'Poll a JSON API on an interval and map fields to global variables (live titles and looks)',
                    i18n: { es: { name: 'Sondeo de API HTTP', description: 'Sondea una API JSON con un intervalo y mapea campos a variables globales (títulos y aspectos en vivo)' }, en: { name: 'HTTP API Poll', description: 'Poll a JSON API on an interval and map fields to global variables (live titles and looks)' } },
                    icon: 'Globe',
                    dynamic: true,
                    surface: 'control',
                    pollMs: API_POLL_DEFAULT_INTERVAL_MS,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [],
                    states: [
                        { value: 'ok', label: 'OK', icon: 'Check', i18n: { es: { label: 'OK' }, en: { label: 'OK' } } },
                        { value: 'error', label: 'Error', icon: 'TriangleAlert', i18n: { es: { label: 'Error' }, en: { label: 'Error' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            url: {
                                type: 'string',
                                format: 'uri',
                                title: 'URL',
                                description: 'JSON API URL to poll. Supports {{variables}}.',
                                ui: { component: 'input', type: 'url', placeholder: 'https://api.example.com/status' },
                                i18n: { es: { title: 'URL', description: 'URL de la API JSON a sondear. Admite {{variables}}.', placeholder: 'https://api.example.com/status' }, en: { title: 'URL', description: 'JSON API URL to poll. Supports {{variables}}.', placeholder: 'https://api.example.com/status' } },
                            },
                            method: {
                                type: 'string',
                                title: 'Method',
                                enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
                                default: 'GET',
                                description: 'HTTP method',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'GET', label: 'GET' },
                                        { value: 'POST', label: 'POST' },
                                        { value: 'PUT', label: 'PUT' },
                                        { value: 'DELETE', label: 'DELETE' },
                                        { value: 'PATCH', label: 'PATCH' }
                                    ]
                                },
                                i18n: { es: { title: 'Método', description: 'Método HTTP', options: { 'GET': 'GET', 'POST': 'POST', 'PUT': 'PUT', 'DELETE': 'DELETE', 'PATCH': 'PATCH' } }, en: { title: 'Method', description: 'HTTP method', options: { 'GET': 'GET', 'POST': 'POST', 'PUT': 'PUT', 'DELETE': 'DELETE', 'PATCH': 'PATCH' } } },
                            },
                            headers: {
                                type: 'object',
                                title: 'Headers',
                                description: 'HTTP headers as JSON. Values support {{variables}}. Authorization values are never logged.',
                                default: {},
                                ui: { component: 'json', placeholder: '{"Authorization": "Bearer ..."}' },
                                i18n: { es: { title: 'Cabeceras', description: 'Cabeceras HTTP en JSON. Los valores admiten {{variables}}. Los valores de Authorization nunca se registran.', placeholder: '{"Authorization": "Bearer ..."}' }, en: { title: 'Headers', description: 'HTTP headers as JSON. Values support {{variables}}. Authorization values are never logged.', placeholder: '{"Authorization": "Bearer ..."}' } },
                            },
                            queryParams: {
                                type: 'object',
                                title: 'Query',
                                description: 'Query string parameters as JSON. Values support {{variables}}.',
                                default: {},
                                ui: { component: 'json', placeholder: '{"q": "bun"}' },
                                i18n: { es: { title: 'Consulta', description: 'Parámetros de la query en JSON. Los valores admiten {{variables}}.', placeholder: '{"q": "bun"}' }, en: { title: 'Query', description: 'Query string parameters as JSON. Values support {{variables}}.', placeholder: '{"q": "bun"}' } },
                            },
                            body: {
                                title: 'Body',
                                description: 'Request body for POST/PUT/PATCH (object sent as JSON, string sent raw). Supports {{variables}}.',
                                default: null,
                                ui: { component: 'textarea', placeholder: '{"key": "value"}', rows: 4 },
                                i18n: { es: { title: 'Cuerpo', description: 'Cuerpo para POST/PUT/PATCH (objeto como JSON, texto tal cual). Admite {{variables}}.', placeholder: '{"key": "value"}' }, en: { title: 'Body', description: 'Request body for POST/PUT/PATCH (object sent as JSON, string sent raw). Supports {{variables}}.', placeholder: '{"key": "value"}' } },
                            },
                            timeoutMs: {
                                type: 'number',
                                title: 'Timeout (ms)',
                                description: 'Per-request timeout in ms (500-60000, default 15000)',
                                default: API_POLL_DEFAULT_TIMEOUT_MS,
                                minimum: 500,
                                maximum: 30000,
                                ui: { component: 'input', type: 'number', min: 500, max: 30000, placeholder: '15000' },
                                i18n: { es: { title: 'Tiempo límite (ms)', description: 'Timeout por petición en ms (500-30000, por defecto 15000; el ejecutor responde a los 30 s)', placeholder: '15000' }, en: { title: 'Timeout (ms)', description: 'Per-request timeout in ms (500-30000, default 15000; the runner answers at 30 s)', placeholder: '15000' } },
                            },
                            intervalMs: {
                                type: 'number',
                                title: 'Interval (ms)',
                                description: 'Polling interval in ms (5000-600000, default 60000). Used as the dynamic poll cadence.',
                                default: API_POLL_DEFAULT_INTERVAL_MS,
                                minimum: 5000,
                                maximum: 600000,
                                ui: { component: 'input', type: 'number', min: 5000, max: 600000, placeholder: '60000' },
                                i18n: { es: { title: 'Intervalo (ms)', description: 'Intervalo de sondeo en ms (5000-600000, por defecto 60000). Es la cadencia del sondeo dinámico.', placeholder: '60000' }, en: { title: 'Interval (ms)', description: 'Polling interval in ms (5000-600000, default 60000). Used as the dynamic poll cadence.', placeholder: '60000' } },
                            },
                            mappings: {
                                type: 'array',
                                title: 'Mappings',
                                description: 'JSON paths to global variables, e.g. [{"path":"data[0].glucose","varName":"glucose","type":"numeric"}]. Types: bool, numeric, txt. Variables update live (titles {{var}} and looks).',
                                default: [],
                                items: { type: 'object' },
                                ui: { component: 'textarea', placeholder: '[{"path":"data[0].glucose","varName":"glucose","type":"numeric"}]', rows: 5 },
                                i18n: { es: { title: 'Mapeos', description: 'Rutas JSON a variables globales, p. ej. [{"path":"data[0].glucose","varName":"glucose","type":"numeric"}]. Tipos: bool, numeric, txt. Las variables se actualizan en vivo (títulos {{var}} y aspectos). Los campos ausentes se omiten (se conserva el último valor).', placeholder: '[{"path":"data[0].glucose","varName":"glucose","type":"numeric"}]' }, en: { title: 'Mappings', description: 'JSON paths to global variables, e.g. [{"path":"data[0].glucose","varName":"glucose","type":"numeric"}]. Types: bool, numeric, txt. Variables update live (titles {{var}} and looks). Absent fields are skipped (last value kept).', placeholder: '[{"path":"data[0].glucose","varName":"glucose","type":"numeric"}]' } },
                            },
                        },
                        required: ['url']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('http', this.executeHttpAction.bind(this))
        handlers.set('api-poll', this.executeApiPoll.bind(this))
        return handlers
    }

    private renderLenient(value: string): string {
        try {
            return getVariableStore().renderLenient(value)
        } catch {
            return value
        }
    }

    /**
     * Recursively interpolate {{variables}} in string leaves of JSON bodies.
     * Unknown names stay intact (renderLenient), so Home Assistant Jinja
     * templates and other literal {{}} survive; only known daemon
     * variables are substituted. Non-string values pass through untouched.
     */
    private deepInterpolate(value: unknown): unknown {
        if (typeof value === 'string') {
            return value.includes('{{') ? this.renderLenient(value) : value
        }
        if (Array.isArray(value)) return value.map((v) => this.deepInterpolate(v))
        if (value && typeof value === 'object') {
            const out: Record<string, unknown> = Object.create(null)
            for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
                out[k] = this.deepInterpolate(v)
            }
            return out
        }
        return value
    }

    /** Encode a body param: objects as JSON (interpolated), strings as-is. */
    private encodeBody(rawBody: unknown): string | undefined {
        if (!rawBody) return undefined
        if (typeof rawBody === 'string') {
            return rawBody.includes('{{') ? this.renderLenient(rawBody) : rawBody
        }
        return JSON.stringify(this.deepInterpolate(rawBody))
    }

    private interpolateStringMap(input: unknown): Record<string, string> {
        const map = normalizeStringMap(input)
        const out: Record<string, string> = {}
        for (const [k, v] of Object.entries(map)) {
            out[k] = v.includes('{{') ? this.renderLenient(v) : v
        }
        return out
    }

    private async executeHttpAction(params: any, context: any): Promise<any> {
        const { url: rawUrl, method = 'GET', headers: rawHeaders = {}, body: rawBody, timeoutMs = REQUEST_TIMEOUT_MS, queryParams: rawQuery } = params

        const url = typeof rawUrl === 'string' && rawUrl.includes('{{') ? this.renderLenient(rawUrl) : rawUrl
        if (!url) {
            throw new Error('URL is required for HTTP action')
        }
        const upperMethod = String(method).toUpperCase()
        if (!ALLOWED_METHODS.includes(upperMethod)) {
            throw new Error(`Método HTTP no permitido: "${method}" (válidos: ${ALLOWED_METHODS.join(', ')})`)
        }
        const headers = this.interpolateStringMap(rawHeaders)
        const query = this.interpolateStringMap(rawQuery)
        let finalUrl = String(url)
        try {
            if (Object.keys(query).length > 0) finalUrl = buildUrlWithQuery(finalUrl, query)
        } catch {
            throw new Error(`URL no válida: "${url}"`)
        }
        let parsed: URL
        try {
            parsed = new URL(finalUrl)
        } catch {
            throw new Error(`URL no válida: "${url}"`)
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error(`Protocolo no permitido: ${parsed.protocol} (solo http/https)`)
        }
        if (LOCAL_HOSTS.has(parsed.hostname)) {
            this.context.log('warn', `HTTP a localhost: ${upperMethod} ${parsed.hostname} (el plugin http no expone secretos del daemon)`)
        }
        const timeout = Math.min(Math.max(Number(timeoutMs) || REQUEST_TIMEOUT_MS, 500), 60000)

        this.context.log('info', `Making HTTP request: ${upperMethod} ${parsed.hostname}${parsed.pathname}`, {
            headers: sanitizeHeadersForLog(headers),
        })

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeout)
        try {
            // Legacy serialization (unchanged behavior): any provided body
            // is sent on any method, JSON-encoded (so a string body goes
            // quoted). Nested {{variables}} in objects are interpolated;
            // unknown names stay intact for Jinja-style templates.
            const body = rawBody ? JSON.stringify(this.deepInterpolate(rawBody)) : undefined
            const response = await fetch(finalUrl, {
                method: upperMethod,
                headers,
                body,
                signal: controller.signal
            })

            const responseBody = await response.text()
            if (responseBody.length > MAX_BODY_CHARS) {
                throw new Error(`Respuesta HTTP excede 2MB (${responseBody.length} caracteres)`)
            }

            this.context.log('info', `HTTP request completed: ${upperMethod} ${parsed.hostname}${parsed.pathname}`, {
                status: response.status,
                statusText: response.statusText
            })

            return {
                status: response.status,
                statusText: response.statusText,
                headers: Object.fromEntries(response.headers.entries()),
                body: responseBody
            }
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                throw new Error(`La petición HTTP tardó demasiado (timeout de ${timeout} ms): ${upperMethod} ${finalUrl}`)
            }
            this.context.log('error', `HTTP request failed: ${error}`, { method: upperMethod })
            throw error
        } finally {
            clearTimeout(timer)
        }
    }

    private async executeApiPoll(params: any, context: any): Promise<any> {
        const {
            url: rawUrl,
            method = 'GET',
            headers: rawHeaders = {},
            queryParams: rawQuery = {},
            body: rawBody,
            timeoutMs = API_POLL_DEFAULT_TIMEOUT_MS,
            intervalMs = API_POLL_DEFAULT_INTERVAL_MS,
            mappings: rawMappings = [],
        } = params ?? {}

        const url = typeof rawUrl === 'string' && rawUrl.includes('{{') ? this.renderLenient(rawUrl) : rawUrl
        if (!url || typeof url !== 'string' || !url.trim()) {
            throw new Error('URL is required for HTTP API poll')
        }
        const upperMethod = String(method ?? 'GET').toUpperCase()
        if (!POLL_METHODS.includes(upperMethod)) {
            throw new Error(`HTTP method not allowed for api-poll: "${method}" (valid: ${POLL_METHODS.join(', ')})`)
        }
        const headers = this.interpolateStringMap(rawHeaders)
        const query = this.interpolateStringMap(rawQuery)
        let finalUrl = url.trim()
        try {
            if (Object.keys(query).length > 0) finalUrl = buildUrlWithQuery(finalUrl, query)
        } catch {
            throw new Error(`Invalid URL: "${url}"`)
        }
        let parsed: URL
        try {
            parsed = new URL(finalUrl)
        } catch {
            throw new Error(`Invalid URL: "${url}"`)
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error(`Protocol not allowed: ${parsed.protocol} (http/https only)`)
        }
        if (LOCAL_HOSTS.has(parsed.hostname)) {
            this.context.log('warn', `HTTP API poll to localhost: ${upperMethod} ${parsed.hostname} (the http plugin never exposes daemon secrets)`)
        }
        const timeout = Math.min(Math.max(Number(timeoutMs) || API_POLL_DEFAULT_TIMEOUT_MS, API_POLL_MIN_TIMEOUT_MS), API_POLL_MAX_TIMEOUT_MS)
        const interval = Math.min(Math.max(Number(intervalMs) || API_POLL_DEFAULT_INTERVAL_MS, API_POLL_MIN_INTERVAL_MS), API_POLL_MAX_INTERVAL_MS)
        const mappings = normalizeMappings(rawMappings)
        if (Array.isArray(rawMappings) && rawMappings.length > mappings.length) {
            this.context.log('warn', `HTTP API poll: ${rawMappings.length - mappings.length} mapping(s) ignored (each needs a JSON path and a valid, non-reserved global variable name)`, {})
        }

        this.context.log('info', `Polling HTTP API: ${upperMethod} ${parsed.hostname}${parsed.pathname}`, {
            headers: sanitizeHeadersForLog(headers),
            mappings: mappings.length,
        })

        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeout)
        try {
            const body = this.encodeBody(rawBody)
            const response = await fetch(finalUrl, {
                method: upperMethod,
                headers,
                body: body !== undefined && ['POST', 'PUT', 'PATCH'].includes(upperMethod) ? body : undefined,
                signal: controller.signal,
            })
            const text = await response.text()
            if (text.length > MAX_BODY_CHARS) {
                throw new Error(`HTTP response exceeds 2MB (${text.length} chars)`)
            }
            const status = response.status
            const httpOk = response.ok
            if (!httpOk) {
                // Keep last values on HTTP errors; surface status for looks.
                this.context.log('error', `HTTP API poll failed: ${upperMethod} ${parsed.hostname}${parsed.pathname} -> HTTP ${status}`, {
                    status,
                })
                return { status, ok: false, httpOk: false, values: {}, intervalMs: interval, state: 'error' }
            }
            const parsedJson = parseJsonSafe(text)
            if (!parsedJson.ok) {
                this.context.log('error', `HTTP API poll did not return JSON: ${upperMethod} ${parsed.hostname}${parsed.pathname}`, {
                    status,
                    preview: text.slice(0, 200),
                })
                return { status, ok: false, httpOk: false, values: {}, intervalMs: interval, state: 'error', error: 'Response is not JSON' }
            }
            const extracted = extractMappedValues(parsedJson.data, mappings)
            // Publish live (global scope) so {{var}} titles and looks[] follow.
            // Best-effort per variable: one bad name never blocks the rest.
            // The declared mapping type applies to NEW variables; existing
            // ones keep their stored type, so values are read BACK from the
            // store to never report a value that differs from the published one.
            let values: Record<string, boolean | number | string> = { ...extracted }
            try {
                const store = getVariableStore()
                const published: Record<string, boolean | number | string> = {}
                for (const m of mappings) {
                    try {
                        const v = extracted[m.varName]
                        if (v === undefined) continue
                        const updated = await store.set(m.varName, v, { scope: 'global', scopeId: '', type: varStoreTypeFor(m.type), source: 'action:http.api-poll' })
                        published[m.varName] = updated.value as boolean | number | string
                    } catch {
                        // best-effort per variable
                    }
                }
                values = published
            } catch {
                // store unavailable (tests with stubbed handlers): extracted values still returned
            }
            this.context.log('info', `HTTP API poll completed: ${upperMethod} ${parsed.hostname}${parsed.pathname}`, { status, vars: Object.keys(values).length })
            return { status, ok: true, httpOk: true, values, intervalMs: interval, state: 'ok', preview: text.slice(0, API_POLL_PREVIEW_MAX_CHARS) }
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                this.context.log('error', `HTTP API poll timed out after ${timeout} ms: ${upperMethod} ${parsed.hostname}`, {})
                return { status: null, ok: false, httpOk: false, values: {}, intervalMs: interval, state: 'error', error: `Timed out after ${timeout} ms` }
            }
            // Network errors keep last values: report, do not throw (polling must not break buttons).
            this.context.log('error', `HTTP API poll failed: ${error instanceof Error ? error.message : String(error)}`, {})
            return { status: null, ok: false, httpOk: false, values: {}, intervalMs: interval, state: 'error', error: error instanceof Error ? error.message : String(error) }
        } finally {
            clearTimeout(timer)
        }
    }

    public dispose(): void {
        // Cleanup if needed
    }
}
