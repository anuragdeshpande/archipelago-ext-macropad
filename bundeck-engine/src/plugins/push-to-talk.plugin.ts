/**
 * Native Push-To-Talk Plugin
 * Silencio universal del micro: apaga el micro del sistema Y envía el
 * atajo de silencio a Zoom, Teams, Meet y Discord a la vez (no solo el
 * dispositivo de `audio-mixer.mic-mute`).
 * El micro del sistema se delega en `audio-mixer.mic-mute` (una sola
 * implementación del control por SO); los atajos por app intentan traer
 * cada app al frente antes de pulsar (best-effort con resultado por app).
 */

import { runCommand } from './sysrun'
import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { parseCombo } from './meetings.plugin'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

export type PttTarget = 'system' | 'zoom' | 'teams' | 'meet' | 'discord'

const TARGETS: PttTarget[] = ['system', 'zoom', 'teams', 'meet', 'discord']

/** Atajos de silencio por defecto (deben coincidir con los ajustes de cada app). */
export const PTT_PRESETS: Record<Exclude<PttTarget, 'system'>, string> = {
    zoom: 'Alt+A',
    teams: 'Ctrl+Shift+M',
    meet: 'Ctrl+D',
    discord: 'Ctrl+Shift+M',
}

export class PushToTalkPlugin {
    private context: PluginContext
    private actionExecutor: ((action: any, context: any) => Promise<any>) | null = null

    constructor(context: PluginContext) {
        this.context = context
    }

    /** El ActionRunner inyecta su executeAction (como en multiaction). */
    public setActionExecutor(executor: (action: any, context: any) => Promise<any>): void {
        this.actionExecutor = executor
    }

    /** Punto de inyección para tests (envío real de hotkeys por app). */
    protected async sendAppHotkey(target: PttTarget, key: string, modifiers: string[]): Promise<any> {
        const platform = process.platform
        if (platform === 'win32') return this.winSendApp(target, key, modifiers)
        if (platform === 'darwin') return this.macSendApp(target, key, modifiers)
        return this.linuxSendApp(target, key, modifiers)
    }

