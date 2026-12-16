/**
 * Native Display Plugin
 * Brillo, luz nocturna, apagado de pantallas, conmutación de monitores y
 * fuente de entrada (HDMI/DP por DDC/CI donde el equipo lo permite).
 * Windows (WMI/DisplaySwitch/ControlMyMonitor), Linux (brightnessctl/xrandr,
 * gsettings, xset, ddcutil) y macOS (pmset/osascript). Degrada con errores
 * amigables en español cuando el sistema o el monitor no lo soportan.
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

type DisplaySwitchMode = 'internal' | 'external' | 'extend' | 'duplicate'
type InputSource = 'hdmi1' | 'hdmi2' | 'displayport' | 'usbc'

const SWITCH_MODES: DisplaySwitchMode[] = ['internal', 'external', 'extend', 'duplicate']
const INPUT_SOURCES: InputSource[] = ['hdmi1', 'hdmi2', 'displayport', 'usbc']

/** Códigos DDC/CI VCP 0x60 (fuente de entrada) por conector. */
const DDC_INPUT_CODES: Record<InputSource, number> = { hdmi1: 17, hdmi2: 18, displayport: 15, usbc: 27 }

const BRIGHTCTL_HINT = 'Instala brightnessctl (ej. "sudo apt install brightnessctl") para pantallas de portátil.'
const DDCUTIL_HINT = 'Instala ddcutil (ej. "sudo apt install ddcutil") y permite el acceso I2C a tu usuario (grupo i2c).'
const CTRLMYM_HINT = 'Descarga ControlMyMonitor de NirSoft (https://www.nirsoft.net/utils/control_my_monitor.html) y ponlo en el PATH o indica su ruta en "tool".'

