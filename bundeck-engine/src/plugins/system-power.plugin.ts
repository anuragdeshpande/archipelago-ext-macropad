/**
 * Native System Power Plugin
 * Apagar, reiniciar, suspender, bloquear y cerrar sesión.
 * Windows primero (shutdown.exe / rundll32); Linux (systemd/loginctl) y
 * macOS (osascript) con degradación en español cuando no hay soporte.
 */

import { runCommand, isCommandNotFound, missingToolError } from './sysrun'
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

type PowerAction = 'shutdown' | 'restart' | 'suspend' | 'lock' | 'logout'

const ACTIONS: PowerAction[] = ['shutdown', 'restart', 'suspend', 'lock', 'logout']

export class SystemPowerPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Punto de inyección para tests (por defecto runCommand real). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 30000, ...opts })
    }

    public getManifest() {
        const actionOptions = [
            { value: 'shutdown', label: 'Apagar', i18n: { es: { label: 'Apagar' }, en: { label: 'Shut down' } } },
            { value: 'restart', label: 'Reiniciar', i18n: { es: { label: 'Reiniciar' }, en: { label: 'Restart' } } },
            { value: 'suspend', label: 'Suspender', i18n: { es: { label: 'Suspender' }, en: { label: 'Sleep' } } },
            { value: 'lock', label: 'Bloquear', i18n: { es: { label: 'Bloquear' }, en: { label: 'Lock' } } },
            { value: 'logout', label: 'Cerrar sesión', i18n: { es: { label: 'Cerrar sesión' }, en: { label: 'Log out' } } },
        ]
        return {
            id: 'system-power',
            name: 'Energía del sistema',
            version: '1.0.0',
            description: 'Apaga, reinicia, suspende, bloquea o cierra la sesión del equipo',
            i18n: { es: { name: 'Energía del sistema', description: 'Apaga, reinicia, suspende, bloquea o cierra la sesión del equipo', instructions: 'Acción irreversible: apagar o reiniciar cierra tus apps.\n\n· Windows: usa shutdown.exe y rundll32 (sin dependencias).\n· Linux: usa systemd (systemctl/loginctl).\n· macOS: usa osascript (System Events).\nEl retardo (segundos) solo aplica a apagar/reiniciar; el forzado evita avisos de apps en Windows.' }, en: { name: 'System power', description: 'Shut down, restart, sleep, lock or log out this computer', instructions: 'Irreversible action: shutting down or restarting closes your apps.\n\n· Windows: uses shutdown.exe and rundll32 (no dependencies).\n· Linux: uses systemd (systemctl/loginctl).\n· macOS: uses osascript (System Events).\nDelay (seconds) only applies to shut down/restart; force skips app warnings on Windows.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'system',
            permissions: ['system'],
            instructions:
                'Acción irreversible: apagar o reiniciar cierra tus apps.\n\n' +
                '· Windows: usa shutdown.exe y rundll32 (sin dependencias).\n' +
                '· Linux: usa systemd (systemctl/loginctl).\n' +
                '· macOS: usa osascript (System Events).\n' +
                'El retardo (segundos) solo aplica a apagar/reiniciar; el forzado evita avisos de apps en Windows.',
            actions: [
                {
                    id: 'power',
                    name: 'Acción de energía',
                    description: 'Apaga, reinicia, suspende, bloquea o cierra la sesión',
                    i18n: { es: { name: 'Acción de energía', description: 'Apaga, reinicia, suspende, bloquea o cierra la sesión' }, en: { name: 'Power action', description: 'Shut down, restart, sleep, lock or log out' } },
                    icon: 'Power',
                    schema: {
                        type: 'object',
                        properties: {
                            action: {
                                type: 'string',
                                title: 'Acción',
                                enum: ACTIONS,
                                ui: { component: 'select', options: actionOptions }
                            ,
                                i18n: { es: { 'title': 'Acción', 'options': { 'shutdown': 'Apagar', 'restart': 'Reiniciar', 'suspend': 'Suspender', 'lock': 'Bloquear', 'logout': 'Cerrar sesión' } }, en: { 'title': 'Action', 'options': { 'shutdown': 'Shut down', 'restart': 'Restart', 'suspend': 'Sleep', 'lock': 'Lock', 'logout': 'Log out' } } },},
                            delaySeconds: {
                                type: 'number',
                                title: 'Retardo (s)',
                                description: 'Segundos antes de apagar/reiniciar (0 = inmediato). No aplica a suspender, bloquear ni cerrar sesión.',
                                minimum: 0,
                                maximum: 600,
                                default: 0,
                                ui: { component: 'input', type: 'number', min: 0, max: 600, placeholder: '0' }
                            ,
                                i18n: { es: { 'title': 'Retardo (s)', 'description': 'Segundos antes de apagar/reiniciar (0 = inmediato). No aplica a suspender, bloquear ni cerrar sesión.', 'placeholder': '0' }, en: { 'title': 'Delay (s)', 'description': 'Seconds before shutting down/restarting (0 = immediate). Does not apply to sleep, lock or log out.', 'placeholder': '0' } },},
                            force: {
                                type: 'boolean',
                                title: 'Forzado',
                                description: 'En Windows, no espera a que las apps guarden (shutdown /f). Sin efecto en el resto.',
                                default: false,
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Forzado', 'description': 'En Windows, no espera a que las apps guarden (shutdown /f). Sin efecto en el resto.' }, en: { 'title': 'Force', 'description': 'On Windows, do not wait for apps to save (shutdown /f). No effect elsewhere.' } },},
                        },
                        required: ['action']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('power', this.executePower.bind(this))
        return handlers
    }

    private async executePower(params: any, _context: any): Promise<any> {
        const { action, delaySeconds = 0, force = false } = params ?? {}
        if (!ACTIONS.includes(action)) {
            throw new Error(`Acción no válida: "${action}". Usa una de: ${ACTIONS.join(', ')}.`)
        }
        const delay = Number(delaySeconds ?? 0)
        if (!Number.isFinite(delay) || delay < 0 || delay > 600) {
            throw new Error('El "delaySeconds" debe ser un número entre 0 y 600.')
        }
        if (typeof force !== 'boolean') {
            throw new Error('El parámetro "force" debe ser booleano.')
        }
        if (delay > 0 && action !== 'shutdown' && action !== 'restart') {
            throw new Error(`El retardo solo aplica a apagar/reiniciar (no a "${action}").`)
        }
        const platform = process.platform
        this.context.log('info', `Energía: ${action} (retardo ${delay}s, forzado ${force})`, { platform })
        try {
            if (platform === 'win32') return await this.winPower(action, delay, force)
            if (platform === 'linux') return await this.linuxPower(action, delay)
            return await this.macPower(action)
        } catch (error) {
            this.context.log('error', `Energía: no se pudo ejecutar "${action}": ${this.msg(error)}`)
            throw error
        }
    }

    private async winPower(action: PowerAction, delay: number, force: boolean): Promise<any> {
        const f = force ? ['/f'] : []
        if (action === 'shutdown') {
            const r = await this.run(['shutdown.exe', '/s', '/t', String(Math.round(delay)), ...f])
            this.checkOk(r, 'apagar el equipo')
            return { platform: 'windows', method: 'shutdown.exe', action, delaySeconds: delay, force, applied: true }
        }
        if (action === 'restart') {
            const r = await this.run(['shutdown.exe', '/r', '/t', String(Math.round(delay)), ...f])
            this.checkOk(r, 'reiniciar el equipo')
            return { platform: 'windows', method: 'shutdown.exe', action, delaySeconds: delay, force, applied: true }
        }
        if (action === 'suspend') {
            const r = await this.run(['rundll32.exe', 'powrprof.dll,SetSuspendState', '0,1,0'])
            this.checkOk(r, 'suspender el equipo')
            return { platform: 'windows', method: 'rundll32', action, applied: true }
        }
        if (action === 'lock') {
            const r = await this.run(['rundll32.exe', 'user32.dll,LockWorkStation'])
            this.checkOk(r, 'bloquear la sesión')
            return { platform: 'windows', method: 'rundll32', action, applied: true }
        }
        const r = await this.run(['shutdown.exe', '/l'])
        this.checkOk(r, 'cerrar la sesión')
        return { platform: 'windows', method: 'shutdown.exe', action, applied: true }
    }

    private async linuxPower(action: PowerAction, delay: number): Promise<any> {
        try {
            if (action === 'suspend') {
                const r = await this.run(['systemctl', 'suspend'])
                this.checkOk(r, 'suspender el equipo')
                return { platform: 'linux', method: 'systemctl', action, applied: true }
            }
            if (action === 'lock') {
                const r = await this.run(['loginctl', 'lock-session'])
                this.checkOk(r, 'bloquear la sesión')
                return { platform: 'linux', method: 'loginctl', action, applied: true }
            }
            if (action === 'logout') {
                const r = await this.run(['loginctl', 'terminate-user', process.env.USER ?? process.env.LOGNAME ?? ''])
                this.checkOk(r, 'cerrar la sesión')
                return { platform: 'linux', method: 'loginctl', action, applied: true }
            }
            if (action === 'shutdown') {
                const r = delay > 0
                    ? await this.run(['shutdown', '-h', `+${Math.max(1, Math.ceil(delay / 60))}`])
                    : await this.run(['systemctl', 'poweroff'])
                this.checkOk(r, 'apagar el equipo')
                return { platform: 'linux', method: delay > 0 ? 'shutdown' : 'systemctl', action, delaySeconds: delay, applied: true }
            }
            const r = delay > 0
                ? await this.run(['shutdown', '-r', `+${Math.max(1, Math.ceil(delay / 60))}`])
                : await this.run(['systemctl', 'reboot'])
            this.checkOk(r, 'reiniciar el equipo')
            return { platform: 'linux', method: delay > 0 ? 'shutdown' : 'systemctl', action, delaySeconds: delay, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                throw missingToolError('systemd (systemctl/loginctl)', 'Este equipo no usa systemd o no expone loginctl en el PATH.')
            }
            throw error
        }
    }

    private async macPower(action: PowerAction): Promise<any> {
        const scripts: Record<PowerAction, string> = {
            shutdown: 'tell application "System Events" to shut down',
            restart: 'tell application "System Events" to restart',
            suspend: 'tell application "System Events" to sleep',
            lock: 'tell application "System Events" to keystroke "q" using {control down, command down}',
            logout: 'tell application "System Events" to log out',
        }
        const r = await this.run(['osascript', '-e', scripts[action]])
        if (r.exitCode !== 0) {
            throw new Error(`No se pudo ejecutar "${action}" en macOS.${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 300)}` : ''}`)
        }
        return { platform: 'macos', method: 'osascript', action, applied: true }
    }

    private checkOk(r: { exitCode: number; stderr: string }, what: string): void {
        if (r.exitCode !== 0) {
            const detail = r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ''
            throw new Error(`No se pudo ${what} (código ${r.exitCode})${detail}.`)
        }
    }

    private msg(error: unknown): string {
        return error instanceof Error ? error.message : String(error)
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
