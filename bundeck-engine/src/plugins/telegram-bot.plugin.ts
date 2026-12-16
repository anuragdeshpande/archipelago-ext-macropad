/**
 * Native Telegram Bot Plugin
 * Send messages (with optional photo or document) through the Telegram
 * Bot API. Free and token-based: no special hardware needed.
 *
 * Create the bot with @BotFather (https://t.me/BotFather) to get the
 * bot token, then start a chat with the bot (or add it to a group) and
 * resolve the chat id with @userinfobot (https://t.me/userinfobot) or
 * with GET https://api.telegram.org/bot<token>/getUpdates.
 *
 * The token is never written to logs or error messages.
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

const TELEGRAM_API_BASE = 'https://api.telegram.org'
const REQUEST_TIMEOUT_MS = 15000
const TEXT_LIMIT = 4096
const CAPTION_LIMIT = 1024

export const TELEGRAM_PARSE_MODES = ['HTML', 'MarkdownV2'] as const

/** Telegram send* method chosen from the optional attachments. Pure. */
export function telegramMethodFor(params: { photo?: unknown; document?: unknown }): 'sendPhoto' | 'sendDocument' | 'sendMessage' {
    const hasPhoto = typeof params?.photo === 'string' && params.photo.trim().length > 0
    const hasDocument = typeof params?.document === 'string' && params.document.trim().length > 0
    if (hasPhoto && hasDocument) {
        throw new Error('Use either "photo" or "document", not both in the same action.')
    }
    if (hasPhoto) return 'sendPhoto'
    if (hasDocument) return 'sendDocument'
    return 'sendMessage'
}

/** Validate the parse mode (empty = plain text). Pure. */
export function normalizeTelegramParseMode(parseMode: unknown): string | undefined {
    if (parseMode === undefined || parseMode === null || parseMode === '') return undefined
    const mode = String(parseMode).trim()
    if (!(TELEGRAM_PARSE_MODES as readonly string[]).includes(mode)) {
        throw new Error(`Invalid parse mode "${parseMode}": use "HTML" or "MarkdownV2" (or leave empty for plain text).`)
    }
    return mode
}

/**
 * Build the Telegram Bot API payload for a send action.
 * `photo`/`document` accept a public URL or a file_id; captions share
 * the `text` parameter. Pure (throws on missing/invalid fields).
 */
export function buildTelegramPayload(params: any): { method: string; body: Record<string, unknown> } {
    const text = typeof params?.text === 'string' ? params.text.trim() : ''
    if (!text) {
        throw new Error('The "send-message" action requires the "text" parameter (message or caption).')
    }
    const method = telegramMethodFor(params ?? {})
    const parseMode = normalizeTelegramParseMode(params?.parseMode)
    if (method === 'sendMessage') {
        if (text.length > TEXT_LIMIT) {
            throw new Error(`Message text is too long (${text.length} chars, max ${TEXT_LIMIT}).`)
        }
        const body: Record<string, unknown> = { text }
        if (parseMode) body.parse_mode = parseMode
        return { method, body }
    }
    if (text.length > CAPTION_LIMIT) {
        throw new Error(`Caption is too long (${text.length} chars, max ${CAPTION_LIMIT}).`)
    }
    const attachment = (method === 'sendPhoto' ? params.photo : params.document) as string
    const key = method === 'sendPhoto' ? 'photo' : 'document'
    const body: Record<string, unknown> = { [key]: attachment.trim() }
    if (text) body.caption = text
    if (parseMode) body.parse_mode = parseMode
    return { method, body }
}

/** Friendly error for a Telegram API failure (never includes the token). Pure. */
export function telegramErrorMessage(status: number, payload: any, method: string): string {
    const description = typeof payload?.description === 'string' ? payload.description : ''
    if (status === 401) {
        return 'Telegram rejected the bot token (HTTP 401): it is invalid or revoked. Create a new one with @BotFather and paste it in the plugin settings.'
    }
    if (status === 400 && /chat not found/i.test(description)) {
        return 'Telegram could not find the chat: check the "chatId" (with @userinfobot) and make sure the user started the bot with /start (or the bot is a member of the group).'
    }
    if (status === 403 && /bot was blocked/i.test(description)) {
        return 'The bot was blocked by the user: unblock it and press /start, then retry.'
    }
    if (status === 400 && /message text is empty/i.test(description)) {
        return 'Telegram refused an empty message: fill in the "text" parameter.'
    }
    const detail = description ? `: ${description.slice(0, 200)}` : ''
    return `Telegram returned an error in "${method}" (HTTP ${status})${detail}.`
}