export class DisplayPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Punto de inyección para tests (por defecto runCommand real). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000, ...opts })
    }

    public getManifest() {
        const switchOptions = [
            { value: 'internal', label: 'Solo principal', i18n: { es: { label: 'Solo principal' }, en: { label: 'PC screen only' } } },
            { value: 'external', label: 'Solo secundaria', i18n: { es: { label: 'Solo secundaria' }, en: { label: 'Second screen only' } } },
            { value: 'extend', label: 'Extender', i18n: { es: { label: 'Extender' }, en: { label: 'Extend' } } },
            { value: 'duplicate', label: 'Duplicar', i18n: { es: { label: 'Duplicar' }, en: { label: 'Duplicate' } } },
        ]
        const inputOptions = [
            { value: 'hdmi1', label: 'HDMI 1', i18n: { es: { label: 'HDMI 1' }, en: { label: 'HDMI 1' } } },
            { value: 'hdmi2', label: 'HDMI 2', i18n: { es: { label: 'HDMI 2' }, en: { label: 'HDMI 2' } } },
            { value: 'displayport', label: 'DisplayPort', i18n: { es: { label: 'DisplayPort' }, en: { label: 'DisplayPort' } } },
            { value: 'usbc', label: 'USB-C', i18n: { es: { label: 'USB-C' }, en: { label: 'USB-C' } } },
        ]
        return {
            id: 'display',
            name: 'Pantallas',
            version: '1.0.0',
            description: 'Brillo, luz nocturna, apagado de monitores, conmutación y fuente HDMI/DP',
            i18n: { es: { name: 'Pantallas', description: 'Brillo, luz nocturna, apagado de monitores, conmutación y fuente HDMI/DP', instructions: 'Control de monitores del equipo.\n\n· Windows: brillo en portátiles (WMI), conmutación con DisplaySwitch y fuente con ControlMyMonitor.\n· Linux: brillo con brightnessctl (portátil) o xrandr; luz nocturna en GNOME; fuente con ddcutil (DDC/CI).\n· macOS: apagado de pantallas con pmset; brillo, luz nocturna y DDC no tienen herramienta de sistema.' }, en: { name: 'Displays', description: 'Brightness, night light, screen off, switching and HDMI/DP input', instructions: 'Computer monitor control.\n\n· Windows: laptop brightness (WMI), switching with DisplaySwitch and input with ControlMyMonitor.\n· Linux: brightness with brightnessctl (laptop) or xrandr; night light on GNOME; input with ddcutil (DDC/CI).\n· macOS: screen off with pmset; brightness, night light and DDC have no system tool.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'system',
            permissions: ['system'],
            instructions:
                'Control de monitores del equipo.\n\n' +
                '· Windows: brillo en portátiles (WMI), conmutación con DisplaySwitch y fuente con ControlMyMonitor.\n' +
                '· Linux: brillo con brightnessctl (portátil) o xrandr; luz nocturna en GNOME; fuente con ddcutil (DDC/CI).\n' +
                '· macOS: apagado de pantallas con pmset; brillo, luz nocturna y DDC no tienen herramienta de sistema.',
            actions: [
                {
                    id: 'brightness',
                    name: 'Brillo',
                    description: 'Fija el brillo de la pantalla (0-100)',
                    i18n: { es: { name: 'Brillo', description: 'Fija el brillo de la pantalla (0-100)' }, en: { name: 'Brightness', description: 'Set the screen brightness (0-100)' } },
                    icon: 'Sun',
                    variables: [
                        { name: 'displayBrightness', type: 'numeric', label: 'Brillo de pantalla', i18n: { es: { label: 'Brillo de pantalla' }, en: { label: 'Screen brightness' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            level: {
                                type: 'number',
                                title: 'Brillo (0-100)',
                                description: 'Nivel de brillo deseado',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'input', type: 'number', min: 0, max: 100, placeholder: '70' }
                            ,
                                i18n: { es: { 'title': 'Brillo (0-100)', 'description': 'Nivel de brillo deseado', 'placeholder': '70' }, en: { 'title': 'Brightness (0-100)', 'description': 'Desired brightness level', 'placeholder': '70' } },},
                            output: {
                                type: 'string',
                                title: 'Salida (xrandr)',
                                description: 'Solo Linux con xrandr: nombre de la salida (ej. HDMI-1). Si se omite se usa la primera conectada.',
                                ui: { component: 'input', type: 'text', placeholder: '(primera conectada)' }
                            ,
                                i18n: { es: { 'title': 'Salida (xrandr)', 'description': 'Solo Linux con xrandr: nombre de la salida (ej. HDMI-1). Si se omite se usa la primera conectada.', 'placeholder': '(primera conectada)' }, en: { 'title': 'Output (xrandr)', 'description': 'Linux with xrandr only: output name (e.g. HDMI-1). If omitted the first connected one is used.', 'placeholder': '(first connected)' } },},
                        },
                        required: ['level']
                    }
                },
                {
                    id: 'get-brightness',
                    name: 'Ver brillo',
                    description: 'Devuelve el brillo actual de la pantalla (0-100, real si el sistema lo permite)',
                    i18n: { es: { name: 'Ver brillo', description: 'Devuelve el brillo actual de la pantalla (0-100, real si el sistema lo permite)' }, en: { name: 'View brightness', description: 'Return the current screen brightness (0-100, real when the system allows it)' } },
                    icon: 'SunMedium',
                    variables: [
                        { name: 'displayBrightness', type: 'numeric', label: 'Brillo de pantalla', i18n: { es: { label: 'Brillo de pantalla' }, en: { label: 'Screen brightness' } } },
                    ],
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'night-light',
                    name: 'Luz nocturna',
                    description: 'Activa, desactiva o alterna la luz nocturna (filtro azul)',
                    i18n: { es: { name: 'Luz nocturna', description: 'Activa, desactiva o alterna la luz nocturna (filtro azul)' }, en: { name: 'Night light', description: 'Enable, disable or toggle the night light (blue filter)' } },
                    icon: 'Moon',
                    schema: {
                        type: 'object',
                        properties: {
                            mode: {
                                type: 'string',
                                title: 'Modo',
                                enum: ['on', 'off', 'toggle'],
                                default: 'toggle',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'on', label: 'Activar', i18n: { es: { label: 'Activar' }, en: { label: 'Enable' } } },
                                        { value: 'off', label: 'Desactivar', i18n: { es: { label: 'Desactivar' }, en: { label: 'Disable' } } },
                                        { value: 'toggle', label: 'Alternar', i18n: { es: { label: 'Alternar' }, en: { label: 'Toggle' } } },
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Modo', 'options': { 'on': 'Activar', 'off': 'Desactivar', 'toggle': 'Alternar' } }, en: { 'title': 'Mode', 'options': { 'on': 'Enable', 'off': 'Disable', 'toggle': 'Toggle' } } },},
                        }
                    }
                },
                {
                    id: 'screens-off',
                    name: 'Apagar pantallas',
                    description: 'Apaga las pantallas (se encienden al mover el ratón o pulsar teclas)',
                    i18n: { es: { name: 'Apagar pantallas', description: 'Apaga las pantallas (se encienden al mover el ratón o pulsar teclas)' }, en: { name: 'Turn screens off', description: 'Turn the screens off (wake them by moving the mouse or pressing keys)' } },
                    icon: 'MonitorOff',
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'display-switch',
                    name: 'Conmutar monitores',
                    description: 'Cambia entre pantalla principal, secundaria, extender o duplicar',
                    i18n: { es: { name: 'Conmutar monitores', description: 'Cambia entre pantalla principal, secundaria, extender o duplicar' }, en: { name: 'Switch displays', description: 'Switch between main screen, second screen, extend or duplicate' } },
                    icon: 'MonitorUp',
                    schema: {
                        type: 'object',
                        properties: {
                            mode: {
                                type: 'string',
                                title: 'Modo',
                                enum: SWITCH_MODES,
                                ui: { component: 'select', options: switchOptions }
                            ,
                                i18n: { es: { 'title': 'Modo', 'options': { 'internal': 'Solo principal', 'external': 'Solo secundaria', 'extend': 'Extender', 'duplicate': 'Duplicar' } }, en: { 'title': 'Mode', 'options': { 'internal': 'PC screen only', 'external': 'Second screen only', 'extend': 'Extend', 'duplicate': 'Duplicate' } } },},
                        },
                        required: ['mode']
                    }
                },
                {
                    id: 'input-source',
                    name: 'Fuente de entrada',
                    description: 'Cambia la entrada del monitor (HDMI 1/2, DisplayPort, USB-C) por DDC/CI',
                    i18n: { es: { name: 'Fuente de entrada', description: 'Cambia la entrada del monitor (HDMI 1/2, DisplayPort, USB-C) por DDC/CI' }, en: { name: 'Input source', description: 'Switch the monitor input (HDMI 1/2, DisplayPort, USB-C) over DDC/CI' } },
                    icon: 'HdmiPort',
                    schema: {
                        type: 'object',
                        properties: {
                            source: {
                                type: 'string',
                                title: 'Fuente',
                                enum: INPUT_SOURCES,
                                ui: { component: 'select', options: inputOptions }
                            ,
                                i18n: { es: { 'title': 'Fuente', 'options': { 'hdmi1': 'HDMI 1', 'hdmi2': 'HDMI 2', 'displayport': 'DisplayPort', 'usbc': 'USB-C' } }, en: { 'title': 'Input', 'options': { 'hdmi1': 'HDMI 1', 'hdmi2': 'HDMI 2', 'displayport': 'DisplayPort', 'usbc': 'USB-C' } } },},
                            tool: {
                                type: 'string',
                                title: 'Herramienta (Windows)',
                                description: 'Ruta a ControlMyMonitor.exe si no está en el PATH.',
                                ui: { component: 'input', type: 'text', placeholder: 'C:\\tools\\ControlMyMonitor.exe' }
                            ,
                                i18n: { es: { 'title': 'Herramienta (Windows)', 'description': 'Ruta a ControlMyMonitor.exe si no está en el PATH.', 'placeholder': 'C:\\tools\\ControlMyMonitor.exe' }, en: { 'title': 'Tool (Windows)', 'description': 'Path to ControlMyMonitor.exe when it is not on the PATH.', 'placeholder': 'C:\\tools\\ControlMyMonitor.exe' } },},
                        },
                        required: ['source']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('brightness', this.executeBrightness.bind(this))
        handlers.set('get-brightness', this.executeGetBrightness.bind(this))
        handlers.set('night-light', this.executeNightLight.bind(this))
        handlers.set('screens-off', this.executeScreensOff.bind(this))
        handlers.set('display-switch', this.executeDisplaySwitch.bind(this))
        handlers.set('input-source', this.executeInputSource.bind(this))
        return handlers
    }

    // ---------- brightness ----------

    private async executeBrightness(params: any, _context: any): Promise<any> {
        const { level, output } = params ?? {}
        if (typeof level !== 'number' || !Number.isFinite(level) || level < 0 || level > 100) {
            throw new Error('El "level" debe ser un número entre 0 y 100.')
        }
        const platform = process.platform
        this.context.log('info', `Pantallas: brillo ${level}`, { platform })
        try {
            if (platform === 'win32') return await this.winBrightness(level)
            if (platform === 'linux') return await this.linuxBrightness(level, output)
            throw new Error('En macOS no hay herramienta de sistema para el brillo: ajústalo en Ajustes del Sistema → Pantallas.')
        } catch (error) {
            this.context.log('error', `Pantallas: no se pudo fijar el brillo: ${this.msg(error)}`)
            throw error
        }
    }

    /**
     * Read action: returns the real current brightness when the OS exposes
     * it, otherwise a simulated example value (same contract as
     * audio-mixer get-levels: callers must ignore `simulated: true` reads
     * for state). Never throws for missing tools: the watcher and the
     * exposed-variable layer skip simulated reads.
     */
    private async executeGetBrightness(_params: any, _context: any): Promise<any> {
        const platform = process.platform
        this.context.log('info', 'Pantallas: leer brillo', { platform })
        try {
            const { readBrightnessState } = await import('./brightness-state-provider')
            const run = (cmd: string[], opts?: { timeoutMs?: number }) => this.run(cmd, opts)
            const state = await readBrightnessState(platform, run as any)
            if (state.simulated || typeof state.level !== 'number') {
                return {
                    platform,
                    level: 50,
                    simulated: true,
                    source: 'none',
                    note: 'Example value: the system does not expose brightness with the available tools.',
                }
            }
            return { platform, level: state.level, simulated: false, source: state.source }
        } catch (error) {
            this.context.log('error', `Pantallas: no se pudo leer el brillo: ${this.msg(error)}`)
            throw error
        }
    }

    private async winBrightness(level: number): Promise<any> {
        const script = [
            '$m = Get-WmiObject -Namespace root/wmi -Class WmiMonitorBrightnessMethods',
            'if (-not $m) { throw "no-wmi-brightness" }',
            `$m.WmiSetBrightness(1, ${Math.round(level)}) | Out-Null`,
        ].join('; ')
        try {
            const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30000 })
            this.checkOk(r, 'fijar el brillo')
        } catch (error) {
            if (String(this.msg(error)).includes('no-wmi-brightness')) {
                throw new Error('Este equipo no expone control de brillo por WMI (típico en sobremesa: el brillo se ajusta en el propio monitor, prueba "Fuente de entrada" o los botones físicos).')
            }
            throw error
        }
        return { platform: 'windows', method: 'wmi', level: Math.round(level), applied: true }
    }

    private async linuxBrightness(level: number, output?: string): Promise<any> {
        try {
            const r = await this.run(['brightnessctl', 's', `${Math.round(level)}%`])
            this.checkOk(r, 'fijar el brillo')
            return { platform: 'linux', method: 'brightnessctl', level: Math.round(level), applied: true }
        } catch (error) {
            if (!(isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND')) throw error
            // Sin brightnessctl (sobremesa): xrandr como alternativa.
            try {
                const outs = await this.run(['xrandr', '--query'])
                this.checkOk(outs, 'listar las salidas')
                const connected = outs.stdout.split('\n').map(l => l.trim()).map(l => l.split(' ')[0])
                    .filter(n => n && / connected/.test(outs.stdout.split('\n').find(x => x.trim().startsWith(n)) ?? ''))
                const target = (typeof output === 'string' && output.length > 0) ? output : connected[0]
                if (!target) throw new Error('xrandr no muestra ninguna salida conectada.')
                const frac = (Math.round(level) / 100).toFixed(2)
                const r = await this.run(['xrandr', '--output', target, '--brightness', frac])
                this.checkOk(r, 'fijar el brillo')
                return { platform: 'linux', method: 'xrandr', level: Math.round(level), output: target, applied: true }
            } catch (inner) {
                if (isCommandNotFound(inner) || (inner as any)?.code === 'COMMAND_NOT_FOUND') {
                    throw missingToolError('brightnessctl/xrandr', BRIGHTCTL_HINT + ' En sobremesa con xrandr/X11 puedes usar la salida conectada.')
                }
                throw inner
            }
        }
    }

    // ---------- night-light ----------

    private async executeNightLight(params: any, _context: any): Promise<any> {
        const { mode = 'toggle' } = params ?? {}
        if (!['on', 'off', 'toggle'].includes(mode)) {
            throw new Error(`Modo no válido: "${mode}". Usa on, off o toggle.`)
        }
        const platform = process.platform
        this.context.log('info', `Pantallas: luz nocturna ${mode}`, { platform })
        try {
            if (platform === 'linux') return await this.linuxNightLight(mode)
            if (platform === 'win32') {
                throw new Error('En Windows la luz nocturna no tiene interruptor por línea de comandos: actívala en Configuración → Sistema → Pantalla → Luz nocturna.')
            }
            throw new Error('En macOS Night Shift no tiene interruptor por línea de comandos: actívalo en Ajustes del Sistema → Pantallas → Night Shift.')
        } catch (error) {
            this.context.log('error', `Pantallas: no se pudo cambiar la luz nocturna: ${this.msg(error)}`)
            throw error
        }
    }

    private async linuxNightLight(mode: string): Promise<any> {
        try {
            let target = mode
            if (mode === 'toggle') {
                const q = await this.run(['gsettings', 'get', 'org.gnome.settings-daemon.plugins.color', 'night-light-enabled'])
                this.checkOk(q, 'leer la luz nocturna')
                target = /true/i.test(q.stdout) ? 'off' : 'on'
            }
            const r = await this.run(['gsettings', 'set', 'org.gnome.settings-daemon.plugins.color', 'night-light-enabled', target === 'on' ? 'true' : 'false'])
            this.checkOk(r, 'cambiar la luz nocturna')
            return { platform: 'linux', method: 'gsettings', mode: target, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                throw missingToolError('gsettings (GNOME)', 'La luz nocturna por comandos solo está soportada en GNOME. En KDE/Wayland usa el ajuste del entorno de escritorio.')
            }
            throw error
        }
    }

    // ---------- screens-off ----------

    private async executeScreensOff(_params: any, _context: any): Promise<any> {
        const platform = process.platform
        this.context.log('info', 'Pantallas: apagar pantallas', { platform })
        try {
            if (platform === 'win32') {
                const script = 'Add-Type @" using System; using System.Runtime.InteropServices; public class P { [DllImport("user32.dll")] public static extern int SendMessage(int h, int m, int w, int l); } "@; [P]::SendMessage(-1, 0x0112, 0xF170, 2) | Out-Null'
                const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script])
                this.checkOk(r, 'apagar las pantallas')
                return { platform: 'windows', method: 'sc-monitorpower', applied: true }
            }
            if (platform === 'linux') {
                try {
                    const r = await this.run(['xset', 'dpms', 'force', 'off'])
                    this.checkOk(r, 'apagar las pantallas')
                    return { platform: 'linux', method: 'xset', applied: true }
                } catch (error) {
                    if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                        throw missingToolError('xset', 'Instala xset (ej. "sudo apt install x11-xserver-utils"). En Wayland usa el atajo o el ajuste de energía del entorno.')
                    }
                    throw error
                }
            }
            const r = await this.run(['pmset', 'displaysleepnow'])
            if (r.exitCode !== 0) throw new Error(`No se pudieron apagar las pantallas.${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            return { platform: 'macos', method: 'pmset', applied: true }
        } catch (error) {
            this.context.log('error', `Pantallas: no se pudieron apagar las pantallas: ${this.msg(error)}`)
            throw error
        }
    }

    // ---------- display-switch ----------

    private async executeDisplaySwitch(params: any, _context: any): Promise<any> {
        const { mode } = params ?? {}
        if (!SWITCH_MODES.includes(mode)) {
            throw new Error(`Modo no válido: "${mode}". Usa uno de: ${SWITCH_MODES.join(', ')}.`)
        }
        if (process.platform !== 'win32') {
            throw new Error('La conmutación de monitores por comandos solo está soportada en Windows (DisplaySwitch.exe). En Linux usa xrandr o el ajuste de pantallas del entorno.')
        }
        const flag: Record<DisplaySwitchMode, string> = { internal: '/Internal', external: '/External', extend: '/Extend', duplicate: '/Clone' }
        this.context.log('info', `Pantallas: conmutar a ${mode}`)
        try {
            const r = await this.run(['DisplaySwitch.exe', flag[mode]])
            this.checkOk(r, 'conmutar los monitores')
            return { platform: 'windows', method: 'DisplaySwitch', mode, applied: true }
        } catch (error) {
            this.context.log('error', `Pantallas: no se pudo conmutar: ${this.msg(error)}`)
            throw error
        }
    }

    // ---------- input-source ----------

    private async executeInputSource(params: any, _context: any): Promise<any> {
        const { source, tool } = params ?? {}
        if (!INPUT_SOURCES.includes(source)) {
            throw new Error(`Fuente no válida: "${source}". Usa una de: ${INPUT_SOURCES.join(', ')}.`)
        }
        const code = DDC_INPUT_CODES[source as InputSource]
        const platform = process.platform
        this.context.log('info', `Pantallas: fuente ${source} (DDC 0x60=${code})`, { platform })
        try {
            if (platform === 'win32') return await this.winInputSource(code, source, tool)
            if (platform === 'linux') return await this.linuxInputSource(code, source)
            throw new Error('En macOS no hay herramienta de sistema para cambiar la entrada por DDC/CI: usa el mando o los botones del monitor.')
        } catch (error) {
            this.context.log('error', `Pantallas: no se pudo cambiar la fuente: ${this.msg(error)}`)
            throw error
        }
    }

    private async winInputSource(code: number, source: string, tool?: string): Promise<any> {
        const bin = (typeof tool === 'string' && tool.length > 0) ? tool : 'ControlMyMonitor.exe'
        try {
            const r = await this.run([bin, '/SetValue', 'Primary', '60', String(code)])
            this.checkOk(r, 'cambiar la fuente de entrada')
            return { platform: 'windows', method: 'ControlMyMonitor', source, code, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError(bin, CTRLMYM_HINT)
            throw new Error(`ControlMyMonitor no pudo cambiar la fuente (¿monitor sin DDC/CI o entrada bloqueada?). Detalle: ${this.msg(error)}`)
        }
    }

    private async linuxInputSource(code: number, source: string): Promise<any> {
        try {
            const r = await this.run(['ddcutil', 'setvcp', '60', String(code)])
            this.checkOk(r, 'cambiar la fuente de entrada')
            return { platform: 'linux', method: 'ddcutil', source, code, applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('ddcutil', DDCUTIL_HINT)
            throw new Error(`ddcutil no pudo cambiar la fuente (¿DDC/CI desactivado en el menú del monitor?). Detalle: ${this.msg(error)}`)
        }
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
