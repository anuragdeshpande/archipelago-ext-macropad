/**
 * Native Tapo Plugin (TP-Link Tapo, como la integración `tplink` de HA).
 * Control local en LAN con la cuenta Tapo (email + password): sin proyecto
 * de desarrollador, sin cloud polling. Igual que HA, las credenciales se
 * guardan UNA vez en los ajustes del plugin y valen para todos los
 * dispositivos de la cuenta.
 *
 * Flujo súper fácil:
 * 1. Pon email + password de la app Tapo en los ajustes del plugin (⋯).
 * 2. Usa «Listar dispositivos» (o pon la IP a mano si estás en otra subred).
 * 3. Usa «Dispositivo» con alternar/encender/apagar/brillo/color/temperatura.
 *
 * Si el login falla con credenciales correctas, activa en la app Tapo
 * `Me → Third-Party Services → Third-Party Compatibility` (firmwares nuevos lo exigen; en versiones antiguas: Tapo Lab).
 *
 * Transporte: `tp-link-tapo-connect` (ISC) con login por IP (rápido, sin
 * depender de ARP) y resolución por ID vía cloud cuando `device-list`
 * devuelve un ID sin IP (otra subred). Sin dependencias nuevas en el
 * manifiesto: la lib ya está en `daemon/package.json`.
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const REQUEST_TIMEOUT_MS = 15000

/** Enchufes/bombillas/tiras que la lib soporta (fase 1). */
const KNOWN_DEVICE_TYPES = [
    'SMART.TAPOPLUG',
    'SMART.TAPOPLUG.ENERGYMONITORING',
    'SMART.TAPOBULB',
    'SMART.TAPOLIGHT',
    'SMART.TAPOSTRIP',
]

/** Handle mínimo del dispositivo (subconjunto de `tp-link-tapo-connect`). */
export interface TapoDeviceHandle {
    turnOn: (deviceId?: string) => Promise<unknown>
    turnOff: (deviceId?: string) => Promise<unknown>
    setBrightness: (level: number) => Promise<unknown>
    setColour: (colour: string) => Promise<unknown>
    setHSL: (h: number, s: number, l: number) => Promise<unknown>
    getDeviceInfo: () => Promise<any>
    getChildDevicesInfo: () => Promise<any[]>
}

/** Cloud mínimo (subconjunto de `tp-link-tapo-connect`). */
export interface TapoCloud {
    listDevices: () => Promise<any[]>
    listDevicesByType: (type: string) => Promise<any[]>
}

/** Inyección para tests (sin red) y para el transporte real. */
export interface TapoDeps {
    cloudLogin?: (email: string, password: string) => Promise<TapoCloud>
    loginByIp?: (email: string, password: string, ip: string) => Promise<TapoDeviceHandle>
    loginDevice?: (email: string, password: string, device: any) => Promise<TapoDeviceHandle>
}

/** Mapea 0-1000 estilo Tuya a Kelvin 2500-6500 (rango de la lib). */
export function tapoTempToKelvin(t: number): number {
    return Math.round(2500 + (t / 1000) * 4000)
}

/** ¿Parece una IP o hostname (para elegir login directo por IP)? */
export function looksLikeHost(value: string): boolean {
    const v = String(value ?? '').trim()
    if (!v) return false
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return true
    if (/^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(v) && v.includes('.')) return true
    return false
}

/** `#rrggbb` válido (igual que en el plugin Tuya). */
function isHexColor(hex: string): boolean {
    return /^#[0-9a-fA-F]{6}$/.test(String(hex ?? '').trim())
}

function maskSecret(secret: string): string {
    if (!secret || secret.length <= 8) return '****'
    return `${secret.slice(0, 2)}****${secret.slice(-2)}`
}

export class TapoPlugin {
    private context: PluginContext
    private deps: TapoDeps

    constructor(context: PluginContext, deps: TapoDeps = {}) {
        this.context = context
        this.deps = deps
    }

