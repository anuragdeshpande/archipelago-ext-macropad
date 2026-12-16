/**
 * Native Notify Plugin — notificaciones del sistema (Windows/macOS/Linux).
 *
 * `notify.show` muestra un mensaje del SO aunque la web esté cerrada: el
 * daemon y el launcher corren en sesión de usuario, así que el daemon puede
 * spawnear el helper nativo de cada plataforma directamente.
 *
 * Silencioso por diseño: todo sale por `runCommand` (Bun.spawn con
 * `windowsHide: true` y stdio por tubería). NUNCA se abre una terminal
 * visible (`cmd /c start`, `os.start`, etc. están prohibidos aquí).
 *
 * - Windows: toast WinRT vía PowerShell `-EncodedCommand` (sin ventana);
 *   fallback `msg * /TIME:10` si WinRT falla.
 * - macOS: `osascript display notification` (no roba el foco).
 * - Linux: `notify-send` → `zenity --notification` → `kdialog --passivepopup`.
 */

import { runCommand, isCommandNotFound, missingToolError } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const MAX_TITLE = 128
const MAX_MESSAGE = 2000
const VALID_URGENCY = ['low', 'normal', 'critical'] as const

export class NotifyPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Plataforma efectiva (punto de inyección para tests). */
    protected platform(): NodeJS.Platform {
        return process.platform as NodeJS.Platform
    }

    public getManifest() {
        return {
            id: 'notify',
            name: 'Notificaciones',
            version: '1.0.1',
            description: 'Muestra un mensaje del sistema (funciona con la web cerrada)',
            i18n: {
                es: {
                    name: 'Notificaciones',
                    description: 'Muestra un mensaje del sistema (funciona con la web cerrada)',
                    instructions: '· "show": notificación nativa del SO con título y mensaje ({{variables}} admitidas).\nEn Linux necesitas notify-send (libnotify), zenity o kdialog.',
                },
                en: {
                    name: 'Notifications',
                    description: 'Shows a system message (works with the web closed)',
                    instructions: '· "show": native OS notification with title and message ({{variables}} supported).\nOn Linux you need notify-send (libnotify), zenity or kdialog.',
                },
            },
            author: 'BunDeck',
            permissions: ['system', 'utility'],
            actions: [
                {
                    id: 'show',
                    name: 'Mostrar notificación',
                    description: 'Muestra un mensaje del sistema operativo',
                    i18n: {
                        es: { name: 'Mostrar notificación', description: 'Muestra un mensaje del sistema operativo' },
                        en: { name: 'Show notification', description: 'Shows an operating system message' },
                    },
                    icon: 'Bell',
                    schema: {
                        type: 'object',
                        required: ['message'],
                        properties: {
                            title: {
                                type: 'string',
                                title: 'Título',
                                description: 'Título de la notificación (por defecto BunDeck)',
                                default: '',
                                ui: { component: 'input', type: 'text', placeholder: 'BunDeck' },
                                i18n: {
                                    es: { title: 'Título', description: 'Título de la notificación (por defecto BunDeck)', placeholder: 'BunDeck' },
                                    en: { title: 'Title', description: 'Notification title (defaults to BunDeck)', placeholder: 'BunDeck' },
                                },
                            },
                            message: {
                                type: 'string',
                                title: 'Mensaje',
                                description: 'Texto de la notificación (admite {{variables}})',
                                ui: { component: 'input', type: 'text', placeholder: 'Hola mundo' },
                                i18n: {
                                    es: { title: 'Mensaje', description: 'Texto de la notificación (admite {{variables}})', placeholder: 'Hola mundo' },
                                    en: { title: 'Message', description: 'Notification text (supports {{variables}})', placeholder: 'Hello world' },
                                },
                            },
                            urgency: {
                                type: 'string',
                                title: 'Urgencia',
                                description: 'Solo Linux (notify-send): nivel de urgencia',
                                enum: ['low', 'normal', 'critical'],
                                default: 'normal',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'low', label: 'Baja' },
                                        { value: 'normal', label: 'Normal' },
                                        { value: 'critical', label: 'Crítica' },
                                    ],
                                },
                                i18n: {
                                    es: { title: 'Urgencia', description: 'Solo Linux (notify-send): nivel de urgencia', options: { low: 'Baja', normal: 'Normal', critical: 'Crítica' } },
                                    en: { title: 'Urgency', description: 'Linux only (notify-send): urgency level', options: { low: 'Low', normal: 'Normal', critical: 'Critical' } },
                                },
                            },
                        },
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('show', this.executeShowAction.bind(this))
        return handlers
    }

    private async executeShowAction(params: any, _context: any): Promise<any> {
        const rawMessage = typeof params?.message === 'string' ? params.message : ''
        const message = rawMessage.trim().slice(0, MAX_MESSAGE)
        if (!message) throw new Error('Indica el "message" de la notificación (texto no vacío).')
        const rawTitle = typeof params?.title === 'string' ? params.title.trim() : ''
        const title = (rawTitle || 'BunDeck').slice(0, MAX_TITLE)
        const urgency = params?.urgency === undefined || params?.urgency === null || params?.urgency === ''
            ? 'normal'
            : String(params.urgency)
        if (!(VALID_URGENCY as readonly string[]).includes(urgency)) {
            throw new Error(`"urgency" debe ser ${VALID_URGENCY.join(' | ')}.`)
        }

        const platform = this.platform()
        if (platform === 'win32') await this.showWindows(title, message)
        else if (platform === 'darwin') await this.showMacos(title, message)
        else if (platform === 'linux') await this.showLinux(title, message, urgency)
        else throw new Error(`Notificaciones del sistema no soportadas en "${platform}".`)

        this.context.log('info', `Notificación del sistema: ${title}: ${message}`)
        return { title, message, urgency }
    }

    /** Windows: toast WinRT (transitorio, sin ventana) → fallback `msg`. */
    protected async showWindows(title: string, message: string): Promise<void> {
        const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
        // Título y mensaje viajan en base64: sin problemas de comillas/unicode
        // en argv. Todo el script va en -EncodedCommand (UTF-16LE).
        const script = [
            "$ErrorActionPreference='Stop'",
            `$t=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64(title)}'))`,
            `$m=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64(message)}'))`,
            '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null',
            '$tpl=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
            '$n=$tpl.GetElementsByTagName("text")',
            '$n.Item(0).AppendChild($tpl.CreateTextNode($t)) | Out-Null',
            '$n.Item(1).AppendChild($tpl.CreateTextNode($m)) | Out-Null',
            '$toast=[Windows.UI.Notifications.ToastNotification]::new($tpl)',
            "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('BunDeck').Show($toast)",
        ].join('; ')
        const encoded = Buffer.from(script, 'utf16le').toString('base64')
        try {
            const r = await runCommand(
                ['powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
                { timeoutMs: 10000 },
            )
            if (r.exitCode === 0) return
            throw new Error(r.stderr.trim().slice(0, 200) || `exit ${r.exitCode}`)
        } catch (error) {
            if (isCommandNotFound(error)) throw error
            // Fallback silencioso: msg.exe muestra un aviso en la sesión.
            try {
                const r = await runCommand(['msg', '*', '/TIME:10', `${title}: ${message}`], { timeoutMs: 10000 })
                if (r.exitCode === 0) return
            } catch (fallback) {
                if (isCommandNotFound(fallback)) throw fallback
            }
            throw new Error(
                `No se pudo mostrar la notificación en Windows.${error instanceof Error && error.message ? ` Detalle: ${error.message}` : ''}`,
            )
        }
    }

    /** macOS: banner del centro de notificaciones (no roba el foco). */
    protected async showMacos(title: string, message: string): Promise<void> {
        const q = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        try {
            const r = await runCommand(['osascript', '-e', `display notification "${q(message)}" with title "${q(title)}"`], {
                timeoutMs: 10000,
            })
            if (r.exitCode !== 0) {
                throw new Error(`osascript exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            }
        } catch (error) {
            if (isCommandNotFound(error)) throw error
            throw new Error(
                `No se pudo mostrar la notificación en macOS.${error instanceof Error && error.message ? ` Detalle: ${error.message}` : ''}`,
            )
        }
    }

    /** Linux: notify-send → zenity → kdialog (lo primero disponible). */
    protected async showLinux(title: string, message: string, urgency: string): Promise<void> {
        const attempts: Array<{ name: string; cmd: string[] }> = [
            { name: 'notify-send', cmd: ['notify-send', '--app-name=BunDeck', `--urgency=${urgency}`, title, message] },
            { name: 'zenity', cmd: ['zenity', '--notification', '--window-icon=dialog-information', '--text', `${title}\n${message}`] },
            { name: 'kdialog', cmd: ['kdialog', '--passivepopup', `${title}: ${message}`, '10'] },
        ]
        for (const a of attempts) {
            try {
                const r = await runCommand(a.cmd, { timeoutMs: 10000 })
                if (r.exitCode === 0) return
            } catch (error) {
                if (!isCommandNotFound(error) && (error as any)?.code !== 'COMMAND_NOT_FOUND') throw error
            }
        }
        throw missingToolError('notify-send', 'Instala libnotify (ej. "sudo apt install libnotify-bin"), zenity o kdialog.')
    }

    public dispose(): void {
        // Sin recursos que liberar.
    }
}
