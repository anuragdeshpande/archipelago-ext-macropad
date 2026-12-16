/**
 * Native Presenter Plugin
 * Slide control for PowerPoint / Google Slides / Keynote / Impress:
 * next/previous, start/end slideshow, blank screen, timer and file open.
 * The `meetings` plugin only joins/controls calls; this one drives decks.
 * Keys are sent to the active app (bring the slideshow to the front first).
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { runCommand, openUrl } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

export type PresenterApp = 'powerpoint' | 'slides' | 'keynote' | 'impress'

const APPS: PresenterApp[] = ['powerpoint', 'slides', 'keynote', 'impress']

/** Key sent per command, per delivery channel (win/mac/linux). */
export const PRESENTER_KEYS: Record<string, { win: string; mac: string; linux: string }> = {
    next: { win: '{RIGHT}', mac: '124', linux: 'Right' },
    previous: { win: '{LEFT}', mac: '123', linux: 'Left' },
    start: { win: '{F5}', mac: '96', linux: 'F5' },
    end: { win: '{ESC}', mac: '53', linux: 'Escape' },
    blank: { win: 'b', mac: '11', linux: 'b' },
}

export function resolvePresenterKey(command: string): { win: string; mac: string; linux: string } {
    const key = PRESENTER_KEYS[String(command ?? '').toLowerCase()]
    if (!key) {
        throw new Error(`Comando no válido: "${command}". Usa uno de: ${Object.keys(PRESENTER_KEYS).join(', ')}.`)
    }
    return key
}

export function resolvePresenterApp(app: unknown): PresenterApp {
    const a = String(app ?? 'powerpoint').toLowerCase()
    if (!(APPS as string[]).includes(a)) {
        throw new Error(`App no válida: "${app}". Usa una de: ${APPS.join(', ')}.`)
    }
    return a as PresenterApp
}