    public getManifest() {
        return {
            id: 'tapo',
            name: 'Tapo',
            version: '1.1.0',
            description: 'Controla enchufes y bombillas Tapo en tu red local con tu cuenta Tapo: sin proyecto de desarrollador ni claves',
            i18n: { es: { name: 'Tapo', description: 'Controla enchufes y bombillas Tapo en tu red local con tu cuenta Tapo: sin proyecto de desarrollador ni claves', instructions: 'Para conectar con Tapo (igual que la integración TP-Link de Home Assistant):\n\n1. Apunta tus dispositivos en la app Tapo y anota sus IPs (o usa «Listar dispositivos»).\n2. Pon tu email y contraseña de la app Tapo en los ajustes de este plugin (menú ⋯): valen para todos tus dispositivos.\n3. En cada botón elige el dispositivo (IP o ID) y la acción: alternar, encender, apagar, brillo, color, temperatura o leer estado.\n\nSi falla con credenciales correctas, activa en la app Me → Third-Party Services → Third-Party Compatibility (en versiones antiguas: Tapo Lab) y reintenta. Los dispositivos deben estar en la misma red local que este daemon (si están en otra subred, pon la IP a mano y usa IPs fijas).' }, en: { name: 'Tapo', description: 'Control Tapo plugs and bulbs on your local network with your Tapo account: no developer project or keys', instructions: 'To connect Tapo (same as the Home Assistant TP-Link integration):\n\n1. Set up your devices in the Tapo app and note their IPs (or use “List devices”).\n2. Set your Tapo app email and password in this plugin settings (⋯ menu): they work for all your devices.\n3. On each button pick the device (IP or ID) and the action: toggle, on, off, brightness, color, temperature or read state.\n\nIf it fails with correct credentials, enable Me → Third-Party Services → Third-Party Compatibility in the app (on older versions: Tapo Lab) and retry. Devices must be on the same local network as this daemon (if on another subnet, type the IP manually and use static IPs).' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    email: {
                        type: 'string',
                        title: 'Email de Tapo',
                        description: 'Email de tu cuenta Tapo (el de la app, distingue mayúsculas)',
                        ui: { component: 'input', type: 'text', placeholder: 'Ej. tu@email.com' },
                        i18n: { es: { 'title': 'Email de Tapo', 'description': 'Email de tu cuenta Tapo (el de la app, distingue mayúsculas)', 'placeholder': 'Ej. tu@email.com' }, en: { 'title': 'Tapo email', 'description': 'Your Tapo account email (the app one, case-sensitive)', 'placeholder': 'E.g. you@email.com' } },
                    },
                    password: {
                        type: 'string',
                        title: 'Contraseña de Tapo',
                        description: 'Contraseña de la app Tapo (distingue mayúsculas)',
                        ui: { component: 'input', type: 'password', placeholder: 'Tu contraseña de Tapo' },
                        i18n: { es: { 'title': 'Contraseña de Tapo', 'description': 'Contraseña de la app Tapo (distingue mayúsculas)', 'placeholder': 'Tu contraseña de Tapo' }, en: { 'title': 'Tapo password', 'description': 'Your Tapo app password (case-sensitive)', 'placeholder': 'Your Tapo password' } },
                    },
                },
                required: ['email', 'password'],
            },
            instructions: 'Para conectar con Tapo (igual que la integración TP-Link de Home Assistant), todo desde los ajustes de este plugin (menú ⋯):\n\n1. Apunta tus dispositivos en la app Tapo y anota sus IPs (o usa «Listar dispositivos»).\n2. Pon tu email y contraseña de la app Tapo en los ajustes: valen para todos tus dispositivos.\n3. En cada botón elige el dispositivo (IP o ID) y la acción.',
            actions: [
                {
                    id: 'device',
                    name: 'Dispositivo',
                    description: 'Controla un dispositivo Tapo: encendido, brillo, color o temperatura de blanco',
                    i18n: { es: { name: 'Dispositivo', description: 'Controla un dispositivo Tapo: encendido, brillo, color o temperatura de blanco' }, en: { name: 'Device', description: 'Control a Tapo device: power, brightness, color or white temperature' } },
                    icon: 'Lightbulb',
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [{ name: 'tapoOn', type: 'bool', label: 'Luz Tapo encendida', i18n: { es: { label: 'Luz Tapo encendida' }, en: { label: 'Tapo light on' } } }],
                    states: [
                        { value: 'on', label: 'Encendido', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Apagado', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } },
                    ],
                    optionsFrom: { field: 'deviceIp', sourceAction: 'device-list', cacheMs: 30000, forwardParams: [] },
                    schema: {
                        type: 'object',
                        properties: {
                            deviceIp: {
                                type: 'string',
                                title: 'IP o ID del dispositivo',
                                description: 'IP local del Tapo (recomendado, con IP fija) o ID de la nube (lo pone «Listar dispositivos»). Debe estar en la misma red que el daemon.',
                                examples: ['192.168.1.50'],
                                ui: { component: 'input', type: 'text', placeholder: 'Ej. 192.168.1.50' },
                                i18n: { es: { 'title': 'IP o ID del dispositivo', 'description': 'IP local del Tapo (recomendado, con IP fija) o ID de la nube (lo pone «Listar dispositivos»). Debe estar en la misma red que el daemon.', 'placeholder': 'Ej. 192.168.1.50' }, en: { 'title': 'Device IP or ID', 'description': 'Tapo local IP (recommended, with a static IP) or cloud ID (provided by “List devices”). Must be on the same network as the daemon.', 'placeholder': 'E.g. 192.168.1.50' } },
                            },
                            action: {
                                type: 'string',
                                title: 'Acción',
                                description: 'Qué hacer con el dispositivo',
                                enum: ['toggle', 'on', 'off', 'brightness', 'color', 'temperature', 'white', 'read'],
                                default: 'toggle',
                                ui: {
                                    component: 'chips',
                                    options: [
                                        { value: 'toggle', label: 'Alternar' },
                                        { value: 'on', label: 'Encender' },
                                        { value: 'off', label: 'Apagar' },
                                        { value: 'brightness', label: 'Brillo' },
                                        { value: 'color', label: 'Color' },
                                        { value: 'temperature', label: 'Temperatura' },
                                        { value: 'white', label: 'Blanco (brillo + temp)' },
                                        { value: 'read', label: 'Leer estado' },
                                    ],
                                },
                                i18n: { es: { 'title': 'Acción', 'description': 'Qué hacer con el dispositivo', 'options': { 'toggle': 'Alternar', 'on': 'Encender', 'off': 'Apagar', 'brightness': 'Brillo', 'color': 'Color', 'temperature': 'Temperatura', 'white': 'Blanco (brillo + temp)', 'read': 'Leer estado' } }, en: { 'title': 'Action', 'description': 'What to do with the device', 'options': { 'toggle': 'Toggle', 'on': 'Turn on', 'off': 'Turn off', 'brightness': 'Brightness', 'color': 'Color', 'temperature': 'Temperature', 'white': 'White (brightness + temp)', 'read': 'Read state' } } },
                            },
                            brightness: {
                                type: 'integer',
                                title: 'Brillo',
                                description: 'Brillo en porcentaje 0-100 (0 apaga). Solo con Brillo o Blanco.',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                visibleWhen: { field: 'action', values: ['brightness', 'white'] },
                                i18n: { es: { 'title': 'Brillo', 'description': 'Brillo en porcentaje 0-100 (0 apaga). Solo con Brillo o Blanco.', 'placeholder': '80' }, en: { 'title': 'Brightness', 'description': 'Brightness in percent 0-100 (0 turns off). Brightness or White action only.', 'placeholder': '80' } },
                            },
                            colorHex: {
                                type: 'string',
                                title: 'Color',
                                description: 'Elige el color con muestras, tono y saturación. Equivale a H/S/V. Solo con acción Color.',
                                ui: { component: 'hsl-color' },
                                visibleWhen: { field: 'action', values: ['color'] },
                                i18n: { es: { 'title': 'Color', 'description': 'Elige el color con muestras, tono y saturación. Equivale a H/S/V. Solo con acción Color.', }, en: { 'title': 'Color', 'description': 'Pick the color with swatches, hue and saturation. Same as H/S/V. Color action only.', } },
                            },
                            colorH: {
                                type: 'integer',
                                title: 'Tono (H)',
                                description: 'Tono de color 0-360 (avanzado: se conserva por compatibilidad; el control de color lo sustituye).',
                                minimum: 0,
                                maximum: 360,
                                ui: { component: 'hidden' },
                                visibleWhen: { field: 'action', values: ['color'] },
                                i18n: { es: { 'title': 'Tono (H)', 'description': 'Tono de color 0-360. Solo con acción Color (avanzado: el selector de color lo rellena solo).', 'placeholder': '210' }, en: { 'title': 'Hue (H)', 'description': 'Color hue 0-360. Color action only (advanced: the color picker fills it).', 'placeholder': '210' } },
                            },
                            colorS: {
                                type: 'integer',
                                title: 'Saturación (S)',
                                description: 'Saturación 0-1000 (avanzado: se conserva por compatibilidad; el control de color lo sustituye).',
                                minimum: 0,
                                maximum: 1000,
                                ui: { component: 'hidden' },
                                visibleWhen: { field: 'action', values: ['color'] },
                                i18n: { es: { 'title': 'Saturación (S)', 'description': 'Saturación 0-1000 (por defecto 1000). Solo con acción Color.', 'placeholder': '1000' }, en: { 'title': 'Saturation (S)', 'description': 'Saturation 0-1000 (defaults to 1000). Color action only.', 'placeholder': '1000' } },
                            },
                            colorV: {
                                type: 'integer',
                                title: 'Valor (V)',
                                description: 'Luminosidad del color 0-1000 (avanzado: se conserva por compatibilidad; el control de color lo sustituye).',
                                minimum: 0,
                                maximum: 1000,
                                ui: { component: 'hidden' },
                                visibleWhen: { field: 'action', values: ['color'] },
                                i18n: { es: { 'title': 'Valor (V)', 'description': 'Luminosidad del color 0-1000 (por defecto 1000). Solo con acción Color.', 'placeholder': '1000' }, en: { 'title': 'Value (V)', 'description': 'Color value 0-1000 (defaults to 1000). Color action only.', 'placeholder': '1000' } },
                            },
                            temperature: {
                                type: 'integer',
                                title: 'Temperatura de blanco',
                                description: 'Temperatura de blanco 0-1000 (0 cálido 2700K, 1000 frío 6500K). Solo con Temperatura o Blanco.',
                                minimum: 0,
                                maximum: 1000,
                                ui: { component: 'gradient-slider', gradient: 'linear-gradient(90deg,#ffb45e,#fff3e0,#ffffff,#d8e6ff,#a9c4ff)' },
                                visibleWhen: { field: 'action', values: ['temperature', 'white'] },
                                i18n: { es: { 'title': 'Temperatura de blanco', 'description': 'Temperatura de blanco 0-1000 (0 cálido 2700K, 1000 frío 6500K). Solo con Temperatura o Blanco.', 'placeholder': '500' }, en: { 'title': 'White temperature', 'description': 'White temperature 0-1000 (0 warm 2700K, 1000 cool 6500K). Temperature or White action only.', 'placeholder': '500' } },
                            },
                            childId: {
                                type: 'string',
                                title: 'ID hijo (avanzado)',
                                description: 'Opcional: ID del hijo en regletas P300 o hubs (ver «Listar dispositivos»). Solo con Encender, Apagar, Alternar o Leer.',
                                ui: { component: 'input', type: 'text', placeholder: 'ID del hijo (P300/hub)' },
                                i18n: { es: { 'title': 'ID hijo (avanzado)', 'description': 'Opcional: ID del hijo en regletas P300 o hubs (ver «Listar dispositivos»). Solo con Encender, Apagar, Alternar o Leer.', 'placeholder': 'ID del hijo (P300/hub)' }, en: { 'title': 'Child ID (advanced)', 'description': 'Optional: child ID on P300 strips or hubs (see “List devices”). Turn on, off, toggle or read only.', 'placeholder': 'Child ID (P300/hub)' } },
                            },
                        },
                        required: ['deviceIp'],
                    },
                },
                {
                    id: 'device-list',
                    name: 'Listar dispositivos',
                    description: 'Devuelve los dispositivos Tapo de tu cuenta con su IP local cuando se conoce',
                    i18n: { es: { name: 'Listar dispositivos', description: 'Devuelve los dispositivos Tapo de tu cuenta con su IP local cuando se conoce' }, en: { name: 'List devices', description: 'Return your account Tapo devices with their local IP when known' } },
                    icon: 'List',
                    timeoutMs: 30000,
                    schema: {
                        type: 'object',
                        properties: {},
                        required: [],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('device', this.executeDeviceAction.bind(this))
        handlers.set('device-list', this.executeDeviceListAction.bind(this))
        return handlers
    }

    // ------------------------------------------------------------------
    // Credenciales y transporte.
    // ------------------------------------------------------------------

    private setting(key: string): string | null {
        try {
            const v = this.context.getSetting?.(key)
            return typeof v === 'string' && v.length > 0 ? v : null
        } catch {
            return null
        }
    }

    private requireCreds(params: any): { email: string; password: string } {
        const email = String(params?.email ?? this.setting('email') ?? '').trim()
        const password = String(params?.password ?? this.setting('password') ?? '')
        if (!email || !password) {
            throw new Error('Falta el email o la contraseña de Tapo: ponlos en los ajustes del plugin (⋯), son los de la app Tapo')
        }
        return { email, password }
    }

    private async realCloudLogin(email: string, password: string): Promise<TapoCloud> {
        if (this.deps.cloudLogin) return this.deps.cloudLogin(email, password)
        try {
            const mod = await import('tp-link-tapo-connect')
            return await mod.cloudLogin(email, password)
        } catch (error) {
            throw this.toConnectionError(error, 'login en la nube de Tapo')
        }
    }

    /**
     * Login local con diagnóstico KLAP (igual que HA/python-kasa: KLAP
     * clásico primero, legacy después). La lib traga el motivo del fallo
     * KLAP en un `console.warn` y el legacy falla con 1003 («Device
     * supports KLAP protocol»): se captura ese aviso para decirle al
     * usuario SI falló el handshake (red/IP) o la auth (creds/compat).
     * Best-effort: si no hay aviso, se mapea el error final tal cual.
     */
    private async loginWithKlapDiagnostics(login: () => Promise<TapoDeviceHandle>, label: string): Promise<TapoDeviceHandle> {
        const warned: string[] = []
        const origWarn = console.warn
        console.warn = (...args: any[]) => {
            try { warned.push(args.map((a) => String(a)).join(' ')) } catch { /* noop */ }
        }
        try {
            return await login()
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error)
            if (/KLAP protocol - Legacy login not supported|error_code.*1003|1003/i.test(msg)) {
                throw this.toKlapError(warned.join('\n'), label)
            }
            throw this.toConnectionError(error, label)
        } finally {
            console.warn = origWarn
        }
    }

    /** Error accionable cuando el KLAP clásico falla y el legacy es rechazado (firmware nuevo). */
    private toKlapError(klapWarn: string, label: string): Error {
        const w = String(klapWarn ?? '')
        const badCreds = /email or password incorrect/i.test(w)
        const noKlap = /Klap protocol not supported|404/i.test(w)
        const handshakeNet = /handshake[12] failed/i.test(w)
        const cause = badCreds
            ? 'el dispositivo rechazó el email/contraseña en el handshake KLAP'
            : noKlap
                ? 'el dispositivo no ofrece KLAP clásico en esta IP'
                : handshakeNet
                    ? `el handshake KLAP no completó (red o IP): ${w.slice(0, 140)}`
                    : 'el handshake KLAP clásico falló y el modo legacy está desactivado en el dispositivo'
        return new Error(
            `Tapo exige KLAP moderno en ${label} y falló el login local (${cause}). ` +
            `Pasos (igual que la integración de Home Assistant): ` +
            `1) usa la IP local del dispositivo (no el ID de nube) con IP fija y en la misma red que el daemon; ` +
            `2) confirma que email/contraseña son EXACTAMENTE los de la app Tapo (distinguen mayúsculas); ` +
            `3) en la app Tapo activa Me → Third-Party Services → Third-Party Compatibility (en versiones antiguas: Tapo Lab), espera ~1 min y reintenta; ` +
            `4) si tu firmware usa cifrado TPAP (modelos/firmwares muy nuevos), ni siquiera Home Assistant lo soporta aún: no actualices el firmware o controla desde la app.`,
        )
    }

    private async connectDevice(email: string, password: string, target: string): Promise<TapoDeviceHandle> {
        if (looksLikeHost(target)) {
            const label = `conectar con ${target.trim()}`
            if (this.deps.loginByIp) {
                const loginByIp = this.deps.loginByIp
                return this.loginWithKlapDiagnostics(() => loginByIp(email, password, target.trim()), label)
            }
            const mod = await import('tp-link-tapo-connect')
            return this.loginWithKlapDiagnostics(() => mod.loginDeviceByIp(email, password, target.trim()), label)
        }
        // ID de la nube: resolver vía listado (como `try_connect_all` de HA).
        const id = target.trim()
        const label = `conectar con ${id}`
        const cloud = await this.realCloudLogin(email, password)
        let devices: any[] = []
        try {
            devices = await cloud.listDevices()
        } catch (error) {
            throw this.toConnectionError(error, 'listar dispositivos Tapo')
        }
        const found = devices.find((d: any) => String(d?.deviceId ?? '') === id)
        if (!found) throw new Error(`Dispositivo "${id}" no encontrado en tu cuenta Tapo (míralo con "Listar dispositivos")`)
        if (this.deps.loginDevice) {
            const loginDevice = this.deps.loginDevice
            return this.loginWithKlapDiagnostics(() => loginDevice(email, password, found), label)
        }
        const mod = await import('tp-link-tapo-connect')
        return this.loginWithKlapDiagnostics(() => mod.loginDevice(email, password, found), label)
    }

    private toConnectionError(error: any, label: string): Error {
        const msg = error instanceof Error ? error.message : String(error)
        if (error instanceof Error && error.name === 'AbortError') {
            return new Error(`Tiempo de espera agotado contactando con Tapo (${label})`)
        }
        if (/invalid|auth|credential|password|login|unauthori[sz]ed|forbidden|token/i.test(msg)) {
            return new Error(
                `Tapo no aceptó las credenciales (${label}): revisa email/contraseña (distinguen mayúsculas) y activa en la app Me → Third-Party Services → Third-Party Compatibility. Detalle: ${msg.slice(0, 160)}`,
            )
        }
        if (/ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|fetch failed|network/i.test(msg)) {
            return new Error(
                `No se pudo contactar con el dispositivo Tapo (${label}): debe estar en la misma red local que el daemon y con IP fija. Detalle: ${msg.slice(0, 160)}`,
            )
        }
        return new Error(`Tapo devolvió un error en ${label}: ${msg.slice(0, 200)}`)
    }

    // ------------------------------------------------------------------
    // Acciones.
    // ------------------------------------------------------------------

    private async executeDeviceAction(params: any, _context: any): Promise<any> {
        const { email, password } = this.requireCreds(params)
        const target = String(params?.deviceIp ?? params?.deviceId ?? '').trim()
        if (!target) throw new Error('La IP o ID del dispositivo (deviceIp) es obligatoria (mírala con "Listar dispositivos")')
        const action: string = params?.action ?? 'toggle'
        const valid = ['toggle', 'on', 'off', 'brightness', 'color', 'temperature', 'white', 'read']
        if (!valid.includes(action)) {
            throw new Error(`Acción no válida: "${action}". Usa ${valid.join(', ')}.`)
        }
        const childId = String(params?.childId ?? '').trim() || undefined
        if (childId && !['toggle', 'on', 'off', 'read'].includes(action)) {
            throw new Error('El ID hijo (childId) solo vale con Encender, Apagar, Alternar o Leer')
        }
        this.context.log('info', `Tapo: ${maskSecret(target)} -> ${action}`)

        let device: TapoDeviceHandle
        try {
            device = await this.connectDevice(email, password, target)
        } catch (error) {
            if (error instanceof Error) throw error
            throw this.toConnectionError(error, 'conectar')
        }

        const readOn = async (): Promise<boolean | null> => {
            try {
                if (childId) {
                    const kids = await device.getChildDevicesInfo()
                    const kid = (Array.isArray(kids) ? kids : []).find(
                        (k: any) => String(k?.device_id ?? k?.deviceId ?? '') === childId,
                    )
                    if (!kid) return null
                    if (typeof kid.device_on === 'boolean') return kid.device_on
                    return null
                }
                const info = await device.getDeviceInfo()
                if (info && typeof info.device_on === 'boolean') return info.device_on
                return null
            } catch (error) {
                throw this.toConnectionError(error, 'leer estado')
            }
        }

        const run = async (fn: () => Promise<unknown>, label: string): Promise<void> => {
            try {
                await fn()
            } catch (error) {
                throw this.toConnectionError(error, label)
            }
        }

        if (action === 'read') {
            const on = await readOn()
            return {
                success: true, action: 'read', deviceIp: target, ...(childId ? { childId } : {}),
                state: on === null ? 'unknown' : on ? 'on' : 'off', on,
            }
        }

        if (action === 'on' || action === 'off') {
            const value = action === 'on'
            if (value) await run(() => device.turnOn(childId), 'encender')
            else await run(() => device.turnOff(childId), 'apagar')
            return { success: true, action, deviceIp: target, ...(childId ? { childId } : {}), state: value ? 'on' : 'off' }
        }

        if (action === 'toggle') {
            const value = !(await readOn() === true)
            if (value) await run(() => device.turnOn(childId), 'encender')
            else await run(() => device.turnOff(childId), 'apagar')
            return { success: true, action, deviceIp: target, ...(childId ? { childId } : {}), state: value ? 'on' : 'off' }
        }

        if (action === 'brightness' || action === 'white') {
            const raw = params?.brightness
            const pct = raw === undefined || raw === '' ? null : Number(raw)
            if (pct === null || !Number.isInteger(pct) || pct < 0 || pct > 100) {
                throw new Error(`Brillo no válido: "${params?.brightness}". Debe ser un entero entre 0 y 100`)
            }
            if (pct === 0) {
                await run(() => device.turnOff(childId), 'apagar')
                return { success: true, action, deviceIp: target, state: 'off', brightness: 0 }
            }
            await run(() => device.turnOn(childId), 'encender')
            await run(() => device.setBrightness(pct), 'ajustar brillo')
            if (action === 'white') {
                const tRaw = params?.temperature
                const tVal = tRaw === undefined || tRaw === '' ? null : Number(tRaw)
                if (tVal === null || !Number.isInteger(tVal) || tVal < 0 || tVal > 1000) {
                    throw new Error(`Temperatura no válida: "${params?.temperature}". Debe ser un entero entre 0 y 1000`)
                }
                const kelvin = tapoTempToKelvin(tVal)
                await run(() => device.setColour(`${kelvin}k`), 'ajustar temperatura')
                return { success: true, action, deviceIp: target, state: 'on', brightness: pct, temperature: tVal, kelvin }
            }
            return { success: true, action, deviceIp: target, state: 'on', brightness: pct }
        }

        if (action === 'color') {
            const hexRaw = typeof params?.colorHex === 'string' ? params.colorHex.trim() : ''
            if (hexRaw !== '' && !isHexColor(hexRaw)) {
                throw new Error(`Color no válido: "${params?.colorHex}". Usa formato #rrggbb (ej. #ff8800)`)
            }
            let hsl: { h: number; s: number; v: number } | null = null
            if (hexRaw === '') {
                const hRaw = params?.colorH
                const h = hRaw === undefined || hRaw === '' ? null : Number(hRaw)
                if (h === null || !Number.isInteger(h) || h < 0 || h > 360) {
                    throw new Error(`Tono no válido: "${params?.colorH}". Debe ser un entero entre 0 y 360 (o elige un color en el selector)`)
                }
                const s = params?.colorS === undefined || params?.colorS === '' ? 1000 : Number(params.colorS)
                const v = params?.colorV === undefined || params?.colorV === '' ? 1000 : Number(params.colorV)
                for (const [k, val] of [['colorS', s], ['colorV', v]] as const) {
                    if (!Number.isInteger(val) || val < 0 || val > 1000) {
                        throw new Error(`Componente no válido (${k}): debe ser un entero entre 0 y 1000`)
                    }
                }
                hsl = { h, s, v }
            }
            await run(() => device.turnOn(childId), 'encender')
            if (hexRaw !== '') {
                await run(() => device.setColour(hexRaw), 'cambiar color')
                return { success: true, action, deviceIp: target, state: 'on', colorHex: hexRaw }
            }
            await run(() => device.setHSL(hsl!.h, Math.round(hsl!.s / 10), Math.round(hsl!.v / 10)), 'cambiar color')
            return { success: true, action, deviceIp: target, state: 'on', h: hsl!.h, s: hsl!.s, v: hsl!.v }
        }

        // action === 'temperature'
        const tRaw = params?.temperature
        const tVal = tRaw === undefined || tRaw === '' ? null : Number(tRaw)
        if (tVal === null || !Number.isInteger(tVal) || tVal < 0 || tVal > 1000) {
            throw new Error(`Temperatura no válida: "${params?.temperature}". Debe ser un entero entre 0 y 1000`)
        }
        const kelvin = tapoTempToKelvin(tVal)
        await run(() => device.turnOn(childId), 'encender')
        await run(() => device.setColour(`${kelvin}k`), 'ajustar temperatura')
        return { success: true, action, deviceIp: target, state: 'on', temperature: tVal, kelvin }
    }

    private async executeDeviceListAction(params: any, _context: any): Promise<any> {
        const { email, password } = this.requireCreds(params)
        this.context.log('info', `Tapo: listar dispositivos (${maskSecret(email)})`)
        const cloud = await this.realCloudLogin(email, password)
        let devices: any[] = []
        try {
            try {
                devices = await cloud.listDevices()
            } catch {
                // Fallback por tipo (algunas cuentas solo responden al filtro).
                const seen = new Map<string, any>()
                for (const t of KNOWN_DEVICE_TYPES) {
                    try {
                        const list = await cloud.listDevicesByType(t)
                        for (const d of Array.isArray(list) ? list : []) {
                            const id = String(d?.deviceId ?? '').trim()
                            if (id && !seen.has(id)) seen.set(id, d)
                        }
                    } catch { /* un tipo puede no existir en la cuenta */ }
                }
                devices = [...seen.values()]
            }
        } catch (error) {
            throw this.toConnectionError(error, 'listar dispositivos')
        }
        const options = (Array.isArray(devices) ? devices : [])
            .map((d: any) => {
                const id = String(d?.deviceId ?? '').trim()
                if (!id) return null
                const ip = typeof d?.ip === 'string' && d.ip.trim() ? d.ip.trim() : null
                const name = typeof d?.alias === 'string' && d.alias.trim()
                    ? d.alias.trim()
                    : typeof d?.deviceName === 'string' && d.deviceName.trim() ? d.deviceName.trim() : id
                const model = typeof d?.deviceModel === 'string' ? d.deviceModel : null
                const label = name !== id ? `${name} (${ip ?? id})` : (ip ?? id)
                return {
                    value: ip ?? id,
                    label: model ? `${label} [${model}]` : label,
                    deviceId: id,
                    ip,
                    model,
                    deviceType: typeof d?.deviceType === 'string' ? d.deviceType : null,
                }
            })
            .filter(Boolean)
            .sort((a: any, b: any) => String(a.value).localeCompare(String(b.value)))
        this.context.log('info', `Tapo: ${options.length} dispositivos en la cuenta`)
        return { success: true, count: options.length, options, action: 'device-list' }
    }

    public dispose(): void {
        // Sin recursos que liberar (sesión por llamada, credenciales en ajustes).
    }
}
