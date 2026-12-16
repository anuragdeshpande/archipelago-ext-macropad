/**
 * Native Streaming Extra Plugin
 * Beyond Twitch/YouTube: Kick channel status (public API, no auth),
 * Streamlabs alert triggers and TikTok LIVE quick-open.
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { openUrl } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const REQUEST_TIMEOUT_MS = 15000
const KICK_API_DEFAULT = 'https://kick.com'
const STREAMLABS_API_BASE = 'https://streamlabs.com/api/v1.0'

export const STREAMLABS_ALERT_TYPES = ['donation', 'follow', 'subscription', 'host', 'raid', 'bits'] as const

/** https://www.tiktok.com/@user/live — validates the username. Pure. */
export function tiktokLiveUrl(username: unknown): string {
    const clean = String(username ?? '').trim().replace(/^@/, '')
    if (!/^[A-Za-z0-9._]{2,24}$/.test(clean)) {
        throw new Error(`Usuario de TikTok no válido: "${username}". Usa tu @ sin espacios (ej. "bundeck").`)
    }
    return `https://www.tiktok.com/@${clean}/live`
}

/** Normalize a Kick /api/v2/channels response. Pure (null-safe). */
export function parseKickChannel(json: any): { live: boolean; viewers: number; title: string | null; category: string | null } {
    const live = json?.livestream?.is_live === true
    return {
        live,
        viewers: Number(json?.livestream?.viewer_count ?? 0) || 0,
        title: typeof json?.livestream?.session_title === 'string' ? json.livestream.session_title : null,
        category: typeof json?.livestream?.categories?.[0]?.name === 'string' ? json.livestream.categories[0].name : null,
    }
}

/** Streamlabs alert payload. Pure (throws on missing/invalid fields). */
export function buildStreamlabsBody(params: any, accessToken: string): Record<string, unknown> {
    const type = String(params?.type ?? '').toLowerCase()
    if (!(STREAMLABS_ALERT_TYPES as readonly string[]).includes(type)) {
        throw new Error(`Tipo de alerta no válido: "${params?.type}". Usa uno de: ${STREAMLABS_ALERT_TYPES.join(', ')}.`)
    }
    const message = typeof params?.message === 'string' ? params.message.slice(0, 255) : ''
    const body: Record<string, unknown> = { access_token: accessToken, type, message }
    if (typeof params?.name === 'string' && params.name.trim()) body.name = params.name.trim().slice(0, 100)
    if (params?.amount !== undefined) {
        const amount = Number(params.amount)
        if (!Number.isFinite(amount) || amount < 0) throw new Error('El importe ("amount") debe ser un número positivo.')
        body.amount = amount
        body.currency = typeof params?.currency === 'string' && params.currency.trim() ? params.currency.trim().toUpperCase().slice(0, 3) : 'EUR'
    }
    return body
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        return await fetch(url, { ...init, signal: controller.signal })
    } finally {
        clearTimeout(timer)
    }
}

