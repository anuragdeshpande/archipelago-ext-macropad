/**
 * Native AI Quick Plugin
 * Clipboard-friendly AI shortcuts: translate (LibreTranslate-compatible),
 * local extractive summarize (no network) and any OpenAI-compatible
 * chat endpoint (Ollama / LM Studio / cloud). Output goes to the button
 * result so `notify`/clipboard flows can pick it up.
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

const REQUEST_TIMEOUT_MS = 60000
const DEFAULT_TRANSLATE_URL = 'http://localhost:5000'
const DEFAULT_LLM_URL = 'http://localhost:11434/v1'

/** Minimal ES+EN stopword set for the extractive summarizer. */
const STOPWORDS = new Set(
    'de la el en y a los del se las por un para con no una su al lo como mas más pero sus le ya o este esta estos estas eso ese esa esos esas mi mis tu tus the a an and or of to in is it you that he was for on are as with his they i at be this have from one had by word but not what all were we when your can said there use each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part over new sound take only little work know place year live me back give most very after thing our just name good sentence man think say great where help through much before line right too mean old any same tell boy follow came want show also around form three small set put end does another well large must big even such because turn here why ask went men read need land different home us move try kind hand picture again change off play spell air away animal house point page letter mother answer found study still learn should america world high every near add food between own below country plant last school father keep tree never start city earth eye light thought head under story saw left few while along might close something seem next hard open example begin life always those both paper together got group often run important until children side feet car mile night walk white sea began grow took river four carry state once book hear stop without second late miss idea enough eat face watch far india real almost let above girl sometimes mountain cut young talk soon list song being leave family'.split(' ')
)

/** Split text into sentences (., !, ?, newlines). Pure. */
export function splitSentences(text: string): string[] {
    return String(text ?? '')
        .replace(/\r\n?/g, '\n')
        .split(/(?<=[.!?…])\s+|\n+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
}

/** Local extractive summary: top N scored sentences in original order. Pure. */
export function extractiveSummarize(text: string, maxSentences = 3): string {
    const clean = String(text ?? '').trim()
    if (!clean) throw new Error('La acción "Resumir" requiere el parámetro "text".')
    const n = Number(maxSentences)
    if (!Number.isInteger(n) || n < 1 || n > 20) {
        throw new Error(`"maxSentences" debe ser un entero de 1 a 20 (recibido: ${maxSentences}).`)
    }
    const sentences = splitSentences(clean)
    if (sentences.length <= n) return sentences.join(' ')
    const freq = new Map<string, number>()
    for (const s of sentences) {
        for (const w of s.toLowerCase().split(/[^a-záéíóúñü]+/i)) {
            if (w.length > 2 && !STOPWORDS.has(w)) freq.set(w, (freq.get(w) ?? 0) + 1)
        }
    }
    const scored = sentences.map((s, i) => {
        const words = s.toLowerCase().split(/[^a-záéíóúñü]+/i).filter((w) => w.length > 2 && !STOPWORDS.has(w))
        const sum = words.reduce((acc, w) => acc + (freq.get(w) ?? 0), 0)
        return { i, s, score: words.length > 0 ? sum / Math.sqrt(words.length) : 0 }
    })
    const top = new Set(scored.slice().sort((a, b) => b.score - a.score || a.i - b.i).slice(0, n).map((x) => x.i))
    return scored.filter((x) => top.has(x.i)).map((x) => x.s).join(' ')
}

/** LibreTranslate-compatible /translate body. Pure. */
export function buildTranslateBody(params: any): { q: string; source: string; target: string; format: string; api_key?: string } {
    const q = typeof params?.text === 'string' ? params.text.trim() : ''
    if (!q) throw new Error('La acción "Traducir" requiere el parámetro "text".')
    if (q.length > 20000) throw new Error('Texto demasiado largo para traducir (máx. 20000 caracteres).')
    const target = String(params?.target ?? '').trim()
    if (!/^[A-Za-z]{2,5}$/.test(target)) {
        throw new Error(`Idioma destino no válido: "${params?.target}" (usa códigos como EN, ES, FR, DE).`)
    }
    const source = String(params?.source ?? 'auto').trim() || 'auto'
    if (source !== 'auto' && !/^[A-Za-z]{2,5}$/.test(source)) {
        throw new Error(`Idioma origen no válido: "${params?.source}" (usa códigos como EN, ES o "auto").`)
    }
    const body: { q: string; source: string; target: string; format: string; api_key?: string } = { q, source, target, format: 'text' }
    if (typeof params?.apiKey === 'string' && params.apiKey.trim()) body.api_key = params.apiKey.trim()
    return body
}

/** OpenAI-compatible /chat/completions body. Pure. */
export function buildChatBody(params: any, defaults: { model?: string | null; maxTokens?: number }): Record<string, unknown> {
    const prompt = typeof params?.prompt === 'string' ? params.prompt.trim() : ''
    if (!prompt) throw new Error('La acción "Preguntar a la IA" requiere el parámetro "prompt".')
    if (prompt.length > 30000) throw new Error('Prompt demasiado largo (máx. 30000 caracteres).')
    const model = (typeof params?.model === 'string' && params.model.trim()) ? params.model.trim() : (defaults.model ?? '')
    if (!model) throw new Error('Indica el modelo ("model") o guárdalo en los ajustes del plugin (ej. llama3.1).')
    const messages: Array<{ role: string; content: string }> = []
    if (typeof params?.system === 'string' && params.system.trim()) messages.push({ role: 'system', content: params.system.trim() })
    messages.push({ role: 'user', content: prompt })
    const body: Record<string, unknown> = { model, messages }
    const maxTokens = params?.maxTokens !== undefined ? Number(params.maxTokens) : (defaults.maxTokens ?? 512)
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32000) {
        throw new Error(`"maxTokens" debe ser un entero de 1 a 32000 (recibido: ${params?.maxTokens}).`)
    }
    body.max_tokens = maxTokens
    const temperature = params?.temperature !== undefined ? Number(params.temperature) : 0.7
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
        throw new Error(`"temperature" debe estar entre 0 y 2 (recibido: ${params?.temperature}).`)
    }
    body.temperature = temperature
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

