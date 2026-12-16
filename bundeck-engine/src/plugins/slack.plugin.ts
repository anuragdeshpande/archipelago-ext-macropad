/**
 * Native Slack Plugin
 * Abrir canales/DMs, contar no leídos y enviar mensajes vía Slack Web API.
 * El token es opcional por acción: si falta se usa el de los ajustes del plugin.
 */

import { openUrl } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const SLACK_API = 'https://slack.com/api'
const REQUEST_TIMEOUT_MS = 15000

async function slackFetch(token: string, method: string, params: Record<string, string> = {}, body?: any): Promise<any> {
    const qs = new URLSearchParams(params).toString()
    const url = `${SLACK_API}/${method}${qs ? `?${qs}` : ''}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
        const res = await fetch(url, {
            method: body !== undefined ? 'POST' : 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json; charset=utf-8',
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller.signal,
        })
        const data = await res.json().catch(() => null) as any
        if (!res.ok) throw new Error(`Slack devolvió HTTP ${res.status}: ${res.statusText || method}`)
        if (!data?.ok) {
            const err = data?.error ?? 'error desconocido'
            if (err === 'invalid_auth' || err === 'not_authed') {
                throw new Error('Token de Slack no válido: revísalo en los ajustes del plugin (⋯). Necesita scopes channels:read, im:read, mpim:read, chat:write.')
            }
            throw new Error(`Slack rechazó la petición (${method}): ${humanSlackError(err)}`)
        }
        return data
    } catch (error: any) {
        if (error?.name === 'AbortError') throw new Error(`Slack tardó demasiado (timeout de 15s) en ${method}.`)
        throw error
    } finally {
        clearTimeout(timer)
    }
}

function humanSlackError(code: string): string {
    const map: Record<string, string> = {
        channel_not_found: 'canal no encontrado (usa el ID del canal, ej. C012345, no el nombre con #)',
        user_not_found: 'usuario no encontrado (usa el ID de usuario, ej. U012345)',
        not_in_channel: 'el bot no está en el canal: invítalo primero con /invite',
        missing_scope: 'al token le faltan scopes (channels:read, im:read, mpim:read, chat:write)',
        ratelimited: 'límite de Slack alcanzado: reintenta en unos segundos',
        invalid_channel: 'canal no válido',
        no_text: 'falta el texto del mensaje',
    }
    return map[code] ?? code
}

export class SlackPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Punto de inyección para tests (apertura real de URL). */
    protected async open(target: string): Promise<void> {
        return openUrl(target)
    }

    public getManifest() {
        return {
            id: 'slack',
            name: 'Slack',
            version: '1.0.4',
            description: 'Abre canales y DMs, cuenta no leídos y envía mensajes',
            i18n: { es: { name: 'Slack', description: 'Abre canales y DMs, cuenta no leídos y envía mensajes', instructions: 'Para conectar con Slack:\n\n1. Crea una app en https://api.slack.com/apps con scopes channels:read, im:read, mpim:read, chat:write e instálala en tu workspace.\n2. Pega el Bot Token (xoxb-…) en los ajustes del plugin (menú ⋯).\n3. Invita al bot a los canales con /invite.\nLos IDs de canal/usuario se ven en Slack (clic derecho → Ver detalles). "Abrir canal/DM" funciona sin token (abre el navegador).' }, en: { name: 'Slack', description: 'Open channels and DMs, count unread and send messages', instructions: 'To connect to Slack:\n\n1. Create an app at https://api.slack.com/apps with channels:read, im:read, mpim:read, chat:write scopes and install it in your workspace.\n2. Paste the Bot Token (xoxb-…) in the plugin settings (⋯ menu).\n3. Invite the bot to channels with /invite.\nChannel/user IDs are visible in Slack (right click → View details). "Open channel/DM" works without a token (opens the browser).' } },
            author: 'BunDeck',
            permissions: ['http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    token: {
                        type: 'string',
                        title: 'Token OAuth',
                        description: 'Token de bot (xoxb-…) con scopes channels:read, im:read, mpim:read, chat:write. Los parámetros de cada acción tienen prioridad.',
                        ui: { component: 'input', type: 'password', placeholder: 'xoxb-…' }
                    ,
                        i18n: { es: { 'title': 'Token OAuth', 'description': 'Token de bot (xoxb-…) con scopes channels:read, im:read, mpim:read, chat:write. Los parámetros de cada acción tienen prioridad.', 'placeholder': 'xoxb-…' }, en: { 'title': 'OAuth token', 'description': 'Bot token (xoxb-…) with channels:read, im:read, mpim:read, chat:write scopes. Each action parameters take priority.', 'placeholder': 'xoxb-…' } },},
                    defaultChannel: {
                        type: 'string',
                        title: 'Canal por defecto',
                        description: 'ID del canal usado si la acción no indica uno (ej. C012345)',
                        ui: { component: 'input', type: 'text', placeholder: 'C012345' }
                    ,
                        i18n: { es: { 'title': 'Canal por defecto', 'description': 'ID del canal usado si la acción no indica uno (ej. C012345)', 'placeholder': 'C012345' }, en: { 'title': 'Default channel', 'description': 'Channel ID used when the action gives none (e.g. C012345)', 'placeholder': 'C012345' } },}
                }
            },
            instructions:
                'Para conectar con Slack:\n\n' +
                '1. Crea una app en https://api.slack.com/apps con scopes channels:read, im:read, mpim:read, chat:write e instálala en tu workspace.\n' +
                '2. Pega el Bot Token (xoxb-…) en los ajustes del plugin (menú ⋯).\n' +
                '3. Invita al bot a los canales con /invite.\n' +
                'Los IDs de canal/usuario se ven en Slack (clic derecho → Ver detalles). "Abrir canal/DM" funciona sin token (abre el navegador).',
            actions: [
                {
                    id: 'open-channel',
                    name: 'Abrir canal',
                    description: 'Abre un canal de Slack en el navegador/app (sin token)',
                    i18n: { es: { name: 'Abrir canal', description: 'Abre un canal de Slack en el navegador/app (sin token)' }, en: { name: 'Open channel', description: 'Open a Slack channel in the browser/app (no token needed)' } },
                    icon: 'Hash',
                    surface: 'control',
                    component: 'status-cards',
                    schema: {
                        type: 'object',
                        properties: {
                            channel: {
                                type: 'string',
                                title: 'Canal',
                                description: 'ID del canal (ej. C012345). Con el nombre no siempre redirige: mejor usa el ID.',
                                ui: { component: 'input', type: 'text', placeholder: 'C012345' }
                            ,
                                i18n: { es: { 'title': 'Canal', 'description': 'ID del canal (ej. C012345). Con el nombre no siempre redirige: mejor usa el ID.', 'placeholder': 'C012345' }, en: { 'title': 'Channel', 'description': 'Channel ID (e.g. C012345). Names do not always redirect: better use the ID.', 'placeholder': 'C012345' } },},
                            carouselMs: {
                                type: 'number', title: 'Rotación (ms)',
                                description: 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)',
                                minimum: 0, default: 4000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'Carousel rotation period in ms on small keys (0 = disabled; empty = 4000)', 'placeholder': '4000' } },}
                        },
                        required: ['channel']
                    }
                },
                {
                    id: 'open-dm',
                    name: 'Abrir DM',
                    description: 'Abre un mensaje directo con un usuario (sin token)',
                    i18n: { es: { name: 'Abrir DM', description: 'Abre un mensaje directo con un usuario (sin token)' }, en: { name: 'Open DM', description: 'Open a direct message with a user (no token needed)' } },
                    icon: 'User',
                    schema: {
                        type: 'object',
                        properties: {
                            user: {
                                type: 'string',
                                title: 'Usuario',
                                description: 'ID del usuario (ej. U012345)',
                                ui: { component: 'input', type: 'text', placeholder: 'U012345' }
                            ,
                                i18n: { es: { 'title': 'Usuario', 'description': 'ID del usuario (ej. U012345)', 'placeholder': 'U012345' }, en: { 'title': 'User', 'description': 'User ID (e.g. U012345)', 'placeholder': 'U012345' } },}
                        },
                        required: ['user']
                    }
                },
                {
                    id: 'unread-count',
                    name: 'Contar no leídos',
                    description: 'Suma los mensajes no leídos de canales y DMs (requiere token)',
                    i18n: { es: { name: 'Contar no leídos', description: 'Suma los mensajes no leídos de canales y DMs (requiere token)' }, en: { name: 'Count unread', description: 'Add up unread messages across channels and DMs (token required)' } },
                    icon: 'Bell',
                    surface: 'control',
                    component: 'status-cards',
                    schema: {
                        type: 'object',
                        properties: {
                            token: {
                                type: 'string',
                                title: 'Token OAuth',
                                description: 'Si se omite se usa el de los ajustes del plugin',
                                ui: { component: 'input', type: 'password', placeholder: '(usa el de ajustes)' }
                            ,
                                i18n: { es: { 'title': 'Token OAuth', 'description': 'Si se omite se usa el de los ajustes del plugin', 'placeholder': '(usa el de ajustes)' }, en: { 'title': 'OAuth token', 'description': 'If omitted the plugin settings one is used', 'placeholder': '(uses the settings one)' } },},
                            carouselMs: {
                                type: 'number', title: 'Rotación (ms)',
                                description: 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)',
                                minimum: 0, default: 4000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'Carousel rotation period in ms on small keys (0 = disabled; empty = 4000)', 'placeholder': '4000' } },}
                        }
                    }
                },
                {
                    id: 'send-message',
                    name: 'Enviar mensaje',
                    description: 'Publica un mensaje en un canal (requiere token)',
                    i18n: { es: { name: 'Enviar mensaje', description: 'Publica un mensaje en un canal (requiere token)' }, en: { name: 'Send message', description: 'Post a message to a channel (token required)' } },
                    icon: 'Send',
                    schema: {
                        type: 'object',
                        properties: {
                            channel: {
                                type: 'string',
                                title: 'Canal',
                                description: 'ID del canal (o el de por defecto en ajustes)',
                                ui: { component: 'input', type: 'text', placeholder: 'C012345' }
                            ,
                                i18n: { es: { 'title': 'Canal', 'description': 'ID del canal (o el de por defecto en ajustes)', 'placeholder': 'C012345' }, en: { 'title': 'Channel', 'description': 'Channel ID (or the settings default)', 'placeholder': 'C012345' } },},
                            token: {
                                type: 'string',
                                title: 'Token OAuth',
                                description: 'Si se omite se usa el de los ajustes del plugin',
                                ui: { component: 'input', type: 'password', placeholder: '(usa el de ajustes)' }
                            ,
                                i18n: { es: { 'title': 'Token OAuth', 'description': 'Si se omite se usa el de los ajustes del plugin', 'placeholder': '(usa el de ajustes)' }, en: { 'title': 'OAuth token', 'description': 'If omitted the plugin settings one is used', 'placeholder': '(uses the settings one)' } },},
                            text: {
                                type: 'string',
                                title: 'Texto',
                                description: 'Texto del mensaje (admite formato mrkdwn)',
                                ui: { component: 'textarea', placeholder: 'Hola desde BunDeck :wave:' }
                            ,
                                i18n: { es: { 'title': 'Texto', 'description': 'Texto del mensaje (admite formato mrkdwn)', 'placeholder': 'Hola desde BunDeck :wave:' }, en: { 'title': 'Text', 'description': 'Message text (supports mrkdwn format)', 'placeholder': 'Hello from BunDeck :wave:' } },}
                        },
                        required: ['text']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('open-channel', this.executeOpenChannel.bind(this))
        handlers.set('open-dm', this.executeOpenDm.bind(this))
        handlers.set('unread-count', this.executeUnreadCount.bind(this))
        handlers.set('send-message', this.executeSendMessage.bind(this))
        return handlers
    }

    private requireToken(params: any): string {
        const fromParams = params?.token
        if (typeof fromParams === 'string' && fromParams.trim().length > 0) return fromParams.trim()
        try {
            const saved = this.context.getSetting?.('token')
            if (typeof saved === 'string' && saved.trim().length > 0) return saved.trim()
        } catch { /* cae al error */ }
        throw new Error('Falta el token de Slack: ponlo en los ajustes del plugin (⋯) o en el parámetro "token".')
    }

    private requireChannel(params: any): string {
        const fromParams = params?.channel
        if (typeof fromParams === 'string' && fromParams.trim().length > 0) return fromParams.trim()
        try {
            const saved = this.context.getSetting?.('defaultChannel')
            if (typeof saved === 'string' && saved.trim().length > 0) return saved.trim()
        } catch { /* cae al error */ }
        throw new Error('Indica el "channel" (ID del canal, ej. C012345) o configura un canal por defecto en ajustes.')
    }

    private async executeOpenChannel(params: any, _context: any): Promise<any> {
        const channel = this.requireChannel(params)
        const url = `https://slack.com/app_redirect?channel=${encodeURIComponent(channel)}`
        this.context.log('info', `Slack: abriendo canal ${channel}`)
        await this.open(url)
        return { channel, url, opened: true }
    }

    private async executeOpenDm(params: any, _context: any): Promise<any> {
        const { user } = params ?? {}
        if (typeof user !== 'string' || user.trim().length === 0) {
            throw new Error('Indica el "user" (ID del usuario, ej. U012345).')
        }
        const url = `https://slack.com/app_redirect?user=${encodeURIComponent(user.trim())}`
        this.context.log('info', `Slack: abriendo DM con ${user}`)
        await this.open(url)
        return { user: user.trim(), url, opened: true }
    }

    private async executeUnreadCount(params: any, _context: any): Promise<any> {
        const token = this.requireToken(params)
        this.context.log('info', 'Slack: contando no leídos')
        const list = await slackFetch(token, 'conversations.list', {
            exclude_archived: 'true',
            types: 'public_channel,private_channel,im,mpim',
            limit: '200',
        })
        const channels = (list.channels ?? []) as Array<{ id: string; name?: string; is_im?: boolean }>
        const infos = await Promise.all(channels.map(async (c) => {
            try {
                const info = await slackFetch(token, 'conversations.info', { channel: c.id })
                const unread = Number(info.channel?.unread_count_display ?? info.channel?.unread_count ?? 0)
                return { id: c.id, name: info.channel?.name ?? c.name ?? c.id, unread: Number.isFinite(unread) ? unread : 0 }
            } catch {
                return { id: c.id, name: c.name ?? c.id, unread: 0 }
            }
        }))
        const withUnread = infos.filter(i => i.unread > 0).sort((a, b) => b.unread - a.unread)
        const total = withUnread.reduce((n, i) => n + i.unread, 0)
        this.context.log('info', `Slack: ${total} no leídos en ${withUnread.length} conversaciones`)
        return { total, conversations: withUnread.slice(0, 20), checked: channels.length }
    }

    private async executeSendMessage(params: any, _context: any): Promise<any> {
        const token = this.requireToken(params)
        const channel = this.requireChannel(params)
        const { text } = params ?? {}
        if (typeof text !== 'string' || text.trim().length === 0) {
            throw new Error('Indica el "text" del mensaje (no puede estar vacío).')
        }
        this.context.log('info', `Slack: enviando mensaje a ${channel}`)
        const data = await slackFetch(token, 'chat.postMessage', {}, { channel, text: text.trim() })
        return { channel, ts: data.ts ?? null, sent: true }
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