export class TelegramBotPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'telegram-bot',
            name: 'Telegram Bot',
            version: '1.0.0',
            description: 'Send messages, photos and documents through a Telegram bot',
            i18n: {
                es: {
                    name: 'Bot de Telegram',
                    description: 'Envía mensajes, fotos y documentos con un bot de Telegram',
                    instructions: 'Para enviar con Telegram:\n\n1. Habla con @BotFather (https://t.me/BotFather), crea un bot con /newbot y copia el token.\n2. Inicia un chat con tu bot (o añádelo a un grupo) y averigua el chat id con @userinfobot o con GET https://api.telegram.org/bot<token>/getUpdates.\n3. Guarda el token y el chat id en los ajustes o en cada acción.\n\nEl token nunca se escribe en los registros. "photo"/"document" aceptan una URL pública o un file_id de Telegram.',
                },
                en: {
                    name: 'Telegram Bot',
                    description: 'Send messages, photos and documents through a Telegram bot',
                    instructions: 'To send with Telegram:\n\n1. Talk to @BotFather (https://t.me/BotFather), create a bot with /newbot and copy the token.\n2. Start a chat with your bot (or add it to a group) and find the chat id with @userinfobot or with GET https://api.telegram.org/bot<token>/getUpdates.\n3. Save the token and chat id in the settings or on each action.\n\nThe token is never written to the logs. "photo"/"document" accept a public URL or a Telegram file_id.',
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
                    botToken: {
                        type: 'string',
                        title: 'Bot token',
                        description: 'Token from @BotFather. Action parameters take priority over these values. Never shown in logs.',
                        secret: true,
                        ui: { component: 'input', type: 'password', placeholder: 'Paste the token from @BotFather' },
                        i18n: { es: { 'title': 'Token del bot', 'description': 'Token de @BotFather. Los parámetros de cada acción tienen prioridad sobre estos valores. Nunca aparece en los registros.', 'placeholder': 'Pega el token de @BotFather' }, en: { 'title': 'Bot token', 'description': 'Token from @BotFather. Action parameters take priority over these values. Never shown in logs.', 'placeholder': 'Paste the token from @BotFather' } },
                    },
                    defaultChatId: {
                        type: 'string',
                        title: 'Default chat id',
                        description: 'Chat used when the action does not set one',
                        ui: { component: 'input', type: 'text', placeholder: '123456789' },
                        i18n: { es: { 'title': 'Chat por defecto', 'description': 'Chat usado cuando la acción no indica uno', 'placeholder': '123456789' }, en: { 'title': 'Default chat id', 'description': 'Chat used when the action does not set one', 'placeholder': '123456789' } },
                    },
                },
            },
            instructions: 'To send with Telegram:\n\n1. Talk to @BotFather (https://t.me/BotFather), create a bot with /newbot and copy the token.\n2. Start a chat with your bot (or add it to a group) and find the chat id with @userinfobot or with GET https://api.telegram.org/bot<token>/getUpdates.\n3. Save the token and chat id in the settings or on each action.\n\nThe token is never written to the logs. "photo"/"document" accept a public URL or a Telegram file_id.',
            actions: [
                {
                    id: 'send-message',
                    name: 'Send message',
                    description: 'Send a message, photo or document to a chat',
                    i18n: { es: { name: 'Enviar mensaje', description: 'Envía un mensaje, foto o documento a un chat' }, en: { name: 'Send message', description: 'Send a message, photo or document to a chat' } },
                    icon: 'Send',
                    schema: {
                        type: 'object',
                        properties: {
                            botToken: {
                                type: 'string',
                                title: 'Bot token',
                                description: 'When omitted the plugin settings token is used',
                                secret: true,
                                ui: { component: 'input', type: 'password', placeholder: '(uses the settings one)' },
                                i18n: { es: { 'title': 'Token del bot', 'description': 'Si se omite se usa el de los ajustes del plugin', 'placeholder': '(usa el de ajustes)' }, en: { 'title': 'Bot token', 'description': 'When omitted the plugin settings token is used', 'placeholder': '(uses the settings one)' } },
                            },
                            chatId: {
                                type: 'string',
                                title: 'Chat id',
                                description: 'Target chat (or the settings default)',
                                ui: { component: 'input', type: 'text', placeholder: '123456789' },
                                i18n: { es: { 'title': 'ID de chat', 'description': 'Chat de destino (o el de por defecto en ajustes)', 'placeholder': '123456789' }, en: { 'title': 'Chat id', 'description': 'Target chat (or the settings default)', 'placeholder': '123456789' } },
                            },
                            text: {
                                type: 'string',
                                title: 'Text',
                                description: 'Message text, or caption when sending photo/document',
                                ui: { component: 'textarea', placeholder: 'Hello from BunDeck' },
                                i18n: { es: { 'title': 'Texto', 'description': 'Texto del mensaje, o pie cuando se envía foto/documento', 'placeholder': 'Hola desde BunDeck' }, en: { 'title': 'Text', 'description': 'Message text, or caption when sending photo/document', 'placeholder': 'Hello from BunDeck' } },
                            },
                            parseMode: {
                                type: 'string',
                                title: 'Format',
                                description: 'Text formatting (empty = plain text)',
                                ui: { component: 'input', type: 'text', placeholder: 'HTML' },
                                i18n: { es: { 'title': 'Formato', 'description': 'Formato del texto (vacío = texto plano)', 'placeholder': 'HTML' }, en: { 'title': 'Format', 'description': 'Text formatting (empty = plain text)', 'placeholder': 'HTML' } },
                            },
                            photo: {
                                type: 'string',
                                title: 'Photo',
                                description: 'Optional public URL or file_id (sends the text as caption)',
                                ui: { component: 'input', type: 'text', placeholder: '(none)' },
                                i18n: { es: { 'title': 'Foto', 'description': 'URL pública o file_id opcional (el texto va como pie)', 'placeholder': '(ninguna)' }, en: { 'title': 'Photo', 'description': 'Optional public URL or file_id (sends the text as caption)', 'placeholder': '(none)' } },
                            },
                            document: {
                                type: 'string',
                                title: 'Document',
                                description: 'Optional public URL or file_id (sends the text as caption)',
                                ui: { component: 'input', type: 'text', placeholder: '(none)' },
                                i18n: { es: { 'title': 'Documento', 'description': 'URL pública o file_id opcional (el texto va como pie)', 'placeholder': '(ninguno)' }, en: { 'title': 'Document', 'description': 'Optional public URL or file_id (sends the text as caption)', 'placeholder': '(none)' } },
                            },
                        },
                        required: ['text'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('send-message', this.executeSendMessage.bind(this))
        return handlers
    }

    private setting(key: string): string | null {
        try {
            const v = this.context.getSetting?.(key)
            return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
        } catch {
            return null
        }
    }

    private token(params: any): string {
        const v = (typeof params?.botToken === 'string' && params.botToken.trim() ? params.botToken.trim() : null) ?? this.setting('botToken')
        if (!v) throw new Error('Missing bot token: paste it in the plugin settings (⋯) or in the "botToken" parameter. Create one with @BotFather (/newbot).')
        return v
    }

    private chatId(params: any): string {
        const v = (typeof params?.chatId === 'string' && String(params.chatId).trim() ? String(params.chatId).trim() : null) ?? this.setting('defaultChatId')
        if (!v) throw new Error('Set the "chatId" (or a default chat in the settings): find it with @userinfobot or with getUpdates.')
        return v
    }

    private async executeSendMessage(params: any, _context: any): Promise<any> {
        const token = this.token(params)
        const chatId = this.chatId(params)
        const { method, body } = buildTelegramPayload(params)
        // The token travels only inside the request URL: logs and errors
        // below reference the method and chat only.
        this.context.log('info', `Telegram: sending via ${method} to chat ${chatId}`)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
        let res: Response
        try {
            res = await fetch(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, ...body }),
                signal: controller.signal,
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error('Telegram took too long to respond (15s timeout).')
            throw error
        } finally {
            clearTimeout(timer)
        }
        const payload: any = await res.json().catch(() => null)
        if (!res.ok || payload?.ok !== true) {
            throw new Error(telegramErrorMessage(res.status, payload, method))
        }
        const messageId = payload?.result?.message_id ?? null
        this.context.log('info', `Telegram: ${method} delivered to chat ${chatId}`, { messageId })
        return { action: 'send-message', method, chatId, messageId, sent: true }
    }

    public dispose(): void {
        // No persistent state.
    }
}