export class StreamingExtraPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Injection point for tests (real page open). */
    protected async open(target: string): Promise<void> {
        return openUrl(target)
    }

    public getManifest() {
        return {
            id: 'streaming-extra',
            name: 'Streaming Extra',
            version: '1.0.0',
            description: 'Kick status, Streamlabs alerts and TikTok LIVE shortcuts',
            i18n: {
                es: {
                    name: 'Streaming Extra',
                    description: 'Estado de Kick, alertas de Streamlabs y accesos a TikTok LIVE',
                    instructions: 'Más allá de Twitch/YouTube.\n\n1. "Estado de Kick" consulta si un canal está en directo (API pública, sin token).\n2. "Alerta de Streamlabs" dispara una alerta de prueba o real (token en ajustes).\n3. "Abrir TikTok LIVE" abre el directo de un usuario en el navegador.',
                },
                en: {
                    name: 'Streaming Extra',
                    description: 'Kick status, Streamlabs alerts and TikTok LIVE shortcuts',
                    instructions: 'Beyond Twitch/YouTube.\n\n1. "Kick status" checks whether a channel is live (public API, no token).\n2. "Streamlabs alert" fires a test or real alert (token in settings).\n3. "Open TikTok LIVE" opens a user live page in the browser.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'media',
            permissions: ['network', 'http'],
            settingsSchema: {
                type: 'object',
                properties: {
                    streamlabsToken: {
                        type: 'string', title: 'Token de Streamlabs',
                        description: 'Token de la API legacy de Streamlabs (Legacy API)',
                        ui: { component: 'input', type: 'password', placeholder: 'Token legacy de Streamlabs' },
                        i18n: { es: { title: 'Token de Streamlabs', description: 'Token de la API legacy de Streamlabs (Legacy API)', placeholder: 'Token legacy de Streamlabs' }, en: { title: 'Streamlabs token', description: 'Streamlabs Legacy API token', placeholder: 'Streamlabs legacy token' } },
                    },
                },
            },
            instructions: 'Beyond Twitch/YouTube.\n\n1. "Kick status" checks whether a channel is live (public API, no token).\n2. "Streamlabs alert" fires a test or real alert (token in settings).\n3. "Open TikTok LIVE" opens a user live page in the browser.',
            actions: [
                {
                    id: 'kick-status', name: 'Estado de Kick', icon: 'Radio',
                    description: 'Dice si un canal de Kick está en directo y con cuántos espectadores',
                    i18n: { es: { name: 'Estado de Kick', description: 'Dice si un canal de Kick está en directo y con cuántos espectadores' }, en: { name: 'Kick status', description: 'Tell whether a Kick channel is live and its viewer count' } },
                    surface: 'control',
                    component: 'status-cards',
                    states: [
                        { value: 'live', label: 'En directo', icon: 'Radio', i18n: { es: { label: 'En directo' }, en: { label: 'Live' } } },
                        { value: 'offline', label: 'Fuera de línea', icon: 'RadioTower', i18n: { es: { label: 'Fuera de línea' }, en: { label: 'Offline' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            channel: {
                                type: 'string', title: 'Canal', description: 'Slug del canal de Kick (lo que va tras kick.com/)',
                                ui: { component: 'input', type: 'text', placeholder: 'ibai' },
                                i18n: { es: { title: 'Canal', description: 'Slug del canal de Kick (lo que va tras kick.com/)', placeholder: 'ibai' }, en: { title: 'Channel', description: 'Kick channel slug (the part after kick.com/)', placeholder: 'xqc' } },
                            },
                            apiBase: {
                                type: 'string', title: 'Base de la API', description: 'Solo tests: base alternativa de la API de Kick',
                                ui: { component: 'hidden' },
                                i18n: { es: { title: 'Base de la API', description: 'Solo tests: base alternativa de la API de Kick' }, en: { title: 'API base', description: 'Tests only: alternative Kick API base' } },
                            },
                        },
                        required: ['channel'],
                    },
                },
                {
                    id: 'streamlabs-alert', name: 'Alerta de Streamlabs', icon: 'Siren',
                    description: 'Dispara una alerta (donación, follow, raid…) en tu overlay',
                    i18n: { es: { name: 'Alerta de Streamlabs', description: 'Dispara una alerta (donación, follow, raid…) en tu overlay' }, en: { name: 'Streamlabs alert', description: 'Fire an alert (donation, follow, raid...) on your overlay' } },
                    schema: {
                        type: 'object',
                        properties: {
                            type: {
                                type: 'string', title: 'Tipo de alerta', enum: [...STREAMLABS_ALERT_TYPES], default: 'donation',
                                description: 'Qué alerta disparar',
                                ui: { component: 'select', options: [{ value: 'donation', label: 'Donación' }, { value: 'follow', label: 'Seguir' }, { value: 'subscription', label: 'Suscripción' }, { value: 'host', label: 'Hospedar' }, { value: 'raid', label: 'Incursión' }, { value: 'bits', label: 'Bits' }] },
                                i18n: {
                                    es: { title: 'Tipo de alerta', description: 'Qué alerta disparar', options: { donation: 'Donación', follow: 'Seguir', subscription: 'Suscripción', host: 'Hospedar', raid: 'Incursión', bits: 'Bits' } },
                                    en: { title: 'Alert type', description: 'Which alert to fire', options: { donation: 'Donation', follow: 'Follow', subscription: 'Subscription', host: 'Host', raid: 'Raid', bits: 'Bits' } },
                                },
                            },
                            message: {
                                type: 'string', title: 'Mensaje', description: 'Texto de la alerta (máx. 255)',
                                ui: { component: 'input', type: 'text', placeholder: '¡Gracias por el apoyo!' },
                                i18n: { es: { title: 'Mensaje', description: 'Texto de la alerta (máx. 255)', placeholder: '¡Gracias por el apoyo!' }, en: { title: 'Message', description: 'Alert text (max 255)', placeholder: 'Thanks for the support!' } },
                            },
                            name: {
                                type: 'string', title: 'Nombre', description: 'Quién envía la alerta (opcional)',
                                ui: { component: 'input', type: 'text', placeholder: '(opcional)' },
                                i18n: { es: { title: 'Nombre', description: 'Quién envía la alerta (opcional)', placeholder: '(opcional)' }, en: { title: 'Name', description: 'Who sends the alert (optional)', placeholder: '(optional)' } },
                            },
                            amount: {
                                type: 'number', title: 'Importe', description: 'Solo donaciones: cantidad',
                                ui: { component: 'input', type: 'number', placeholder: '5' },
                                i18n: { es: { title: 'Importe', description: 'Solo donaciones: cantidad', placeholder: '5' }, en: { title: 'Amount', description: 'Donations only: amount', placeholder: '5' } },
                            },
                        },
                        required: ['type'],
                    },
                },
                {
                    id: 'tiktok-open', name: 'Abrir TikTok LIVE', icon: 'Music',
                    description: 'Abre el LIVE de un usuario de TikTok en el navegador',
                    i18n: { es: { name: 'Abrir TikTok LIVE', description: 'Abre el LIVE de un usuario de TikTok en el navegador' }, en: { name: 'Open TikTok LIVE', description: 'Open a TikTok user LIVE page in the browser' } },
                    schema: {
                        type: 'object',
                        properties: {
                            username: {
                                type: 'string', title: 'Usuario', description: 'Tu @ de TikTok, con o sin @',
                                ui: { component: 'input', type: 'text', placeholder: 'mi-cuenta' },
                                i18n: { es: { title: 'Usuario', description: 'Tu @ de TikTok, con o sin @', placeholder: 'mi-cuenta' }, en: { title: 'Username', description: 'Your TikTok @, with or without @', placeholder: 'my-account' } },
                            },
                        },
                        required: ['username'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('kick-status', this.executeKickStatus.bind(this))
        handlers.set('streamlabs-alert', this.executeStreamlabsAlert.bind(this))
        handlers.set('tiktok-open', this.executeTiktokOpen.bind(this))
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

    private async executeKickStatus(params: any, _context: any): Promise<any> {
        const channel = String(params?.channel ?? '').trim().toLowerCase()
        if (!channel) throw new Error('La acción "Estado de Kick" requiere el parámetro "channel".')
        const base = (typeof params?.apiBase === 'string' && params.apiBase ? params.apiBase : KICK_API_DEFAULT).replace(/\/+$/, '')
        const url = `${base}/api/v2/channels/${encodeURIComponent(channel)}`
        this.context.log('info', `Streaming Extra: consultando Kick @${channel}`)
        let response: Response
        try {
            response = await fetchWithTimeout(url, { method: 'GET' })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error(`Kick tardó demasiado en responder (timeout de 15s) para @${channel}.`)
            throw new Error(`No se pudo conectar con Kick: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (response.status === 404) throw new Error(`El canal "${channel}" no existe en Kick (¿slug correcto?).`)
        if (!response.ok) throw new Error(`Kick devolvió el error ${response.status} para @${channel}.`)
        const json: any = await response.json().catch(() => null)
        const parsed = parseKickChannel(json)
        return {
            action: 'kick-status', channel,
            state: parsed.live ? 'live' : 'offline',
            live: parsed.live, viewerCount: parsed.viewers, title: parsed.title, category: parsed.category,
        }
    }

    private async executeStreamlabsAlert(params: any, _context: any): Promise<any> {
        const token = (typeof params?.token === 'string' && params.token.trim()) ? params.token.trim() : this.setting('streamlabsToken')
        if (!token) {
            throw new Error('Falta el token de Streamlabs: pégalo en los ajustes del plugin (API legacy).')
        }
        const body = buildStreamlabsBody(params, token)
        this.context.log('info', `Streaming Extra: alerta de Streamlabs (${body.type})`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${STREAMLABS_API_BASE}/alerts`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error('Streamlabs tardó demasiado en responder (timeout de 15s).')
            throw error
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`Streamlabs devolvió el error ${response.status}: ${text.slice(0, 200) || response.statusText}`)
        }
        return { action: 'streamlabs-alert', type: body.type, sent: true }
    }

    private async executeTiktokOpen(params: any, _context: any): Promise<any> {
        const url = tiktokLiveUrl(params?.username)
        this.context.log('info', `Streaming Extra: abriendo ${url}`)
        await this.open(url)
        return { action: 'tiktok-open', url, opened: true }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
