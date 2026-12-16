/**
 * Native Clipboard Plugin
 * Portapapeles multi-slot: guarda/pega/lista slots e historial reciente.
 * Los slots viven en los ajustes del plugin; el sistema se lee/escribe con
 * PowerShell (Windows), pbpaste/pbcopy (macOS) o xclip/xsel/wl-clipboard (Linux).
 */

import { runCommand, isCommandNotFound } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

interface SlotEntry {
    text: string
    updatedAt: number
}

interface HistoryEntry {
    text: string
    ts: number
    source: string
}

const MAX_HISTORY = 50
const MAX_TEXT = 100_000

function validSlot(slot: unknown): string {
    if (typeof slot !== 'string' && typeof slot !== 'number') {
        throw new Error('Indica el "slot" (nombre o número, ej. 1, "firma", "snippet-sql").')
    }
    const s = String(slot).trim()
    if (s.length === 0 || s.length > 64) throw new Error('El "slot" debe tener entre 1 y 64 caracteres.')
    if (!/^[A-Za-z0-9 _-]+$/.test(s)) throw new Error('El "slot" solo admite letras, números, espacios y guiones.')
    return s
}

export class ClipboardPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Punto de inyección para tests (lectura real del portapapeles). */
    protected async readSystemClipboard(): Promise<string> {
        const platform = process.platform
        if (platform === 'win32') {
            const r = await runCommand(['powershell.exe', '-NoProfile', '-Command', 'Get-Clipboard -Raw'])
            if (r.exitCode !== 0) throw new Error(`No se pudo leer el portapapeles.${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            return r.stdout
        }
        if (platform === 'darwin') {
            const r = await runCommand(['pbpaste'])
            if (r.exitCode !== 0) throw new Error('No se pudo leer el portapapeles con pbpaste.')
            return r.stdout
        }
        const tools: Array<[string, string[]]> = [['xclip', ['xclip', '-selection', 'clipboard', '-o']], ['xsel', ['xsel', '--clipboard', '--output']], ['wl-paste', ['wl-paste', '--no-newline']]]
        for (const [name, cmd] of tools) {
            try {
                const r = await runCommand(cmd)
                if (r.exitCode === 0) return r.stdout
            } catch (error) {
                if (!isCommandNotFound(error) && (error as any)?.code !== 'COMMAND_NOT_FOUND') throw error
            }
        }
        throw new Error('No hay herramienta de portapapeles en Linux: instala xclip, xsel o wl-clipboard (ej. "sudo apt install xclip").')
    }

    /** Punto de inyección para tests (escritura real al portapapeles). */
    protected async writeSystemClipboard(text: string): Promise<void> {
        const platform = process.platform
        if (platform === 'win32') {
            const b64 = Buffer.from(text, 'utf8').toString('base64')
            const script = `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`
            const r = await runCommand(['powershell.exe', '-NoProfile', '-Command', script])
            if (r.exitCode !== 0) throw new Error(`No se pudo escribir en el portapapeles.${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            return
        }
        if (platform === 'darwin') {
            const proc = Bun.spawn(['pbcopy'], { windowsHide: true,  stdin: 'pipe', stdout: 'ignore', stderr: 'pipe' } as any)
            try {
                await new Response(proc.stdin as any).text().catch(() => {})
            } catch { /* pbcopy lee de stdin de otra forma */ }
            // Fallback simple: printf por tubería mediante shell
            const r = await runCommand(['sh', '-c', 'pbcopy'], { stdin: text } as any).catch(() => null)
            if (!r || r.exitCode !== 0) throw new Error('No se pudo escribir en el portapapeles con pbcopy.')
            await proc.exited.catch(() => {})
            return
        }
        const attempts: Array<{ name: string; cmd: string[]; stdin?: boolean }> = [
            { name: 'xclip', cmd: ['xclip', '-selection', 'clipboard'], stdin: true },
            { name: 'xsel', cmd: ['xsel', '--clipboard', '--input'], stdin: true },
            { name: 'wl-copy', cmd: ['wl-copy'], stdin: true },
        ]
        for (const a of attempts) {
            try {
                const r = await runCommand(a.cmd, { stdin: text } as any)
                if (r.exitCode === 0) return
            } catch (error) {
                if (!isCommandNotFound(error) && (error as any)?.code !== 'COMMAND_NOT_FOUND') throw error
            }
        }
        throw new Error('No hay herramienta de portapapeles en Linux: instala xclip, xsel o wl-clipboard (ej. "sudo apt install xclip").')
    }

    public getManifest() {
        return {
            id: 'clipboard',
            name: 'Portapapeles',
            version: '1.1.0',
            description: 'Slots de portapapeles: guarda, pega, lista, historial con búsqueda y búsqueda unificada',
            i18n: { es: { name: 'Portapapeles', description: 'Slots de portapapeles: guarda, pega, lista e historial', instructions: 'Varios portapapeles con nombre.\n\n· "save-slot": guarda texto en un slot (si no indicas texto, captura el portapapeles actual).\n· "paste-slot": copia el contenido del slot al portapapeles del sistema (listo para pegar con Ctrl+V).\n· "history": últimos textos guardados/pegados (máx. 50).\nEn Linux necesitas xclip, xsel o wl-clipboard.' }, en: { name: 'Clipboard', description: 'Clipboard slots: save, paste, list and history', instructions: 'Named clipboards.\n\n· "save-slot": save text into a slot (without text, it captures the current clipboard).\n· "paste-slot": copy the slot content to the system clipboard (ready to paste with Ctrl+V).\n· "history": latest saved/pasted texts (max 50).\nOn Linux you need xclip, xsel or wl-clipboard.' } },
            author: 'BunDeck',
            permissions: ['system'],
            instructions:
                'Varios portapapeles con nombre.\n\n' +
                '· "save-slot": guarda texto en un slot (si no indicas texto, captura el portapapeles actual).\n' +
                '· "paste-slot": copia el contenido del slot al portapapeles del sistema (listo para pegar con Ctrl+V).\n' +
                '· "history": últimos textos guardados/pegados (máx. 50).\n' +
                'En Linux necesitas xclip, xsel o wl-clipboard.',
            actions: [
                {
                    id: 'save-slot',
                    name: 'Guardar slot',
                    description: 'Guarda texto en un slot (o captura el portapapeles actual)',
                    i18n: { es: { name: 'Guardar slot', description: 'Guarda texto en un slot (o captura el portapapeles actual)' }, en: { name: 'Save slot', description: 'Save text into a slot (or capture the current clipboard)' } },
                    icon: 'ClipboardCopy',
                    surface: 'control',
                    component: 'workflow-control',
                    schema: {
                        type: 'object',
                        properties: {
                            slot: {
                                type: 'string', title: 'Slot',
                                ui: { component: 'input', type: 'text', placeholder: '1, firma, snippet-sql…' }
                            ,
                                i18n: { es: { 'title': 'Slot', 'placeholder': '1, firma, snippet-sql…' }, en: { 'title': 'Slot', 'placeholder': '1, signature, snippet-sql…' } },},
                            text: {
                                type: 'string', title: 'Texto',
                                description: 'Si se omite, se captura el portapapeles actual del sistema',
                                ui: { component: 'textarea', placeholder: '(vacío = capturar portapapeles)' }
                            ,
                                i18n: { es: { 'title': 'Texto', 'description': 'Si se omite, se captura el portapapeles actual del sistema', 'placeholder': '(vacío = capturar portapapeles)' }, en: { 'title': 'Text', 'description': 'If omitted, the current system clipboard is captured', 'placeholder': '(empty = capture clipboard)' } },}
                        },
                        required: ['slot']
                    }
                },
                {
                    id: 'paste-slot',
                    name: 'Pegar slot',
                    description: 'Copia el slot al portapapeles del sistema',
                    i18n: { es: { name: 'Pegar slot', description: 'Copia el slot al portapapeles del sistema' }, en: { name: 'Paste slot', description: 'Copy the slot to the system clipboard' } },
                    icon: 'ClipboardPaste',
                    surface: 'control',
                    component: 'workflow-control',
                    schema: {
                        type: 'object',
                        properties: {
                            slot: {
                                type: 'string', title: 'Slot',
                                ui: { component: 'input', type: 'text', placeholder: '1, firma, snippet-sql…' }
                            ,
                                i18n: { es: { 'title': 'Slot', 'placeholder': '1, firma, snippet-sql…' }, en: { 'title': 'Slot', 'placeholder': '1, signature, snippet-sql…' } },}
                        },
                        required: ['slot']
                    }
                },
                {
                    id: 'list-slots',
                    name: 'Listar slots',
                    description: 'Muestra los slots guardados (vista previa)',
                    i18n: { es: { name: 'Listar slots', description: 'Muestra los slots guardados (vista previa)' }, en: { name: 'List slots', description: 'Show the saved slots (preview)' } },
                    icon: 'List',
                    surface: 'control',
                    component: 'workflow-control',
                    schema: {
                        type: 'object',
                        properties: {
                            query: {
                                type: 'string', title: 'Buscar',
                                description: 'Filtra slots por nombre o contenido (insensible a mayúsculas). Vacío = sin filtro.',
                                ui: { component: 'input', type: 'text', placeholder: 'firma…' }
                            ,
                                i18n: { es: { 'title': 'Buscar', 'description': 'Filtra slots por nombre o contenido (insensible a mayúsculas). Vacío = sin filtro.', 'placeholder': 'firma…' }, en: { 'title': 'Search', 'description': 'Filter slots by name or content (case-insensitive). Empty = no filter.', 'placeholder': 'signature…' } },},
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
                    id: 'history',
                    name: 'Historial',
                    description: 'Últimos textos guardados o pegados',
                    i18n: { es: { name: 'Historial', description: 'Últimos textos guardados o pegados' }, en: { name: 'History', description: 'Latest saved or pasted texts' } },
                    icon: 'History',
                    surface: 'control',
                    component: 'workflow-control',
                    schema: {
                        type: 'object',
                        properties: {
                            carouselMs: {
                                type: 'number', title: 'Rotación (ms)',
                                description: 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)',
                                minimum: 0, default: 4000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'Carousel rotation period in ms on small keys (0 = disabled; empty = 4000)', 'placeholder': '4000' } },},
                            limit: {
                                type: 'number', title: 'Límite',
                                default: 10, minimum: 1, maximum: 50,
                                ui: { component: 'input', type: 'number', min: 1, max: 50, placeholder: '10' }
                            ,
                                i18n: { es: { 'title': 'Límite', 'placeholder': '10' }, en: { 'title': 'Limit', 'placeholder': '10' } },},
                            query: {
                                type: 'string', title: 'Buscar',
                                description: 'Filtra por texto (insensible a mayúsculas). Vacío = sin filtro.',
                                ui: { component: 'input', type: 'text', placeholder: 'firma, enlace…' }
                            ,
                                i18n: { es: { 'title': 'Buscar', 'description': 'Filtra por texto (insensible a mayúsculas). Vacío = sin filtro.', 'placeholder': 'firma, enlace…' }, en: { 'title': 'Search', 'description': 'Filter by text (case-insensitive). Empty = no filter.', 'placeholder': 'signature, link…' } },},
                            includeText: {
                                type: 'boolean', title: 'Incluir texto completo',
                                description: 'Devuelve el texto completo además de la vista previa (útil para pegar desde el deck)',
                                default: false,
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Incluir texto completo', 'description': 'Devuelve el texto completo además de la vista previa (útil para pegar desde el deck)' }, en: { 'title': 'Include full text', 'description': 'Return the full text in addition to the preview (useful for pasting from the deck)' } },}
                        }
                    }
                },
                {
                    id: 'search',
                    name: 'Buscar en el deck',
                    description: 'Búsqueda unificada en slots e historial desde el deck (sin salir del panel)',
                    i18n: { es: { name: 'Buscar en el deck', description: 'Búsqueda unificada en slots e historial desde el deck (sin salir del panel)' }, en: { name: 'Search from deck', description: 'Unified search over slots and history from the deck (without leaving the panel)' } },
                    icon: 'Search',
                    dynamic: true,
                    surface: 'control',
                    component: 'workflow-control',
                    schema: {
                        type: 'object',
                        properties: {
                            query: {
                                type: 'string', title: 'Buscar',
                                description: 'Texto a buscar en slots e historial (insensible a mayúsculas)',
                                ui: { component: 'input', type: 'text', placeholder: 'firma, enlace…' }
                            ,
                                i18n: { es: { 'title': 'Buscar', 'description': 'Texto a buscar en slots e historial (insensible a mayúsculas)', 'placeholder': 'firma, enlace…' }, en: { 'title': 'Search', 'description': 'Text to search in slots and history (case-insensitive)', 'placeholder': 'signature, link…' } },},
                            limit: {
                                type: 'number', title: 'Límite',
                                default: 10, minimum: 1, maximum: 50,
                                ui: { component: 'input', type: 'number', min: 1, max: 50, placeholder: '10' }
                            ,
                                i18n: { es: { 'title': 'Límite', 'placeholder': '10' }, en: { 'title': 'Limit', 'placeholder': '10' } },},
                            carouselMs: {
                                type: 'number', title: 'Rotación (ms)',
                                description: 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)',
                                minimum: 0, default: 4000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'Carousel rotation period in ms on small keys (0 = disabled; empty = 4000)', 'placeholder': '4000' } },},
                            includeText: {
                                type: 'boolean', title: 'Incluir texto completo',
                                description: 'Devuelve el texto completo de cada coincidencia',
                                default: false,
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Incluir texto completo', 'description': 'Devuelve el texto completo de cada coincidencia' }, en: { 'title': 'Include full text', 'description': 'Return the full text of each match' } },}
                        }
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('save-slot', this.executeSaveSlot.bind(this))
        handlers.set('paste-slot', this.executePasteSlot.bind(this))
        handlers.set('list-slots', this.executeListSlots.bind(this))
        handlers.set('history', this.executeHistory.bind(this))
        handlers.set('search', this.executeSearch.bind(this))
        return handlers
    }

    private readSlots(): Record<string, SlotEntry> {
        try {
            const raw = this.context.getSetting?.('slots')
            if (!raw) return {}
            const parsed = JSON.parse(raw)
            return parsed && typeof parsed === 'object' ? parsed : {}
        } catch {
            return {}
        }
    }

    private writeSlots(slots: Record<string, SlotEntry>): void {
        this.context.setSetting?.('slots', JSON.stringify(slots))
    }

    private readHistory(): HistoryEntry[] {
        try {
            const raw = this.context.getSetting?.('history')
            if (!raw) return []
            const parsed = JSON.parse(raw)
            return Array.isArray(parsed) ? parsed : []
        } catch {
            return []
        }
    }

    private pushHistory(text: string, source: string): void {
        const hist = this.readHistory()
        hist.unshift({ text: text.slice(0, 2000), ts: Date.now(), source })
        this.context.setSetting?.('history', JSON.stringify(hist.slice(0, MAX_HISTORY)))
    }

    private preview(text: string, len = 60): string {
        const flat = text.replace(/\s+/g, ' ')
        return flat.length > len ? flat.slice(0, len) + '…' : flat
    }

    private async executeSaveSlot(params: any, _context: any): Promise<any> {
        const slot = validSlot(params?.slot)
        let text = params?.text
        let captured = false
        if (text === undefined || text === null || String(text).length === 0) {
            text = await this.readSystemClipboard()
            captured = true
        }
        text = String(text)
        if (text.length === 0) throw new Error('Nada que guardar: el texto está vacío y el portapapeles también.')
        if (text.length > MAX_TEXT) throw new Error(`Texto demasiado largo (${text.length} caracteres, máx. ${MAX_TEXT}).`)
        const slots = this.readSlots()
        slots[slot] = { text, updatedAt: Date.now() }
        this.writeSlots(slots)
        this.pushHistory(text, `save:${slot}`)
        this.context.log('info', `Portapapeles: slot "${slot}" guardado (${text.length} caracteres${captured ? ', capturado' : ''})`)
        return { slot, saved: true, captured, length: text.length, preview: this.preview(text) }
    }

    private async executePasteSlot(params: any, _context: any): Promise<any> {
        const slot = validSlot(params?.slot)
        const slots = this.readSlots()
        const entry = slots[slot]
        if (!entry) {
            const names = Object.keys(slots)
            throw new Error(`El slot "${slot}" está vacío.${names.length > 0 ? ` Slots con contenido: ${names.join(', ')}.` : ' No hay slots guardados.'}`)
        }
        await this.writeSystemClipboard(entry.text)
        this.pushHistory(entry.text, `paste:${slot}`)
        this.context.log('info', `Portapapeles: slot "${slot}" copiado al sistema (pega con Ctrl+V)`)
        return { slot, pasted: true, length: entry.text.length, preview: this.preview(entry.text), hint: 'Contenido en el portapapeles: pega con Ctrl+V (o Cmd+V en macOS).' }
    }

    private matchesQuery(text: string, query: unknown): boolean {
        const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
        if (!q) return true
        return text.toLowerCase().includes(q)
    }

    private async executeListSlots(params: any, _context: any): Promise<any> {
        const slots = this.readSlots()
        const query = typeof params?.query === 'string' ? params.query : ''
        const all = Object.entries(slots).map(([name, e]) => ({
            slot: name, length: e.text.length, preview: this.preview(e.text), updatedAt: e.updatedAt,
        }))
        const filtered = all.filter((s) => this.matchesQuery(`${s.slot} ${slots[s.slot]?.text ?? ''}`, query))
        return {
            slots: filtered,
            count: filtered.length,
            total: all.length,
            query: query.trim(),
        }
    }

    private async executeHistory(params: any, _context: any): Promise<any> {
        const limit = params?.limit ?? 10
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY) {
            throw new Error(`El "limit" debe ser un entero entre 1 y ${MAX_HISTORY}.`)
        }
        const query = typeof params?.query === 'string' ? params.query : ''
        const includeText = params?.includeText === true
        const hist = this.readHistory().filter((h) => this.matchesQuery(h.text, query)).slice(0, limit)
        return {
            entries: hist.map(h => ({
                preview: this.preview(h.text, 80),
                length: h.text.length,
                ts: h.ts,
                source: h.source,
                ...(includeText ? { text: h.text.slice(0, MAX_TEXT) } : {}),
            })),
            count: hist.length,
            query: query.trim(),
        }
    }

    private async executeSearch(params: any, _context: any): Promise<any> {
        const limit = params?.limit ?? 10
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY) {
            throw new Error(`El "limit" debe ser un entero entre 1 y ${MAX_HISTORY}.`)
        }
        const query = typeof params?.query === 'string' ? params.query.trim() : ''
        if (!query) throw new Error('Indica "query" para buscar en slots e historial.')
        const includeText = params?.includeText === true
        const slots = this.readSlots()
        const slotHits = Object.entries(slots)
            .filter(([name, e]) => this.matchesQuery(`${name} ${e.text}`, query))
            .map(([name, e]) => ({
                kind: 'slot' as const,
                slot: name,
                preview: this.preview(e.text, 80),
                length: e.text.length,
                updatedAt: e.updatedAt,
                hint: `Pega el slot "${name}" con clipboard.paste-slot`,
                ...(includeText ? { text: e.text.slice(0, MAX_TEXT) } : {}),
            }))
        const histHits = this.readHistory()
            .filter((h) => this.matchesQuery(h.text, query))
            .map((h) => ({
                kind: 'history' as const,
                preview: this.preview(h.text, 80),
                length: h.text.length,
                ts: h.ts,
                source: h.source,
                ...(includeText ? { text: h.text.slice(0, MAX_TEXT) } : {}),
            }))
        const matches = [...slotHits, ...histHits].slice(0, limit)
        return {
            query,
            matches,
            count: matches.length,
            slotsMatched: slotHits.length,
            historyMatched: histHits.length,
        }
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
