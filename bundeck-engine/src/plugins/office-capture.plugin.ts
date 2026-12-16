/**
 * Native Office Capture Plugin
 * Quick-capture for knowledge work: append to the daily note
 * (Obsidian vault = plain markdown files) or to a Notion page,
 * and add tasks to Todoist — all from a single key.
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const REQUEST_TIMEOUT_MS = 15000
const TODOIST_API_BASE = 'https://api.todoist.com/api/v1'
const NOTION_API_BASE = 'https://api.notion.com/v1'
const NOTION_VERSION = '2022-06-28'

/** YYYY-MM-DD for the daily note file name. Pure. */
export function dailyNoteName(date: Date = new Date()): string {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}.md`
}

/** One capture line: "- [HH:MM] text". Pure. */
export function buildNoteEntry(text: string, now: Date = new Date()): string {
    const hh = String(now.getHours()).padStart(2, '0')
    const mm = String(now.getMinutes()).padStart(2, '0')
    return `- [${hh}:${mm}] ${text.trim()}\n`
}

/** Todoist v1 task payload. Pure (throws on missing content). */
export function buildTodoistBody(params: any): Record<string, unknown> {
    const content = typeof params?.content === 'string' ? params.content.trim() : ''
    if (!content) throw new Error('La acción "Añadir tarea" requiere el parámetro "content".')
    const body: Record<string, unknown> = { content }
    if (typeof params?.description === 'string' && params.description.trim()) body.description = params.description.trim()
    if (typeof params?.dueString === 'string' && params.dueString.trim()) body.due_string = params.dueString.trim()
    if (params?.priority !== undefined) {
        const p = Number(params.priority)
        if (![1, 2, 3, 4].includes(p)) throw new Error('La prioridad de Todoist debe ser 1, 2, 3 o 4 (4 = urgente).')
        body.priority = p
    }
    return body
}

/** Notion append-blocks payload (one paragraph). Pure. */
export function buildNotionChildren(text: string): Record<string, unknown> {
    const clean = String(text ?? '').trim()
    if (!clean) throw new Error('La acción "Añadir a Notion" requiere el parámetro "text".')
    return {
        children: [
            {
                object: 'block',
                type: 'paragraph',
                paragraph: { rich_text: [{ type: 'text', text: { content: clean } }] },
            },
        ],
    }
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

export class OfficeCapturePlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'office-capture',
            name: 'Office Capture',
            version: '1.0.0',
            description: 'Quick-capture to your daily note (Obsidian/Notion) and Todoist tasks',
            i18n: {
                es: {
                    name: 'Captura rápida',
                    description: 'Captura a tu nota diaria (Obsidian/Notion) y tareas de Todoist',
                    instructions: 'Guarda ideas sin abrir nada.\n\n1. "Añadir a nota diaria" escribe una línea con hora en el archivo YYYY-MM-DD.md de tu carpeta (carpeta de Obsidian o cualquiera).\n2. "Añadir a Notion" añade un párrafo a tu página (token de integración en ajustes).\n3. "Añadir tarea" crea una tarea en Todoist (token en ajustes).',
                },
                en: {
                    name: 'Office Capture',
                    description: 'Quick-capture to your daily note (Obsidian/Notion) and Todoist tasks',
                    instructions: 'Save ideas without opening anything.\n\n1. "Append to daily note" writes a timestamped line to the YYYY-MM-DD.md file in your folder (Obsidian vault or any folder).\n2. "Append to Notion" adds a paragraph to your page (integration token in settings).\n3. "Add task" creates a Todoist task (token in settings).',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'utility',
            permissions: ['filesystem', 'http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    vaultDir: {
                        type: 'string', title: 'Carpeta de notas',
                        description: 'Carpeta donde viven las notas diarias (vault de Obsidian o cualquiera)',
                        ui: { component: 'input', type: 'text', placeholder: 'C:/notas/diario' },
                        i18n: { es: { title: 'Carpeta de notas', description: 'Carpeta donde viven las notas diarias (vault de Obsidian o cualquiera)', placeholder: 'C:/notas/diario' }, en: { title: 'Notes folder', description: 'Folder holding the daily notes (Obsidian vault or any folder)', placeholder: 'C:/notes/daily' } },
                    },
                    todoistToken: {
                        type: 'string', title: 'Token de Todoist',
                        description: 'Token personal (Todoist → Ajustes → Integraciones → Clave API)',
                        ui: { component: 'input', type: 'password', placeholder: 'Pega tu clave API de Todoist' },
                        i18n: { es: { title: 'Token de Todoist', description: 'Token personal (Todoist → Ajustes → Integraciones → Clave API)', placeholder: 'Pega tu clave API de Todoist' }, en: { title: 'Todoist token', description: 'Personal token (Todoist → Settings → Integrations → API key)', placeholder: 'Paste your Todoist API key' } },
                    },
                    notionToken: {
                        type: 'string', title: 'Token de Notion',
                        description: 'Token de integración interna (notion.so/my-account/integrations)',
                        ui: { component: 'input', type: 'password', placeholder: 'ntn_…' },
                        i18n: { es: { title: 'Token de Notion', description: 'Token de integración interna (notion.so/my-account/integrations)', placeholder: 'ntn_…' }, en: { title: 'Notion token', description: 'Internal integration token (notion.so/my-account/integrations)', placeholder: 'ntn_…' } },
                    },
                    notionPageId: {
                        type: 'string', title: 'Página de Notion',
                        description: 'ID de la página de captura (compar­te la página con tu integración)',
                        ui: { component: 'input', type: 'text', placeholder: 'ID de 32 caracteres' },
                        i18n: { es: { title: 'Página de Notion', description: 'ID de la página de captura (comparte la página con tu integración)', placeholder: 'ID de 32 caracteres' }, en: { title: 'Notion page', description: 'Capture page ID (share the page with your integration)', placeholder: '32-character ID' } },
                    },
                },
            },
            instructions: 'Save ideas without opening anything.\n\n1. "Append to daily note" writes a timestamped line to the YYYY-MM-DD.md file in your folder (Obsidian vault or any folder).\n2. "Append to Notion" adds a paragraph to your page (integration token in settings).\n3. "Add task" creates a Todoist task (token in settings).',
            actions: [
                {
                    id: 'append-note', name: 'Añadir a nota diaria', icon: 'NotebookPen',
                    description: 'Añade una línea con hora a la nota YYYY-MM-DD.md',
                    i18n: { es: { name: 'Añadir a nota diaria', description: 'Añade una línea con hora a la nota YYYY-MM-DD.md' }, en: { name: 'Append to daily note', description: 'Append a timestamped line to the YYYY-MM-DD.md note' } },
                    schema: {
                        type: 'object',
                        properties: {
                            text: {
                                type: 'string', title: 'Texto', description: 'Lo que quieres guardar',
                                ui: { component: 'input', type: 'text', placeholder: 'Idea para el lunes' },
                                i18n: { es: { title: 'Texto', description: 'Lo que quieres guardar', placeholder: 'Idea para el lunes' }, en: { title: 'Text', description: 'What you want to save', placeholder: 'Idea for Monday' } },
                            },
                            vaultDir: {
                                type: 'string', title: 'Carpeta', description: 'Si se omite usa la de los ajustes',
                                ui: { component: 'input', type: 'text', placeholder: '(ajustes)' },
                                i18n: { es: { title: 'Carpeta', description: 'Si se omite usa la de los ajustes', placeholder: '(ajustes)' }, en: { title: 'Folder', description: 'When omitted the settings folder is used', placeholder: '(settings)' } },
                            },
                        },
                        required: ['text'],
                    },
                },
                {
                    id: 'todoist-add', name: 'Añadir tarea (Todoist)', icon: 'CheckSquare',
                    description: 'Crea una tarea en tu bandeja de Todoist',
                    i18n: { es: { name: 'Añadir tarea (Todoist)', description: 'Crea una tarea en tu bandeja de Todoist' }, en: { name: 'Add task (Todoist)', description: 'Create a task in your Todoist inbox' } },
                    schema: {
                        type: 'object',
                        properties: {
                            content: {
                                type: 'string', title: 'Tarea', description: 'Título de la tarea',
                                ui: { component: 'input', type: 'text', placeholder: 'Revisar el guion' },
                                i18n: { es: { title: 'Tarea', description: 'Título de la tarea', placeholder: 'Revisar el guion' }, en: { title: 'Task', description: 'Task title', placeholder: 'Review the script' } },
                            },
                            description: {
                                type: 'string', title: 'Detalle', description: 'Descripción opcional',
                                ui: { component: 'input', type: 'text', placeholder: '(opcional)' },
                                i18n: { es: { title: 'Detalle', description: 'Descripción opcional', placeholder: '(opcional)' }, en: { title: 'Detail', description: 'Optional description', placeholder: '(optional)' } },
                            },
                            dueString: {
                                type: 'string', title: 'Vence', description: 'Fecha en lenguaje natural (ej. mañana, next monday)',
                                ui: { component: 'input', type: 'text', placeholder: 'mañana' },
                                i18n: { es: { title: 'Vence', description: 'Fecha en lenguaje natural (ej. mañana, next monday)', placeholder: 'mañana' }, en: { title: 'Due', description: 'Date in natural language (e.g. tomorrow, next monday)', placeholder: 'tomorrow' } },
                            },
                            priority: {
                                type: 'number', title: 'Prioridad', description: 'De 1 (normal) a 4 (urgente)',
                                enum: [1, 2, 3, 4], default: 1,
                                ui: { component: 'select', options: [{ value: 1, label: 'Normal' }, { value: 2, label: 'Media' }, { value: 3, label: 'Alta' }, { value: 4, label: 'Urgente' }] },
                                i18n: { es: { title: 'Prioridad', description: 'De 1 (normal) a 4 (urgente)', options: { 1: 'Normal', 2: 'Media', 3: 'Alta', 4: 'Urgente' } }, en: { title: 'Priority', description: 'From 1 (normal) to 4 (urgent)', options: { 1: 'Normal', 2: 'Medium', 3: 'High', 4: 'Urgent' } } },
                            },
                        },
                        required: ['content'],
                    },
                },
                {
                    id: 'notion-append', name: 'Añadir a Notion', icon: 'FileText',
                    description: 'Añade un párrafo a tu página de captura en Notion',
                    i18n: { es: { name: 'Añadir a Notion', description: 'Añade un párrafo a tu página de captura en Notion' }, en: { name: 'Append to Notion', description: 'Append a paragraph to your Notion capture page' } },
                    schema: {
                        type: 'object',
                        properties: {
                            text: {
                                type: 'string', title: 'Texto', description: 'Párrafo a añadir',
                                ui: { component: 'input', type: 'text', placeholder: 'Nota rápida' },
                                i18n: { es: { title: 'Texto', description: 'Párrafo a añadir', placeholder: 'Nota rápida' }, en: { title: 'Text', description: 'Paragraph to append', placeholder: 'Quick note' } },
                            },
                            pageId: {
                                type: 'string', title: 'Página', description: 'Si se omite usa la de los ajustes',
                                ui: { component: 'input', type: 'text', placeholder: '(ajustes)' },
                                i18n: { es: { title: 'Página', description: 'Si se omite usa la de los ajustes', placeholder: '(ajustes)' }, en: { title: 'Page', description: 'When omitted the settings page is used', placeholder: '(settings)' } },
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
        handlers.set('append-note', this.executeAppendNote.bind(this))
        handlers.set('todoist-add', this.executeTodoistAdd.bind(this))
        handlers.set('notion-append', this.executeNotionAppend.bind(this))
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

    private async executeAppendNote(params: any, _context: any): Promise<any> {
        const text = typeof params?.text === 'string' ? params.text.trim() : ''
        if (!text) throw new Error('La acción "Añadir a nota diaria" requiere el parámetro "text".')
        const vaultDir = (typeof params?.vaultDir === 'string' && params.vaultDir.trim())
            ? params.vaultDir.trim()
            : this.setting('vaultDir')
        if (!vaultDir) {
            throw new Error('Indica la "Carpeta de notas" en los ajustes del plugin (o el parámetro "vaultDir").')
        }
        const { mkdir, appendFile } = await import('node:fs/promises')
        const { join } = await import('node:path')
        await mkdir(vaultDir, { recursive: true })
        const file = join(vaultDir, dailyNoteName())
        await appendFile(file, buildNoteEntry(text), 'utf8')
        this.context.log('info', `Captura: línea añadida a ${file}`)
        return { action: 'append-note', file, appended: true }
    }

    private async executeTodoistAdd(params: any, _context: any): Promise<any> {
        const token = (typeof params?.token === 'string' && params.token.trim()) ? params.token.trim() : this.setting('todoistToken')
        if (!token) {
            throw new Error('Falta el token de Todoist: pégalo en los ajustes del plugin (Todoist → Ajustes → Integraciones → Clave API).')
        }
        const body = buildTodoistBody(params)
        this.context.log('info', 'Captura: creando tarea en Todoist')
        let response: Response
        try {
            response = await fetchWithTimeout(`${TODOIST_API_BASE}/tasks`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error('Todoist tardó demasiado en responder (timeout de 15s).')
            throw error
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('Todoist rechazó el token (revisa la clave API en los ajustes del plugin).')
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`Todoist devolvió el error ${response.status}: ${text.slice(0, 200) || response.statusText}`)
        }
        const task: any = await response.json().catch(() => null)
        return { action: 'todoist-add', taskId: task?.id ?? null, content: body.content }
    }

    private async executeNotionAppend(params: any, _context: any): Promise<any> {
        const token = (typeof params?.token === 'string' && params.token.trim()) ? params.token.trim() : this.setting('notionToken')
        const pageId = (typeof params?.pageId === 'string' && params.pageId.trim())
            ? params.pageId.trim().replace(/-/g, '')
            : (this.setting('notionPageId') ?? '').replace(/-/g, '')
        if (!token || !pageId) {
            throw new Error('Falta el token o la página de Notion: configúralos en los ajustes del plugin.')
        }
        const body = buildNotionChildren(params?.text)
        this.context.log('info', 'Captura: añadiendo párrafo en Notion')
        let response: Response
        try {
            response = await fetchWithTimeout(`${NOTION_API_BASE}/blocks/${pageId}/children`, {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Notion-Version': NOTION_VERSION },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error('Notion tardó demasiado en responder (timeout de 15s).')
            throw error
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('Notion rechazó el token (revisa la integración y que la página esté compartida con ella).')
        }
        if (!response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`Notion devolvió el error ${response.status}: ${text.slice(0, 200) || response.statusText}`)
        }
        return { action: 'notion-append', pageId, appended: true }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