    public getManifest() {
        const targetOptions = [
            { value: 'system', label: 'Micro del sistema', i18n: { es: { label: 'Micro del sistema' }, en: { label: 'System mic' } } },
            { value: 'zoom', label: 'Zoom', i18n: { es: { label: 'Zoom' }, en: { label: 'Zoom' } } },
            { value: 'teams', label: 'Microsoft Teams', i18n: { es: { label: 'Microsoft Teams' }, en: { label: 'Microsoft Teams' } } },
            { value: 'meet', label: 'Google Meet', i18n: { es: { label: 'Google Meet' }, en: { label: 'Google Meet' } } },
            { value: 'discord', label: 'Discord', i18n: { es: { label: 'Discord' }, en: { label: 'Discord' } } },
        ]
        return {
            id: 'push-to-talk',
            name: 'Silencio universal',
            version: '1.0.0',
            description: 'Silencia el micro del sistema y de Zoom, Teams, Meet y Discord a la vez',
            i18n: { es: { name: 'Silencio universal', description: 'Silencia el micro del sistema y de Zoom, Teams, Meet y Discord a la vez', instructions: 'Un botón para todas tus reuniones.\n\n· "Silenciar todo" apaga el micro del sistema (vía audio-mixer) y envía el atajo de silencio a cada app elegida.\n· "Hablar (momentáneo)": start abre el micro, stop lo cierra (para pulsar y soltar).\n· Los atajos deben coincidir con los de cada app (Zoom: Alt+A, Teams/Discord: Ctrl+Shift+M, Meet: Ctrl+D) o indica "hotkey" propio.\n· Meet vive en el navegador: pon su pestaña al frente antes de pulsar; en el resto se intenta traer la app al frente.' }, en: { name: 'Universal mute', description: 'Mute the system mic and Zoom, Teams, Meet and Discord at once', instructions: 'One button for every meeting.\n\n· "Mute all" mutes the system mic (via audio-mixer) and sends each chosen app its mute hotkey.\n· "Talk (momentary)": start opens the mic, stop closes it (for press-and-hold).\n· Hotkeys must match each app (Zoom: Alt+A, Teams/Discord: Ctrl+Shift+M, Meet: Ctrl+D) or set your own "hotkey".\n· Meet lives in the browser: bring its tab forward before pressing; the rest are brought forward on a best-effort basis.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'system',
            permissions: ['system', 'keyboard'],
            instructions:
                'Un botón para todas tus reuniones.\n\n' +
                '· "Silenciar todo" apaga el micro del sistema (vía audio-mixer) y envía el atajo de silencio a cada app elegida.\n' +
                '· "Hablar (momentáneo)": start abre el micro, stop lo cierra (para pulsar y soltar).\n' +
                '· Los atajos deben coincidir con los de cada app (Zoom: Alt+A, Teams/Discord: Ctrl+Shift+M, Meet: Ctrl+D) o indica "hotkey" propio.\n' +
                '· Meet vive en el navegador: pon su pestaña al frente antes de pulsar; en el resto se intenta traer la app al frente.',
            actions: [
                {
                    id: 'mute',
                    name: 'Silenciar todo',
                    description: 'Silencia o reactiva el micro del sistema y de las apps elegidas',
                    i18n: { es: { name: 'Silenciar todo', description: 'Silencia o reactiva el micro del sistema y de las apps elegidas' }, en: { name: 'Mute all', description: 'Mute or unmute the system mic and the chosen apps' } },
                    icon: 'MicOff',
                    surface: 'control',
                    component: 'voice-panel',
                    variables: [{ name: 'pttMuted', type: 'bool', label: 'Todo silenciado', i18n: { es: { label: 'Todo silenciado' }, en: { label: 'All muted' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            muted: {
                                type: 'boolean',
                                title: 'Silenciado',
                                description: 'Estado deseado. Si se omite, se alterna con el último estado guardado.',
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Silenciado', 'description': 'Estado deseado. Si se omite, se alterna con el último estado guardado.' }, en: { 'title': 'Muted', 'description': 'Desired state. If omitted, it toggles from the last saved state.' } },},
                            targets: {
                                type: 'array',
                                title: 'Destinos',
                                description: 'A qué se aplica (por defecto solo el micro del sistema)',
                                default: ['system'],
                                ui: { component: 'tags', options: targetOptions }
                            ,
                                i18n: { es: { 'title': 'Destinos', 'description': 'A qué se aplica (por defecto solo el micro del sistema)' }, en: { 'title': 'Targets', 'description': 'What it applies to (system mic only by default)' } },},
                            hotkey: {
                                type: 'string',
                                title: 'Hotkey propio',
                                description: 'Atajo común para todas las apps (ej. "Ctrl+Shift+M"). Si se omite se usa el preset de cada app.',
                                ui: { component: 'input', type: 'text', placeholder: 'Ctrl+Shift+M' }
                            ,
                                i18n: { es: { 'title': 'Hotkey propio', 'description': 'Atajo común para todas las apps (ej. "Ctrl+Shift+M"). Si se omite se usa el preset de cada app.', 'placeholder': 'Ctrl+Shift+M' }, en: { 'title': 'Custom hotkey', 'description': 'Common hotkey for every app (e.g. "Ctrl+Shift+M"). If omitted each app preset is used.', 'placeholder': 'Ctrl+Shift+M' } },},
                        }
                    }
                },
                {
                    id: 'talk',
                    name: 'Hablar (momentáneo)',
                    description: 'Abre el micro al empezar (start) y lo cierra al soltar (stop)',
                    i18n: { es: { name: 'Hablar (momentáneo)', description: 'Abre el micro al empezar (start) y lo cierra al soltar (stop)' }, en: { name: 'Talk (momentary)', description: 'Open the mic on start and close it on stop' } },
                    icon: 'Mic',
                    variables: [{ name: 'pttMuted', type: 'bool', label: 'Todo silenciado', i18n: { es: { label: 'Todo silenciado' }, en: { label: 'All muted' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            phase: {
                                type: 'string',
                                title: 'Fase',
                                description: 'start abre el micro (al pulsar), stop lo cierra (al soltar)',
                                enum: ['start', 'stop'],
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'start', label: 'Empezar a hablar', i18n: { es: { label: 'Empezar a hablar' }, en: { label: 'Start talking' } } },
                                        { value: 'stop', label: 'Dejar de hablar', i18n: { es: { label: 'Dejar de hablar' }, en: { label: 'Stop talking' } } },
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Fase', 'description': 'start abre el micro (al pulsar), stop lo cierra (al soltar)', 'options': { 'start': 'Empezar a hablar', 'stop': 'Dejar de hablar' } }, en: { 'title': 'Phase', 'description': 'start opens the mic (on press), stop closes it (on release)', 'options': { 'start': 'Start talking', 'stop': 'Stop talking' } } },},
                            targets: {
                                type: 'array',
                                title: 'Destinos',
                                description: 'A qué se aplica (por defecto solo el micro del sistema)',
                                default: ['system'],
                                ui: { component: 'tags', options: targetOptions }
                            ,
                                i18n: { es: { 'title': 'Destinos', 'description': 'A qué se aplica (por defecto solo el micro del sistema)' }, en: { 'title': 'Targets', 'description': 'What it applies to (system mic only by default)' } },},
                        },
                        required: ['phase']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('mute', this.executeMute.bind(this))
        handlers.set('talk', this.executeTalk.bind(this))
        return handlers
    }

    private normalizeTargets(raw: unknown): PttTarget[] {
        const list = raw === undefined ? ['system'] : raw
        if (!Array.isArray(list) || list.length === 0 || list.length > TARGETS.length) {
            throw new Error(`"targets" debe ser una lista no vacía de: ${TARGETS.join(', ')}.`)
        }
        const seen = new Set<string>()
        for (const t of list) {
            if (typeof t !== 'string' || !TARGETS.includes(t as PttTarget)) {
                throw new Error(`Destino no válido: "${t}". Usa uno de: ${TARGETS.join(', ')}.`)
            }
            if (seen.has(t)) throw new Error(`Destino duplicado: "${t}".`)
            seen.add(t)
        }
        return [...seen] as PttTarget[]
    }

    private async executeMute(params: any, context: any): Promise<any> {
        const { muted } = params ?? {}
        if (muted !== undefined && typeof muted !== 'boolean') {
            throw new Error('El parámetro "muted" debe ser booleano (o omitirse para alternar).')
        }
        const targets = this.normalizeTargets(params?.targets)
        const { hotkey } = params ?? {}
        if (hotkey !== undefined && (typeof hotkey !== 'string' || hotkey.trim().length === 0)) {
            throw new Error('El "hotkey" debe ser un atajo no vacío (ej. "Ctrl+Shift+M").')
        }
        // Valida el formato antes de tocar nada.
        if (typeof hotkey === 'string' && hotkey.trim().length > 0) parseCombo(hotkey.trim())
        const next = muted ?? !(this.context.getSetting?.('muted') === '1')
        this.context.log('info', `Silencio universal: ${next ? 'mutear' : 'abrir'} [${targets.join(', ')}]`)
        const out = await this.applyMute(next, targets, typeof hotkey === 'string' ? hotkey.trim() : undefined, context)
        this.context.setSetting?.('muted', next ? '1' : '0')
        return out
    }

    private async executeTalk(params: any, context: any): Promise<any> {
        const { phase } = params ?? {}
        if (phase !== 'start' && phase !== 'stop') {
            throw new Error(`Fase no válida: "${phase}". Usa "start" (al pulsar) o "stop" (al soltar).`)
        }
        const targets = this.normalizeTargets(params?.targets)
        const next = phase === 'stop' // stop -> cerrar el micro
        this.context.log('info', `Pulsar para hablar: ${phase} [${targets.join(', ')}]`)
        const out = await this.applyMute(next, targets, undefined, context)
        this.context.setSetting?.('muted', next ? '1' : '0')
        return { ...out, phase }
    }

    private async applyMute(muted: boolean, targets: PttTarget[], hotkey: string | undefined, context: any): Promise<any> {
        const results: Array<Record<string, any>> = []
        for (const target of targets) {
            if (target === 'system') {
                try {
                    results.push(await this.muteSystem(muted, context))
                } catch (error) {
                    results.push({ target, sent: false, muted, error: this.msg(error) })
                }
                continue
            }
            try {
                const combo = hotkey && hotkey.length > 0 ? hotkey : PTT_PRESETS[target]
                const { key, modifiers } = parseCombo(combo)
                const detail = await this.sendAppHotkey(target, key, modifiers)
                results.push({ target, sent: true, hotkey: combo, muted, ...this.pickDetail(detail) })
            } catch (error) {
                results.push({ target, sent: false, muted, error: this.msg(error) })
            }
        }
        const ok = results.filter(r => r.sent)
        const failed = results.filter(r => !r.sent)
        if (results.length > 0 && ok.length === 0) {
            throw new Error(`No se pudo ${muted ? 'silenciar' : 'reactivar'} ningún destino: ${failed.map(f => `${f.target} (${f.error})`).join('; ')}.`)
        }
        this.context.log(ok.length === results.length ? 'info' : 'warn',
            `Silencio universal: ${muted ? 'silenciado' : 'abierto'} en ${ok.length}/${results.length}`, { failed: failed.map(f => f.target) })
        return { muted, applied: ok.length, total: results.length, failed: failed.map(f => f.target), results }
    }

    private async muteSystem(muted: boolean, context: any): Promise<Record<string, any>> {
        if (!this.actionExecutor) {
            throw new Error('Silencio universal sin ejecutor: el sistema se controla vía audio-mixer.mic-mute y el runner no lo ha conectado.')
        }
        const res = await this.actionExecutor({ type: 'audio-mixer.mic-mute', parameters: { muted } }, context ?? {})
        if (!res || res.success === false) {
            throw new Error(`El micro del sistema no respondió: ${res?.error ?? 'sin resultado'}.`)
        }
        return { target: 'system', sent: true, muted, detail: res.result ?? null }
    }

    private pickDetail(detail: any): Record<string, any> {
        if (!detail || typeof detail !== 'object') return {}
        const { platform, method, note } = detail
        return { ...(platform ? { platform } : {}), ...(method ? { method } : {}), ...(note ? { note } : {}) }
    }

    // ---------- envío por plataforma (trae la app al frente) ----------

    private async winSendApp(target: PttTarget, key: string, modifiers: string[]): Promise<any> {
        const titles: Partial<Record<PttTarget, string>> = { zoom: 'Zoom', teams: 'Teams', discord: 'Discord' }
        const seq = this.sendKeysSeq(key, modifiers)
        const escaped = seq.replace(/'/g, "''")
        const shell = '(New-Object -ComObject WScript.Shell)'
        const prefix = titles[target]
            ? `if (-not ${shell}.AppActivate('${titles[target]}')) { throw "app-no-frente" } Start-Sleep -Milliseconds 300; `
            : ''
        const r = await runCommand(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `${prefix}${shell}.SendKeys('${escaped}')`])
        if (r.exitCode !== 0) {
            if (r.stderr.includes('app-no-frente') || /AppActivate/i.test(r.stderr)) {
                throw new Error(`"${target}" no está en ejecución o no se pudo traer al frente: ábrela y reintenta.`)
            }
            throw new Error(`No se pudo enviar el atajo a "${target}".${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
        }
        return {
            platform: 'windows', method: 'appactivate-sendkeys',
            ...(prefix ? {} : { note: 'Meet vive en el navegador: el atajo fue a la ventana activa.' }),
        }
    }

    private sendKeysSeq(key: string, modifiers: string[]): string {
        if (modifiers.includes('meta') || modifiers.includes('win') || modifiers.includes('cmd') || modifiers.includes('command') || modifiers.includes('super')) {
            throw new Error('La tecla Windows no está soportada con SendKeys: usa otro atajo o configura uno sin Win.')
        }
        const keyMap: Record<string, string> = {
            enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', escape: '{ESC}', esc: '{ESC}',
            space: ' ', up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
            home: '{HOME}', end: '{END}', delete: '{DELETE}', del: '{DELETE}', backspace: '{BACKSPACE}',
        }
        let seq = ''
        if (modifiers.includes('ctrl') || modifiers.includes('control')) seq += '^'
        if (modifiers.includes('alt') || modifiers.includes('option')) seq += '%'
        if (modifiers.includes('shift')) seq += '+'
        const lower = key.toLowerCase()
        seq += keyMap[lower] ?? (key.length === 1 ? key.toUpperCase() : key)
        return seq
    }

    private async macSendApp(target: PttTarget, key: string, modifiers: string[]): Promise<any> {
        const procs: Partial<Record<PttTarget, string>> = { zoom: 'Zoom', teams: 'Microsoft Teams', discord: 'Discord' }
        const flags: string[] = []
        if (modifiers.includes('ctrl') || modifiers.includes('control')) flags.push('control down')
        if (modifiers.includes('alt') || modifiers.includes('option')) flags.push('option down')
        if (modifiers.includes('shift')) flags.push('shift down')
        if (modifiers.includes('cmd') || modifiers.includes('command') || modifiers.includes('meta')) flags.push('command down')
        const using = flags.length > 0 ? ` using {${flags.join(', ')}}` : ''
        const safe = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const stroke = `keystroke "${safe.length === 1 ? safe.toLowerCase() : safe}"${using}`
        const proc = procs[target]
        const script = proc
            ? `tell application "System Events" to tell process "${proc}"\nset frontmost to true\ndelay 0.3\n${stroke}\nend tell`
            : `tell application "System Events" to ${stroke}`
        const r = await runCommand(['osascript', '-e', script])
        if (r.exitCode !== 0) {
            throw new Error(`No se pudo enviar el atajo a "${target}" (¿app cerrada o sin permiso de Accesibilidad?).${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
        }
        return {
            platform: 'macos', method: 'osascript-frontmost',
            ...(!proc ? { note: 'Meet vive en el navegador: el atajo fue a la app activa.' } : {}),
        }
    }

    private async linuxSendApp(target: PttTarget, key: string, modifiers: string[]): Promise<any> {
        const classes: Partial<Record<PttTarget, string>> = { zoom: 'Zoom', teams: 'Teams', discord: 'discord' }
        const norm = modifiers.map(m => ({ ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift', meta: 'super', win: 'super', super: 'super', cmd: 'super', command: 'super', option: 'alt' } as Record<string, string>)[m] ?? m)
        const keyMap: Record<string, string> = { return: 'Return', enter: 'Return', escape: 'Escape', esc: 'Escape', space: 'space', backspace: 'BackSpace', delete: 'Delete', del: 'Delete', tab: 'Tab' }
        const combo = [...norm, keyMap[key.toLowerCase()] ?? key].join('+')
        const cls = classes[target]
        try {
            if (cls) {
                const found = await runCommand(['xdotool', 'search', '--onlyvisible', '--class', cls])
                const id = found.stdout.split('\n').map(s => s.trim()).find(Boolean)
                if (!id) throw new Error(`"${target}" no está visible: ábrela y reintenta.`)
                const act = await runCommand(['xdotool', 'windowactivate', '--sync', id, 'key', '--window', id, combo])
                if (act.exitCode !== 0) throw new Error(act.stderr.trim() || `xdotool devolvió código ${act.exitCode}`)
                return { platform: 'linux', method: 'xdotool-window', keyCombo: combo }
            }
            const r = await runCommand(['xdotool', 'key', combo])
            if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `xdotool devolvió código ${r.exitCode}`)
            return { platform: 'linux', method: 'xdotool', keyCombo: combo, note: 'Meet vive en el navegador: el atajo fue a la ventana activa.' }
        } catch (error) {
            if (this.isMissing(error)) throw new Error('No se encontró xdotool: instálalo (ej. "sudo apt install xdotool"). En Wayland el control de ventanas está restringido por diseño.')
            throw error instanceof Error ? error : new Error(String(error))
        }
    }

    private isMissing(error: unknown): boolean {
        const msg = error instanceof Error ? `${error.message} ${String((error as any).code ?? '')}` : String(error)
        return /ENOENT|no se encontr|not found|no such file/i.test(msg)
    }

    private msg(error: unknown): string {
        return error instanceof Error ? error.message : String(error)
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
