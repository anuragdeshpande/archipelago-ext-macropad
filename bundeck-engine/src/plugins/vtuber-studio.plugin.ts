/**
 * Native VTube Studio Plugin
 * Controls VTube Studio through its public WebSocket API (default port
 * 8001): trigger hotkeys, load models, activate expressions and load/unload
 * scene items. Cross-platform: only the global WebSocket is used, no new
 * dependencies. Requires the VTube Studio app running with the API enabled.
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

const VTS_DEFAULT_HOST = 'localhost'
const VTS_DEFAULT_PORT = 8001
const VTS_DEFAULT_TIMEOUT_MS = 10000
const VTS_MAX_TIMEOUT_MS = 60000
const VTS_API_NAME = 'VTubeStudioPublicAPI'
const VTS_API_VERSION = '1.0'
const VTS_PLUGIN_NAME = 'BunDeck'
const VTS_PLUGIN_DEVELOPER = 'BunDeck'

let requestCounter = 0

export interface VtuberConnection {
    host: string
    port: number
    secure: boolean
    token: string | null
    timeoutMs: number
    url: string
}

/** WebSocket URL of the VTube Studio API. Pure. */
export function vtuberUrl(host: string, port: number, secure = false): string {
    const h = typeof host === 'string' && host.trim() ? host.trim() : VTS_DEFAULT_HOST
    const p = typeof port === 'number' && Number.isFinite(port) && port > 0 ? Math.floor(port) : VTS_DEFAULT_PORT
    return `${secure ? 'wss' : 'ws'}://${h}:${p}`
}

/** Build a VTube Studio API request envelope. Pure. */
export function buildVtuberRequest(messageType: string, data: Record<string, any> = {}, requestID?: string): Record<string, any> {
    if (!messageType || typeof messageType !== 'string') throw new Error('A VTube Studio messageType is required.')
    return {
        apiName: VTS_API_NAME,
        apiVersion: VTS_API_VERSION,
        requestID: requestID ?? `bundeck-${++requestCounter}`,
        messageType,
        data,
    }
}

/** Normalize a tri-state visible/active parameter (true/false/undefined = toggle). Pure. */
export function normalizeTriState(value: unknown, field: string): boolean | undefined {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
        const s = value.trim().toLowerCase()
        if (['true', 'on', '1', 'show', 'active'].includes(s)) return true
        if (['false', 'off', '0', 'hide', 'inactive'].includes(s)) return false
        if (['toggle', 'auto'].includes(s)) return undefined
    }
    throw new Error(`"${field}" must be true/false or omitted (toggle). Got: ${JSON.stringify(value)}`)
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

type VtuberSend = (messageType: string, data?: Record<string, any>) => Promise<any>

function getWebSocketImpl(): any {
    const WS = (globalThis as any).WebSocket
    if (typeof WS !== 'function') {
        throw new Error('WebSocket is not available in this runtime. VTube Studio control needs a WebSocket-capable daemon.')
    }
    return WS
}

function waitForOpen(ws: any, url: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            try { ws.close() } catch { /* ignore */ }
            reject(new Error(`VTube Studio is not connected at ${url} (timed out after ${timeoutMs} ms). Start VTube Studio and enable "Start API" in its settings.`))
        }, timeoutMs)
        const onOpen = () => { cleanup(); resolve() }
        const onFail = () => {
            cleanup()
            reject(new Error(`VTube Studio is not connected at ${url}. Start VTube Studio and enable "Start API" in its settings (default port ${VTS_DEFAULT_PORT}).`))
        }
        const cleanup = () => {
            clearTimeout(timer)
            try { ws.removeEventListener?.('open', onOpen) } catch { /* ignore */ }
            try { ws.removeEventListener?.('error', onFail) } catch { /* ignore */ }
            try { ws.removeEventListener?.('close', onFail) } catch { /* ignore */ }
        }
        ws.addEventListener('open', onOpen)
        ws.addEventListener('error', onFail)
        ws.addEventListener('close', onFail)
    })
}