export class AiQuickPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'ai-quick',
            name: 'AI Quick',
            version: '1.0.0',
            description: 'Translate, summarize locally and prompt any OpenAI-compatible LLM',
            i18n: {
                es: {
                    name: 'IA rápida',
                    description: 'Traduce, resume en local y pregunta a cualquier LLM compatible con OpenAI',
                    instructions: 'Atajos de IA sin salir de tu mesa.\n\n1. "Traducir" usa un endpoint compatible con LibreTranslate (local o con clave).\n2. "Resumir" es 100 % local: extractivo, sin red ni clave.\n3. "Preguntar a la IA" habla con Ollama, LM Studio o cualquier nube OpenAI-compatible (baseUrl + modelo + clave en ajustes). Encadena con notify o el portapapeles para ver el resultado.',
                },
                en: {
                    name: 'AI Quick',
                    description: 'Translate, summarize locally and prompt any OpenAI-compatible LLM',
                    instructions: 'AI shortcuts without leaving your desk.\n\n1. "Translate" uses a LibreTranslate-compatible endpoint (local or keyed).\n2. "Summarize" is 100% local: extractive, no network or key.\n3. "Ask AI" talks to Ollama, LM Studio or any OpenAI-compatible cloud (baseUrl + model + key in settings). Chain with notify or clipboard to see the result.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'utility',
            permissions: ['http', 'network', 'clipboard'],
            settingsSchema: {
                type: 'object',
                properties: {
                    llmBaseUrl: {
                        type: 'string', title: 'Base URL del LLM',
                        description: 'Endpoint OpenAI-compatible (Ollama usa http://localhost:11434/v1)',
                        ui: { component: 'input', type: 'text', placeholder: DEFAULT_LLM_URL },
                        i18n: { es: { title: 'Base URL del LLM', description: 'Endpoint OpenAI-compatible (Ollama usa http://localhost:11434/v1)', placeholder: DEFAULT_LLM_URL }, en: { title: 'LLM base URL', description: 'OpenAI-compatible endpoint (Ollama uses http://localhost:11434/v1)', placeholder: DEFAULT_LLM_URL } },
                    },
                    llmModel: {
                        type: 'string', title: 'Modelo',
                        description: 'Modelo por defecto (ej. llama3.1, qwen2.5, gpt-4o-mini)',
                        ui: { component: 'input', type: 'text', placeholder: 'llama3.1' },
                        i18n: { es: { title: 'Modelo', description: 'Modelo por defecto (ej. llama3.1, qwen2.5, gpt-4o-mini)', placeholder: 'llama3.1' }, en: { title: 'Model', description: 'Default model (e.g. llama3.1, qwen2.5, gpt-4o-mini)', placeholder: 'llama3.1' } },
                    },
                    llmApiKey: {
                        type: 'string', title: 'Clave del LLM',
                        description: 'Ollama local no la necesita; la nube sí (no se registra)',
                        ui: { component: 'input', type: 'password', placeholder: 'sk-…' },
                        i18n: { es: { title: 'Clave del LLM', description: 'Ollama local no la necesita; la nube sí (no se registra)', placeholder: 'sk-…' }, en: { title: 'LLM key', description: 'Local Ollama needs none; cloud does (never logged)', placeholder: 'sk-…' } },
                    },
                    translateUrl: {
                        type: 'string', title: 'URL de traducción',
                        description: 'Endpoint compatible con LibreTranslate',
                        ui: { component: 'input', type: 'text', placeholder: DEFAULT_TRANSLATE_URL },
                        i18n: { es: { title: 'URL de traducción', description: 'Endpoint compatible con LibreTranslate', placeholder: DEFAULT_TRANSLATE_URL }, en: { title: 'Translate URL', description: 'LibreTranslate-compatible endpoint', placeholder: DEFAULT_TRANSLATE_URL } },
                    },
                },
            },
            instructions: 'AI shortcuts without leaving your desk.\n\n1. "Translate" uses a LibreTranslate-compatible endpoint (local or keyed).\n2. "Summarize" is 100% local: extractive, no network or key.\n3. "Ask AI" talks to Ollama, LM Studio or any OpenAI-compatible cloud (baseUrl + model + key in settings). Chain with notify or clipboard to see the result.',
            actions: [
                {
                    id: 'translate', name: 'Traducir', icon: 'Languages',
                    description: 'Traduce un texto al idioma indicado (vía LibreTranslate)',
                    i18n: { es: { name: 'Traducir', description: 'Traduce un texto al idioma indicado (vía LibreTranslate)' }, en: { name: 'Translate', description: 'Translate text to the target language (via LibreTranslate)' } },
                    schema: {
                        type: 'object',
                        properties: {
                            text: {
                                type: 'string', title: 'Texto', description: 'Lo que quieres traducir (máx. 20000 caracteres)',
                                ui: { component: 'input', type: 'text', placeholder: 'Hola mundo' },
                                i18n: { es: { title: 'Texto', description: 'Lo que quieres traducir (máx. 20000 caracteres)', placeholder: 'Hola mundo' }, en: { title: 'Text', description: 'What to translate (max 20000 characters)', placeholder: 'Hello world' } },
                            },
                            target: {
                                type: 'string', title: 'Destino', description: 'Código de idioma (EN, ES, FR, DE…)',
                                default: 'EN',
                                ui: { component: 'input', type: 'text', placeholder: 'EN' },
                                i18n: { es: { title: 'Destino', description: 'Código de idioma (EN, ES, FR, DE…)', placeholder: 'EN' }, en: { title: 'Target', description: 'Language code (EN, ES, FR, DE...)', placeholder: 'EN' } },
                            },
                            source: {
                                type: 'string', title: 'Origen', description: 'Código de idioma o auto',
                                default: 'auto',
                                ui: { component: 'input', type: 'text', placeholder: 'auto (detectar)' },
                                i18n: { es: { title: 'Origen', description: 'Código de idioma o auto', placeholder: 'auto (detectar)' }, en: { title: 'Source', description: 'Language code or auto', placeholder: 'auto (detect)' } },
                            },
                        },
                        required: ['text', 'target'],
                    },
                },
                {
                    id: 'summarize', name: 'Resumir (local)', icon: 'TextQuote',
                    description: 'Resume en local: las frases más relevantes, sin red',
                    i18n: { es: { name: 'Resumir (local)', description: 'Resume en local: las frases más relevantes, sin red' }, en: { name: 'Summarize (local)', description: 'Summarize locally: the most relevant sentences, offline' } },
                    schema: {
                        type: 'object',
                        properties: {
                            text: {
                                type: 'string', title: 'Texto', description: 'Lo que quieres resumir',
                                ui: { component: 'input', type: 'text', placeholder: 'Pega el artículo…' },
                                i18n: { es: { title: 'Texto', description: 'Lo que quieres resumir', placeholder: 'Pega el artículo…' }, en: { title: 'Text', description: 'What to summarize', placeholder: 'Paste the article…' } },
                            },
                            maxSentences: {
                                type: 'number', title: 'Frases', description: 'Cuántas frases conservar (1–20)',
                                default: 3, minimum: 1, maximum: 20,
                                ui: { component: 'input', type: 'number', placeholder: '3' },
                                i18n: { es: { title: 'Frases', description: 'Cuántas frases conservar (1–20)', placeholder: '3' }, en: { title: 'Sentences', description: 'How many sentences to keep (1–20)', placeholder: '3' } },
                            },
                        },
                        required: ['text'],
                    },
                },
                {
                    id: 'llm-prompt', name: 'Preguntar a la IA', icon: 'Sparkles',
                    description: 'Envía un prompt a tu LLM (Ollama, LM Studio o nube)',
                    i18n: { es: { name: 'Preguntar a la IA', description: 'Envía un prompt a tu LLM (Ollama, LM Studio o nube)' }, en: { name: 'Ask AI', description: 'Send a prompt to your LLM (Ollama, LM Studio or cloud)' } },
                    schema: {
                        type: 'object',
                        properties: {
                            prompt: {
                                type: 'string', title: 'Prompt', description: 'La pregunta o instrucción (máx. 30000 caracteres)',
                                ui: { component: 'input', type: 'text', placeholder: 'Resume esto en una línea: …' },
                                i18n: { es: { title: 'Instrucción', description: 'La pregunta o instrucción (máx. 30000 caracteres)', placeholder: 'Resume esto en una línea: …' }, en: { title: 'Prompt', description: 'The question or instruction (max 30000 characters)', placeholder: 'Sum this up in one line: …' } },
                            },
                            system: {
                                type: 'string', title: 'Sistema', description: 'Contexto fijo del asistente (opcional)',
                                ui: { component: 'input', type: 'text', placeholder: '(opcional)' },
                                i18n: { es: { title: 'Sistema', description: 'Contexto fijo del asistente (opcional)', placeholder: '(opcional)' }, en: { title: 'System', description: 'Fixed assistant context (optional)', placeholder: '(optional)' } },
                            },
                            model: {
                                type: 'string', title: 'Modelo', description: 'Si se omite usa el de ajustes',
                                ui: { component: 'input', type: 'text', placeholder: 'llama3.1' },
                                i18n: { es: { title: 'Modelo', description: 'Si se omite usa el de ajustes', placeholder: 'llama3.1' }, en: { title: 'Model', description: 'When omitted the settings model is used', placeholder: 'llama3.1' } },
                            },
                            maxTokens: {
                                type: 'number', title: 'Tokens máx.', description: 'Límite de respuesta (1–32000)',
                                default: 512, minimum: 1, maximum: 32000,
                                ui: { component: 'hidden' },
                                i18n: { es: { title: 'Tokens máx.', description: 'Límite de respuesta (1–32000)' }, en: { title: 'Max tokens', description: 'Response limit (1–32000)' } },
                            },
                        },
                        required: ['prompt'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('translate', this.executeTranslate.bind(this))
        handlers.set('summarize', this.executeSummarize.bind(this))
        handlers.set('llm-prompt', this.executeLlmPrompt.bind(this))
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

    private async executeTranslate(params: any, _context: any): Promise<any> {
        const body = buildTranslateBody({ ...params, apiKey: params?.apiKey ?? this.setting('translateApiKey') })
        const base = ((typeof params?.baseUrl === 'string' && params.baseUrl.trim()) ? params.baseUrl.trim() : (this.setting('translateUrl') ?? DEFAULT_TRANSLATE_URL)).replace(/\/+$/, '')
        this.context.log('info', `IA: traduciendo a ${body.target} (${body.q.length} caracteres)`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/translate`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error(`El servicio de traducción no responde (${base}): ¿LibreTranslate en marcha?.`)
            throw new Error(`No se pudo conectar con el traductor en ${base}: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`El traductor devolvió el error ${response.status}: ${text.slice(0, 200) || response.statusText}`)
        }
        const json: any = await response.json().catch(() => null)
        const translated = typeof json?.translatedText === 'string' ? json.translatedText : null
        if (!translated) throw new Error('El traductor no devolvió "translatedText" (¿endpoint compatible con LibreTranslate?).')
        return { action: 'translate', source: body.source, target: body.target, translatedText: translated }
    }

    private async executeSummarize(params: any, _context: any): Promise<any> {
        const summary = extractiveSummarize(params?.text, params?.maxSentences ?? 3)
        this.context.log('info', `IA: resumen local (${summary.length} caracteres)`)
        return { action: 'summarize', summary, local: true }
    }

    private async executeLlmPrompt(params: any, _context: any): Promise<any> {
        const base = ((typeof params?.baseUrl === 'string' && params.baseUrl.trim()) ? params.baseUrl.trim() : (this.setting('llmBaseUrl') ?? DEFAULT_LLM_URL)).replace(/\/+$/, '')
        const apiKey = (typeof params?.apiKey === 'string' && params.apiKey.trim()) ? params.apiKey.trim() : (this.setting('llmApiKey') ?? undefined)
        const body = buildChatBody(params, { model: this.setting('llmModel') ?? undefined, maxTokens: 512 })
        this.context.log('info', `IA: prompt a ${body.model} (${String((body.messages as any[]).at(-1)?.content ?? '').length} caracteres)`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${base}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error(`El LLM no responde en ${base} (timeout de 60s): ¿Ollama/LM Studio en marcha?.`)
            throw new Error(`No se pudo conectar con el LLM en ${base}: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('El LLM rechazó la clave (revísala en los ajustes del plugin).')
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`El LLM devolvió el error ${response.status}: ${text.slice(0, 200) || response.statusText}`)
        }
        const json: any = await response.json().catch(() => null)
        const text = typeof json?.choices?.[0]?.message?.content === 'string' ? json.choices[0].message.content : null
        if (!text) throw new Error('El LLM no devolvió contenido (¿respuesta OpenAI-compatible?).')
        return { action: 'llm-prompt', model: body.model, text }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