/** ms -> "mm:ss" (or "h:mm:ss" past one hour). Pure, for the timer display. */
export function formatElapsed(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
    const ss = String(s).padStart(2, '0')
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

const TIMER_KEY = 'timer.start'

export class PresenterPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Injection point for tests (real key delivery). */
    protected async sendKey(command: string): Promise<any> {
        const key = resolvePresenterKey(command)
        const platform = process.platform
        if (platform === 'win32') {
            const escaped = key.win.replace(/'/g, "''")
            const r = await runCommand(['powershell.exe', '-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).SendKeys('${escaped}')`])
            if (r.exitCode !== 0) throw new Error(`No se pudo enviar la tecla.${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            return { platform: 'windows', method: 'powershell-sendkeys', key: key.win }
        }
        if (platform === 'darwin') {
            const r = await runCommand(['osascript', '-e', `tell application "System Events" to key code ${key.mac}`])
            if (r.exitCode !== 0) throw new Error(`No se pudo enviar la tecla (¿permiso de Accesibilidad?).${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            return { platform: 'macos', method: 'osascript-keycode', keyCode: key.mac }
        }
        if (platform === 'linux') {
            try {
                const r = await runCommand(['xdotool', 'key', key.linux])
                if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `xdotool devolvió código ${r.exitCode}`)
                return { platform: 'linux', method: 'xdotool', key: key.linux }
            } catch (error) {
                throw new Error(`No se pudo enviar la tecla: instala xdotool (ej. "sudo apt install xdotool"). Detalle: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
        throw new Error(`Envío de teclas no soportado en la plataforma: ${platform}`)
    }

    /** Injection point for tests (real URL/file open). */
    protected async open(target: string): Promise<void> {
        if (/^https?:\/\//i.test(target)) return openUrl(target)
        const platform = process.platform
        if (platform === 'win32') await runCommand(['cmd', '/c', 'start', '""', target])
        else if (platform === 'darwin') await runCommand(['open', target])
        else await runCommand(['xdg-open', target])
    }

    public getManifest() {
        const appProp = {
            type: 'string',
            title: 'Aplicación',
            description: 'Programa de presentación (solo informativo; la tecla va a la app activa)',
            enum: ['powerpoint', 'slides', 'keynote', 'impress'],
            default: 'powerpoint',
            ui: {
                component: 'select',
                options: [
                    { value: 'powerpoint', label: 'PowerPoint' },
                    { value: 'slides', label: 'Google Slides' },
                    { value: 'keynote', label: 'Keynote' },
                    { value: 'impress', label: 'Impress' },
                ],
            },
            i18n: {
                es: { title: 'Aplicación', description: 'Programa de presentación (solo informativo; la tecla va a la app activa)', options: { powerpoint: 'PowerPoint', slides: 'Google Slides', keynote: 'Keynote', impress: 'Impress' } },
                en: { title: 'Application', description: 'Presentation program (informational only; the key goes to the active app)', options: { powerpoint: 'PowerPoint', slides: 'Google Slides', keynote: 'Keynote', impress: 'Impress' } },
            },
        }
        return {
            id: 'presenter',
            name: 'Presenter',
            version: '1.0.0',
            description: 'Advance slides, start/end the show, blank the screen and time your talk',
            i18n: {
                es: {
                    name: 'Presentador',
                    description: 'Avanza diapositivas, inicia/termina la presentación, funde a negro y cronometra tu charla',
                    instructions: 'Controla tu presentación con teclas.\n\n1. Pon la presentación al frente (la tecla se envía a la app activa).\n2. "next"/"previous" avanzan y retroceden en PowerPoint, Slides, Keynote e Impress.\n3. "timer-start" inicia el cronómetro y "timer-status" te dice cuánto llevas.',
                },
                en: {
                    name: 'Presenter',
                    description: 'Advance slides, start/end the show, blank the screen and time your talk',
                    instructions: 'Control your presentation with keys.\n\n1. Bring the presentation to the front (the key is sent to the active app).\n2. "next"/"previous" move back and forth in PowerPoint, Slides, Keynote and Impress.\n3. "timer-start" starts the stopwatch and "timer-status" tells you the elapsed time.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'utility',
            permissions: ['keyboard', 'system', 'process'],
            instructions: 'Control your presentation with keys.\n\n1. Bring the presentation to the front (the key is sent to the active app).\n2. "next"/"previous" move back and forth in PowerPoint, Slides, Keynote and Impress.\n3. "timer-start" starts the stopwatch and "timer-status" tells you the elapsed time.',
            actions: [
                {
                    id: 'next', name: 'Siguiente diapositiva', icon: 'ChevronRight',
                    description: 'Avanza a la siguiente diapositiva',
                    i18n: { es: { name: 'Siguiente diapositiva', description: 'Avanza a la siguiente diapositiva' }, en: { name: 'Next slide', description: 'Advance to the next slide' } },
                    schema: { type: 'object', properties: { app: appProp }, required: [] },
                },
                {
                    id: 'previous', name: 'Diapositiva anterior', icon: 'ChevronLeft',
                    description: 'Retrocede a la diapositiva anterior',
                    i18n: { es: { name: 'Diapositiva anterior', description: 'Retrocede a la diapositiva anterior' }, en: { name: 'Previous slide', description: 'Go back to the previous slide' } },
                    schema: { type: 'object', properties: { app: appProp }, required: [] },
                },
                {
                    id: 'start-show', name: 'Iniciar presentación', icon: 'Play',
                    description: 'Inicia la presentación desde el principio (F5)',
                    i18n: { es: { name: 'Iniciar presentación', description: 'Inicia la presentación desde el principio (F5)' }, en: { name: 'Start slideshow', description: 'Start the slideshow from the beginning (F5)' } },
                    schema: { type: 'object', properties: { app: appProp }, required: [] },
                },
                {
                    id: 'end-show', name: 'Terminar presentación', icon: 'Square',
                    description: 'Termina la presentación (Esc)',
                    i18n: { es: { name: 'Terminar presentación', description: 'Termina la presentación (Esc)' }, en: { name: 'End slideshow', description: 'End the slideshow (Esc)' } },
                    schema: { type: 'object', properties: {}, required: [] },
                },
                {
                    id: 'blank', name: 'Fundir a negro', icon: 'Moon',
                    description: 'Alterna la pantalla negra durante la presentación (B)',
                    i18n: { es: { name: 'Fundir a negro', description: 'Alterna la pantalla negra durante la presentación (B)' }, en: { name: 'Blank screen', description: 'Toggle the black screen during the show (B)' } },
                    schema: { type: 'object', properties: { app: appProp }, required: [] },
                },
                {
                    id: 'timer-start', name: 'Iniciar cronómetro', icon: 'Timer',
                    description: 'Guarda la hora de inicio de tu charla',
                    i18n: { es: { name: 'Iniciar cronómetro', description: 'Guarda la hora de inicio de tu charla' }, en: { name: 'Start timer', description: 'Save your talk start time' } },
                    schema: { type: 'object', properties: {}, required: [] },
                },
                {
                    id: 'timer-status', name: 'Ver cronómetro', icon: 'Clock',
                    description: 'Devuelve el tiempo transcurrido desde el inicio (mm:ss)',
                    i18n: { es: { name: 'Ver cronómetro', description: 'Devuelve el tiempo transcurrido desde el inicio (mm:ss)' }, en: { name: 'Check timer', description: 'Return the elapsed time since start (mm:ss)' } },
                    surface: 'control',
                    component: 'status-cards',
                    schema: { type: 'object', properties: {}, required: [] },
                },
                {
                    id: 'open-file', name: 'Abrir presentación', icon: 'FolderOpen',
                    description: 'Abre el archivo de presentación con su app por defecto',
                    i18n: { es: { name: 'Abrir presentación', description: 'Abre el archivo de presentación con su app por defecto' }, en: { name: 'Open presentation', description: 'Open the presentation file with its default app' } },
                    schema: {
                        type: 'object',
                        properties: {
                            path: {
                                type: 'string', title: 'Archivo', description: 'Ruta del archivo (.pptx, .key, .odp, .pdf)',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/charlas/mi-charla.pptx' },
                                i18n: { es: { title: 'Archivo', description: 'Ruta del archivo (.pptx, .key, .odp, .pdf)', placeholder: 'C:/charlas/mi-charla.pptx' }, en: { title: 'File', description: 'File path (.pptx, .key, .odp, .pdf)', placeholder: 'C:/talks/my-talk.pptx' } },
                            },
                        },
                        required: ['path'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('next', (p, c) => this.executeSlide('next', p, c))
        handlers.set('previous', (p, c) => this.executeSlide('previous', p, c))
        handlers.set('start-show', (p, c) => this.executeSlide('start', p, c))
        handlers.set('end-show', (p, c) => this.executeSlide('end', p, c))
        handlers.set('blank', (p, c) => this.executeSlide('blank', p, c))
        handlers.set('timer-start', this.executeTimerStart.bind(this))
        handlers.set('timer-status', this.executeTimerStatus.bind(this))
        handlers.set('open-file', this.executeOpenFile.bind(this))
        return handlers
    }

    private async executeSlide(command: 'next' | 'previous' | 'start' | 'end' | 'blank', params: any, _context: any): Promise<any> {
        const app = resolvePresenterApp(params?.app ?? 'powerpoint')
        this.context.log('info', `Presentador: ${app} -> ${command}`)
        const sent = await this.sendKey(command)
        return { action: command, app, sent: true, detail: sent }
    }

    private async executeTimerStart(_params: any, _context: any): Promise<any> {
        const now = Date.now()
        try {
            this.context.setSetting?.(TIMER_KEY, String(now))
        } catch { /* sin ajustes: solo informa */ }
        this.context.log('info', 'Presentador: cronómetro iniciado')
        return { action: 'timer-start', startedAt: now, elapsed: '0:00' }
    }

    private async executeTimerStatus(_params: any, _context: any): Promise<any> {
        let start: number | null = null
        try {
            const raw = this.context.getSetting?.(TIMER_KEY)
            const n = Number(raw)
            if (Number.isFinite(n) && n > 0) start = n
        } catch { /* sin ajustes: sin inicio */ }
        if (start === null) {
            return { action: 'timer-status', running: false, elapsed: null, note: 'Cronómetro no iniciado: usa "timer-start" primero.' }
        }
        const elapsedMs = Date.now() - start
        return { action: 'timer-status', running: true, startedAt: start, elapsedMs, elapsed: formatElapsed(elapsedMs) }
    }

    private async executeOpenFile(params: any, _context: any): Promise<any> {
        const target = typeof params?.path === 'string' ? params.path.trim() : ''
        if (!target) throw new Error('Indica la ruta del archivo de presentación ("path").')
        this.context.log('info', `Presentador: abriendo ${target}`)
        await this.open(target)
        return { action: 'open-file', path: target, opened: true }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