function waitForResponse(ws: any, requestID: string, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error(`VTube Studio did not answer request ${requestID} within ${timeoutMs} ms.`))
        }, timeoutMs)
        const onMessage = (event: any) => {
            let msg: any
            try {
                const raw = typeof event?.data === 'string' ? event.data : event?.data?.toString?.() ?? event
                msg = typeof raw === 'string' ? JSON.parse(raw) : raw
            } catch { return }
            if (!msg || msg.requestID !== requestID) return
            if (msg.messageType === 'APIError') {
                cleanup()
                const detail = msg?.data?.message ?? msg?.data?.errorID ?? 'unknown API error'
                reject(new Error(`VTube Studio rejected the request: ${detail}`))
                return
            }
            cleanup()
            resolve(msg?.data ?? {})
        }
        const onClose = () => {
            cleanup()
            reject(new Error('VTube Studio closed the connection while waiting for an answer. Is the app still running?'))
        }
        const cleanup = () => {
            clearTimeout(timer)
            try { ws.removeEventListener?.('message', onMessage) } catch { /* ignore */ }
            try { ws.removeEventListener?.('close', onClose) } catch { /* ignore */ }
        }
        ws.addEventListener('message', onMessage)
        ws.addEventListener('close', onClose)
    })
}

function connectionProps(): Record<string, any> {
    return {
        host: {
            type: 'string', title: 'VTube Studio host',
            description: 'Machine running VTube Studio (normally localhost)',
            default: 'localhost',
            ui: { component: 'input', type: 'text', placeholder: 'localhost' },
            i18n: { es: { 'title': 'Servidor de VTube Studio', 'description': 'Equipo donde se ejecuta VTube Studio (normalmente localhost)', 'placeholder': 'localhost' }, en: { 'title': 'VTube Studio host', 'description': 'Machine running VTube Studio (normally localhost)', 'placeholder': 'localhost' } },
        },
        port: {
            type: 'number', title: 'API port',
            description: 'VTube Studio API port (8001 by default)',
            default: 8001, minimum: 1, maximum: 65535,
            ui: { component: 'input', type: 'number', min: 1, max: 65535, placeholder: '8001' },
            i18n: { es: { 'title': 'Puerto de la API', 'description': 'Puerto de la API de VTube Studio (8001 por defecto)', 'placeholder': '8001' }, en: { 'title': 'API port', 'description': 'VTube Studio API port (8001 by default)', 'placeholder': '8001' } },
        },
        authToken: {
            type: 'string', title: 'API token',
            description: 'Token approved in VTube Studio (leave empty on first run to request one)',
            secret: true,
            ui: { component: 'input', type: 'password', placeholder: '(request on first run)' },
            i18n: { es: { 'title': 'Token de la API', 'description': 'Token aprobado en VTube Studio (vacío en el primer uso para solicitarlo)', 'placeholder': '(se solicita al primer uso)' }, en: { 'title': 'API token', 'description': 'Token approved in VTube Studio (leave empty on first run to request one)', 'placeholder': '(request on first run)' } },
        },
        timeoutMs: {
            type: 'number', title: 'Timeout (ms)',
            description: 'Maximum wait for the VTube Studio answer in milliseconds',
            default: 10000, minimum: 500, maximum: 60000,
            ui: { component: 'hidden' },
            i18n: { es: { 'title': 'Tiempo límite (ms)', 'description': 'Espera máxima de la respuesta de VTube Studio en milisegundos' }, en: { 'title': 'Timeout (ms)', 'description': 'Maximum wait for the VTube Studio answer in milliseconds' } },
        },
    }
}

export class VtuberStudioPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const connection = connectionProps()
        return {
            id: 'vtuber-studio',
            name: 'VTube Studio',
            version: '1.0.0',
            description: 'Control VTube Studio over its API: hotkeys, models, expressions and scene items',
            i18n: {
                es: {
                    name: 'VTube Studio',
                    description: 'Controla VTube Studio vía su API: atajos, modelos, expresiones y objetos de escena',
                    instructions: 'Para conectar con VTube Studio:\n\n1. Abre VTube Studio y activa "Start API" (puerto 8001 por defecto). No necesitas plugin adicional.\n2. En el primer uso deja el token vacío: VTube Studio pedirá aprobar el plugin "BunDeck"; acepta y la acción te devolverá el token.\n3. Guarda ese token aquí o en cada acción. Los parámetros de cada botón tienen prioridad sobre estos valores.\n4. Sin VTube Studio en ejecución (o sin aprobar) las acciones fallan con un error claro, nunca cuelgan el daemon.',
                },
                en: {
                    name: 'VTube Studio',
                    description: 'Control VTube Studio over its API: hotkeys, models, expressions and scene items',
                    instructions: 'To connect to VTube Studio:\n\n1. Open VTube Studio and enable "Start API" (port 8001 by default). No extra plugin is needed.\n2. On first use leave the token empty: VTube Studio will ask you to approve the "BunDeck" plugin; accept and the action will return the token.\n3. Save that token here or on each action. Each button parameters take priority over these values.\n4. Without VTube Studio running (or without approval) actions fail with a clear error and never hang the daemon.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['network'],
            widgets: [
                { id: 'model', kind: 'text', title: 'Current model', description: 'Model currently loaded in VTube Studio', sourceAction: 'status', refreshMs: 10000 },
            ],
            settingsSchema: {
                type: 'object',
                properties: {
                    host: {
                        type: 'string', title: 'VTube Studio host',
                        description: 'Machine running VTube Studio. Each action parameters take priority over these values.',
                        default: 'localhost',
                        ui: { component: 'input', type: 'text', placeholder: 'localhost' },
                        i18n: { es: { 'title': 'Servidor de VTube Studio', 'description': 'Equipo donde se ejecuta VTube Studio. Los parámetros de cada acción tienen prioridad sobre estos valores.', 'placeholder': 'localhost' }, en: { 'title': 'VTube Studio host', 'description': 'Machine running VTube Studio. Each action parameters take priority over these values.', 'placeholder': 'localhost' } },
                    },
                    port: {
                        type: 'number', title: 'API port',
                        description: 'VTube Studio API port',
                        default: 8001, minimum: 1, maximum: 65535,
                        ui: { component: 'input', type: 'number', placeholder: '8001' },
                        i18n: { es: { 'title': 'Puerto de la API', 'description': 'Puerto de la API de VTube Studio', 'placeholder': '8001' }, en: { 'title': 'API port', 'description': 'VTube Studio API port', 'placeholder': '8001' } },
                    },
                    authToken: {
                        type: 'string', title: 'API token',
                        description: 'Token approved in VTube Studio (leave empty on first run to request one)',
                        secret: true,
                        ui: { component: 'input', type: 'password', placeholder: '(request on first run)' },
                        i18n: { es: { 'title': 'Token de la API', 'description': 'Token aprobado en VTube Studio (vacío en el primer uso para solicitarlo)', 'placeholder': '(se solicita al primer uso)' }, en: { 'title': 'API token', 'description': 'Token approved in VTube Studio (leave empty on first run to request one)', 'placeholder': '(request on first run)' } },
                    },
                },
            },
            instructions: 'To connect to VTube Studio:\n\n1. Open VTube Studio and enable "Start API" (port 8001 by default). No extra plugin is needed.\n2. On first use leave the token empty: VTube Studio will ask you to approve the "BunDeck" plugin; accept and the action will return the token.\n3. Save that token here or on each action. Each button parameters take priority over these values.\n4. Without VTube Studio running (or without approval) actions fail with a clear error and never hang the daemon.',
            actions: [
                {
                    id: 'status', name: 'Connection status',
                    description: 'Check the VTube Studio connection, approval and current model (widget source)',
                    i18n: { es: { name: 'Estado de conexión', description: 'Comprueba la conexión con VTube Studio, la aprobación y el modelo actual (fuente del widget)' }, en: { name: 'Connection status', description: 'Check the VTube Studio connection, approval and current model (widget source)' } },
                    icon: 'Activity',
                    dynamic: true,
                    surface: 'control',
                    component: 'status-cards',
                    pollMs: 10000,
                    timeoutMs: VTS_DEFAULT_TIMEOUT_MS,
                    variables: [
                        { name: 'vtuberConnected', type: 'bool', label: 'Connected', i18n: { es: { label: 'Conectado' }, en: { label: 'Connected' } } },
                        { name: 'vtuberModel', type: 'string', label: 'Current model', i18n: { es: { label: 'Modelo actual' }, en: { label: 'Current model' } } },
                    ],
                    states: [
                        { value: 'online', label: 'Connected', icon: 'Video', i18n: { es: { label: 'Conectado' }, en: { label: 'Connected' } } },
                        { value: 'offline', label: 'Not connected', icon: 'VideoOff', i18n: { es: { label: 'Sin conexión' }, en: { label: 'Not connected' } } },
                    ],
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'hotkey', name: 'Trigger hotkey',
                    description: 'Trigger a hotkey of the current model by name or ID',
                    i18n: { es: { name: 'Activar atajo', description: 'Activa un atajo del modelo actual por nombre o ID' }, en: { name: 'Trigger hotkey', description: 'Trigger a hotkey of the current model by name or ID' } },
                    icon: 'Zap',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            hotkey: {
                                type: 'string', title: 'Hotkey',
                                description: 'Hotkey name or ID (as shown in VTube Studio)',
                                ui: { component: 'input', type: 'text', placeholder: 'My Hotkey 1' },
                                i18n: { es: { 'title': 'Atajo', 'description': 'Nombre o ID del atajo (como aparece en VTube Studio)', 'placeholder': 'Mi atajo 1' }, en: { 'title': 'Hotkey', 'description': 'Hotkey name or ID (as shown in VTube Studio)', 'placeholder': 'My Hotkey 1' } },
                            },
                        },
                        required: ['hotkey'],
                    },
                },
                {
                    id: 'model', name: 'Switch model',
                    description: 'Load another VTube Studio model by name or ID',
                    i18n: { es: { name: 'Cambiar de modelo', description: 'Carga otro modelo de VTube Studio por nombre o ID' }, en: { name: 'Switch model', description: 'Load another VTube Studio model by name or ID' } },
                    icon: 'PersonStanding',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            model: {
                                type: 'string', title: 'Model',
                                description: 'Model name or ID (as listed in VTube Studio)',
                                ui: { component: 'input', type: 'text', placeholder: 'My Model' },
                                i18n: { es: { 'title': 'Modelo', 'description': 'Nombre o ID del modelo (como aparece en VTube Studio)', 'placeholder': 'Mi modelo' }, en: { 'title': 'Model', 'description': 'Model name or ID (as listed in VTube Studio)', 'placeholder': 'My Model' } },
                            },
                        },
                        required: ['model'],
                    },
                },
                {
                    id: 'expression', name: 'Set expression',
                    description: 'Activate, deactivate or toggle a model expression',
                    i18n: { es: { name: 'Cambiar expresión', description: 'Activa, desactiva o alterna una expresión del modelo' }, en: { name: 'Set expression', description: 'Activate, deactivate or toggle a model expression' } },
                    icon: 'Smile',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            expression: {
                                type: 'string', title: 'Expression',
                                description: 'Expression file or name (e.g. surprised.exp3.json)',
                                ui: { component: 'input', type: 'text', placeholder: 'surprised.exp3.json' },
                                i18n: { es: { 'title': 'Expresión', 'description': 'Archivo o nombre de la expresión (ej. surprised.exp3.json)', 'placeholder': 'surprised.exp3.json' }, en: { 'title': 'Expression', 'description': 'Expression file or name (e.g. surprised.exp3.json)', 'placeholder': 'surprised.exp3.json' } },
                            },
                            active: {
                                type: 'boolean', title: 'Active',
                                description: 'Desired state. Omit to toggle the current state.',
                                ui: { component: 'switch' },
                                i18n: { es: { 'title': 'Activa', 'description': 'Estado deseado. Omítelo para alternar el estado actual.' }, en: { 'title': 'Active', 'description': 'Desired state. Omit to toggle the current state.' } },
                            },
                        },
                        required: ['expression'],
                    },
                },
                {
                    id: 'item', name: 'Toggle scene item',
                    description: 'Show or hide a scene item by file name (omit visible to toggle)',
                    i18n: { es: { name: 'Alternar objeto', description: 'Muestra u oculta un objeto de la escena por nombre de archivo (omite visible para alternar)' }, en: { name: 'Toggle scene item', description: 'Show or hide a scene item by file name (omit visible to toggle)' } },
                    icon: 'Image',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            item: {
                                type: 'string', title: 'Item',
                                description: 'Item file name (as listed in VTube Studio)',
                                ui: { component: 'input', type: 'text', placeholder: 'my-item.png' },
                                i18n: { es: { 'title': 'Objeto', 'description': 'Nombre de archivo del objeto (como aparece en VTube Studio)', 'placeholder': 'mi-objeto.png' }, en: { 'title': 'Item', 'description': 'Item file name (as listed in VTube Studio)', 'placeholder': 'my-item.png' } },
                            },
                            visible: {
                                type: 'boolean', title: 'Visible',
                                description: 'Desired state. Omit to toggle (loads the item when missing).',
                                ui: { component: 'switch' },
                                i18n: { es: { 'title': 'Visible', 'description': 'Estado deseado. Omítelo para alternar (carga el objeto si falta).' }, en: { 'title': 'Visible', 'description': 'Desired state. Omit to toggle (loads the item when missing).' } },
                            },
                        },
                        required: ['item'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('status', this.executeStatus.bind(this))
        handlers.set('hotkey', this.executeHotkey.bind(this))
        handlers.set('model', this.executeModel.bind(this))
        handlers.set('expression', this.executeExpression.bind(this))
        handlers.set('item', this.executeItem.bind(this))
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

    private resolveConnection(params: any): VtuberConnection {
        const host = (typeof params?.host === 'string' && params.host.trim() ? params.host.trim() : null) ?? this.setting('host') ?? VTS_DEFAULT_HOST
        const rawPort = params?.port ?? (this.setting('port') ? Number(this.setting('port')) : undefined)
        const port = typeof rawPort === 'number' && Number.isFinite(rawPort) && rawPort > 0 ? Math.floor(rawPort) : VTS_DEFAULT_PORT
        const secure = params?.secure === true
        const token = (typeof params?.authToken === 'string' && params.authToken.trim() ? params.authToken.trim() : null)
            ?? this.setting('authToken') ?? null
        const rawTimeout = params?.timeoutMs
        const timeoutMs = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.min(Math.floor(rawTimeout), VTS_MAX_TIMEOUT_MS)
            : VTS_DEFAULT_TIMEOUT_MS
        return { host, port, secure, token, timeoutMs, url: vtuberUrl(host, port, secure) }
    }

    private async withSession(params: any, task: (send: VtuberSend, info: { token: string | null }) => Promise<any>): Promise<any> {
        const conn = this.resolveConnection(params)
        const WS = getWebSocketImpl()
        let ws: any
        try {
            ws = new WS(conn.url)
        } catch (error) {
            throw new Error(`VTube Studio is not connected at ${conn.url}: ${messageOf(error)}. Start VTube Studio and enable "Start API".`)
        }
        try {
            await waitForOpen(ws, conn.url, conn.timeoutMs)
            const send: VtuberSend = async (messageType, data = {}) => {
                const req = buildVtuberRequest(messageType, data)
                const pending = waitForResponse(ws, req.requestID, conn.timeoutMs)
                ws.send(JSON.stringify(req))
                return pending
            }
            const state = await send('APIStateRequest').catch((error: unknown) => {
                throw new Error(`VTube Studio did not answer at ${conn.url}: ${messageOf(error)}`)
            })
            let token = conn.token
            const authenticated = state?.currentSessionAuthenticated === true
            if (!authenticated) {
                if (token) {
                    const auth = await send('AuthenticationRequest', {
                        pluginName: VTS_PLUGIN_NAME, pluginDeveloper: VTS_PLUGIN_DEVELOPER, authenticationToken: token,
                    }).catch((error: unknown) => {
                        throw new Error(`VTube Studio rejected the API token: ${messageOf(error)}. Request a new token (leave the token empty once) and approve "BunDeck" in VTube Studio.`)
                    })
                    if (auth?.authenticated !== true) {
                        throw new Error('VTube Studio rejected the API token. Request a new token (leave the token empty once) and approve "BunDeck" in VTube Studio.')
                    }
                } else {
                    const issued = await send('AuthenticationTokenRequest', {
                        pluginName: VTS_PLUGIN_NAME, pluginDeveloper: VTS_PLUGIN_DEVELOPER,
                    }).catch((error: unknown) => {
                        throw new Error(`VTube Studio did not issue an API token: ${messageOf(error)}. Approve the "BunDeck" plugin request inside VTube Studio and retry.`)
                    })
                    const fresh = typeof issued?.authenticationToken === 'string' ? issued.authenticationToken : null
                    if (!fresh) {
                        throw new Error('VTube Studio did not issue an API token. Approve the "BunDeck" plugin request inside VTube Studio and retry.')
                    }
                    return {
                        action: 'auth-token', authenticated: false, token: fresh,
                        note: 'Approve "BunDeck" in VTube Studio, then save this token in the plugin settings (or the authToken parameter) and run the action again.',
                    }
                }
            }
            return await task(send, { token })
        } finally {
            try { ws.close() } catch { /* ignore */ }
        }
    }

    private async executeStatus(params: any, _context: any): Promise<any> {
        const result = await this.withSession(params, async (send) => {
            const model = await send('CurrentModelRequest').catch(() => null)
            const modelName = typeof model?.modelName === 'string' ? model.modelName : null
            const modelId = typeof model?.modelID === 'string' ? model.modelID : null
            return { modelName, modelId }
        })
        if (result?.action === 'auth-token') {
            return { ...result, state: 'offline', connected: false, needsApproval: true }
        }
        this.context.log('info', `VTube Studio: connected (model ${result.modelName ?? '?'})`)
        return {
            action: 'status', connected: true, authenticated: true,
            model: result.modelName, modelId: result.modelId,
            state: 'online', url: this.resolveConnection(params).url,
        }
    }

    private findByNameOrId<T>(list: T[], value: string, nameOf: (item: T) => string | null, idOf: (item: T) => string | null): T | null {
        const want = value.trim().toLowerCase()
        for (const item of list) {
            if (idOf(item) !== null && idOf(item)!.trim() === value.trim()) return item
        }
        for (const item of list) {
            const name = nameOf(item)
            if (name !== null && name.trim().toLowerCase() === want) return item
        }
        return null
    }

    private async executeHotkey(params: any, _context: any): Promise<any> {
        const hotkey = typeof params?.hotkey === 'string' ? params.hotkey.trim() : ''
        if (!hotkey) throw new Error('The "hotkey" action needs the "hotkey" parameter (hotkey name or ID).')
        const result = await this.withSession(params, async (send) => {
            const list = await send('HotkeysInCurrentModelRequest')
            const items = Array.isArray(list?.availableHotkeys) ? list.availableHotkeys : []
            const match = this.findByNameOrId(items, hotkey, (h) => h?.name ?? null, (h) => h?.hotkeyID ?? null)
            if (!match) {
                const names = items.map((h: any) => h?.name).filter((n: any) => typeof n === 'string').slice(0, 10)
                throw new Error(`Hotkey "${hotkey}" was not found in the current model.${names.length ? ` Available: ${names.join(', ')}.` : ''}`)
            }
            await send('HotkeyTriggerRequest', { hotkeyID: match.hotkeyID })
            return { hotkeyID: match.hotkeyID, hotkeyName: match.name ?? hotkey }
        })
        if (result?.action === 'auth-token') return { ...result, triggered: false }
        this.context.log('info', `VTube Studio: hotkey "${result.hotkeyName}" triggered`)
        return { action: 'hotkey', triggered: true, ...result }
    }

    private async executeModel(params: any, _context: any): Promise<any> {
        const model = typeof params?.model === 'string' ? params.model.trim() : ''
        if (!model) throw new Error('The "model" action needs the "model" parameter (model name or ID).')
        const result = await this.withSession(params, async (send) => {
            const list = await send('AvailableModelsRequest')
            const items = Array.isArray(list?.availableModels) ? list.availableModels : []
            const match = this.findByNameOrId(items, model, (m) => m?.modelName ?? null, (m) => m?.modelID ?? null)
            const modelID = match?.modelID ?? (items.length === 0 ? model : null)
            if (!modelID) {
                const names = items.map((m: any) => m?.modelName).filter((n: any) => typeof n === 'string').slice(0, 10)
                throw new Error(`Model "${model}" was not found.${names.length ? ` Available: ${names.join(', ')}.` : ''}`)
            }
            await send('ModelLoadRequest', { modelID })
            return { modelID, modelName: match?.modelName ?? model }
        })
        if (result?.action === 'auth-token') return { ...result, loaded: false }
        this.context.log('info', `VTube Studio: model "${result.modelName}" loaded`)
        return { action: 'model', loaded: true, ...result }
    }

    private async executeExpression(params: any, _context: any): Promise<any> {
        const expression = typeof params?.expression === 'string' ? params.expression.trim() : ''
        if (!expression) throw new Error('The "expression" action needs the "expression" parameter (expression file or name).')
        const want = normalizeTriState(params?.active, 'active')
        const result = await this.withSession(params, async (send) => {
            let active = want
            if (active === undefined) {
                const current = await send('ExpressionStateRequest', { details: false, expressionFile: expression }).catch(() => null)
                active = current?.active === true ? false : true
            }
            await send('ExpressionActivationRequest', { expressionFile: expression, active })
            return { expressionFile: expression, active }
        })
        if (result?.action === 'auth-token') return { ...result, applied: false }
        this.context.log('info', `VTube Studio: expression "${expression}" active=${result.active}`)
        return { action: 'expression', applied: true, expression, ...result }
    }

    private async executeItem(params: any, _context: any): Promise<any> {
        const item = typeof params?.item === 'string' ? params.item.trim() : ''
        if (!item) throw new Error('The "item" action needs the "item" parameter (item file name).')
        const want = normalizeTriState(params?.visible, 'visible')
        const result = await this.withSession(params, async (send) => {
            const list = await send('ItemListRequest', { includeAvailableSpots: false, includeItemFilesInFolders: false, includeUnclearableItems: false }).catch(() => null)
            const instances = Array.isArray(list?.sceneItemInstances) ? list.sceneItemInstances : []
            const loaded = instances.find((i: any) => typeof i?.fileName === 'string' && i.fileName.trim().toLowerCase() === item.toLowerCase()) ?? null
            const visible = want ?? (loaded ? false : true)
            if (visible) {
                const res = await send('ItemLoadRequest', { fileName: item })
                return { item, visible: true, instanceID: res?.instanceID ?? loaded?.itemInstanceID ?? null }
            }
            const target = loaded?.itemInstanceID ?? null
            if (!target) {
                throw new Error(`Item "${item}" is not loaded in the scene, so there is nothing to hide. Load it first (omit "visible" to load it).`)
            }
            await send('ItemUnloadRequest', { itemInstanceID: target, unloadAllInScene: false })
            return { item, visible: false, instanceID: target }
        })
        if (result?.action === 'auth-token') return { ...result, applied: false }
        this.context.log('info', `VTube Studio: item "${item}" visible=${result.visible}`)
        return { action: 'item', applied: true, ...result }
    }

    public dispose(): void {
        // No persistent state.
    }
}
