/**
 * Native Tuya Plugin (Device Sharing, como la integración oficial de HA)
 * Login con QR escaneado desde la app Tuya Smart / Smart Life: sin proyecto
 * en iot.tuya.com, sin Access ID/Secret.
 *
 * Flujo: `login-qr` pide un token QR al gateway (`apigw.iotbing.com`) y la
 * web lo pinta (componente `tuya-login`); se escanea con la app y
 * `login-confirm` recoge y guarda el access_token. A partir de ahí los
 * comandos van a la API móvil (`endpoint` por usuario) con el esquema del
 * SDK oficial (cabeceras X-*, params/body cifrados AES-GCM, firma HMAC),
 * portado de `tuya-device-sharing-sdk` (MIT).
 *
 * Sin MQTT (push en vivo): las teclas leen estado bajo demanda (polling del
 * dynamic como el resto de integraciones). Sin dependencias nuevas.
 */

import { createHash, createHmac, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto'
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

/** Estado de vinculación leído SOLO de ajustes guardados (sin red). */
export type TuyaLinkStatus = 'linked' | 'needs-auth'

export function getTuyaLinkStatus(values: Record<string, any> | null | undefined): { linked: boolean; uid: string | null; status: TuyaLinkStatus } {
    const v = values ?? {}
    const accessToken = typeof v.accessToken === 'string' ? v.accessToken.trim() : ''
    const refreshToken = typeof v.refreshToken === 'string' ? v.refreshToken.trim() : ''
    const endpoint = typeof v.endpoint === 'string' ? v.endpoint.trim() : ''
    const linked = accessToken.length > 0 && refreshToken.length > 0 && endpoint.length > 0
    const uid = typeof v.uid === 'string' && v.uid.trim() ? v.uid.trim() : null
    return { linked, uid, status: linked ? 'linked' : 'needs-auth' }
}

/** Gateway público de login compartido (igual que `tuya_sharing.user.LoginControl`). */
const SHARE_GATEWAY = 'https://apigw.iotbing.com'
/**
 * Client ID público de la integración oficial de Home Assistant (const.py de
 * HA: `TUYA_CLIENT_ID = "HA_3y9q4ak7g4ephrvke"`, schema `haauthorize`).
 * Es el que Tuya emite para el login por QR compartido; se puede cambiar en
 * los ajustes avanzados si Tuya te emite uno propio.
 */
const DEFAULT_CLIENT_ID = 'HA_3y9q4ak7g4ephrvke'
const DEFAULT_SCHEMA = 'haauthorize'

function maskSecret(secret: string): string {
    if (!secret || secret.length <= 8) return '****'
    return `${secret.slice(0, 4)}****${secret.slice(-4)}`
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        return await fetch(url, { ...init, signal: controller.signal })
    } finally {
        clearTimeout(timer)
    }
}

// ---------------------------------------------------------------------------
// Cifrado/firma del SDK de Device Sharing (tuya_sharing/customerapi.py).
// ---------------------------------------------------------------------------

const NONCE_ALPHABET = 'ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678'

function randomNonce(len: number): string {
    let out = ''
    for (let i = 0; i < len; i++) out += NONCE_ALPHABET[Math.floor(Math.random() * NONCE_ALPHABET.length)]
    return out
}

/** md5(rid + refresh_token) en hex (hash_key del SDK). */
function hashKeyOf(rid: string, refreshToken: string): string {
    return createHash('md5').update(`${rid}${refreshToken}`, 'utf8').digest('hex')
}

/** secret AES-128 (16 chars hex) derivado por HMAC-SHA256 con el rid. */
function secretOf(rid: string, hashKey: string): string {
    return createHmac('sha256', rid).update(hashKey, 'utf8').digest('hex').slice(0, 16)
}

/** compact JSON como `_form_to_json` del SDK (sin espacios). */
function compactJson(value: unknown): string {
    return JSON.stringify(value)
}

/** Cifra y devuelve `base64(nonce)+base64(cipher)` (igual que el SDK). */
function aesGcmEncrypt(raw: string, secret: string): string {
    const nonce = randomNonce(12)
    const cipher = createCipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), Buffer.from(nonce, 'utf8'))
    const enc = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final(), cipher.getAuthTag()])
    return Buffer.from(nonce, 'utf8').toString('base64') + enc.toString('base64')
}

/** Descifra el `result` cifrado de la API móvil. */
function aesGcmDecrypt(payload: string, secret: string): string {
    const raw = Buffer.from(payload, 'base64')
    const nonce = raw.subarray(0, 12)
    const data = raw.subarray(12)
    const tag = data.subarray(data.length - 16)
    const decipher = createDecipheriv('aes-128-gcm', Buffer.from(secret, 'utf8'), nonce)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8')
}

function restfulSign(hashKey: string, queryEnc: string, bodyEnc: string, headers: Record<string, string>): string {
    const parts: string[] = []
    for (const k of ['X-appKey', 'X-requestId', 'X-sid', 'X-time', 'X-token']) {
        const v = headers[k] ?? ''
        if (v !== '') parts.push(`${k}=${v}`)
    }
    let str = parts.join('||')
    if (queryEnc) str += queryEnc
    if (bodyEnc) str += bodyEnc
    return createHmac('sha256', hashKey).update(str, 'utf8').digest('hex')
}

interface SharingTokens {
    accessToken: string
    refreshToken: string
    uid: string
    endpoint: string
    terminalId: string
    /** ms epoch de caducidad (t + expire_time). */
    expireAt: number
}

/** Convierte `#rrggbb` a HSV Tuya (h 0-360, s/v 0-1000). Null si no es hex válido. */
function hexToTuyaHsv(hex: string): { h: number; s: number; v: number } | null {
    const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex ?? '').trim())
    if (!m) return null
    const r = parseInt(m[1].slice(0, 2), 16) / 255
    const g = parseInt(m[1].slice(2, 4), 16) / 255
    const b = parseInt(m[1].slice(4, 6), 16) / 255
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const d = max - min
    let h = 0
    if (d !== 0) {
        if (max === r) h = 60 * (((g - b) / d) % 6)
        else if (max === g) h = 60 * ((b - r) / d + 2)
        else h = 60 * ((r - g) / d + 4)
        if (h < 0) h += 360
    }
    const s = max === 0 ? 0 : (d / max) * 1000
    const v = max * 1000
    return { h: Math.round(h), s: Math.round(s), v: Math.round(v) }
}

export class TuyaPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'tuya',
            name: 'Tuya',
            version: '1.3.0',
            description: 'Controla luces y dispositivos Tuya con login por QR: escanea con la app y listo, sin proyecto de desarrollador',
            i18n: { es: { name: 'Tuya', description: 'Controla luces y dispositivos Tuya con login por QR: escanea con la app y listo, sin proyecto de desarrollador', instructions: 'Para conectar con Tuya (igual que la integración oficial de Home Assistant):\n\n1. Abre la app Tuya Smart / Smart Life → Ajustes → Cuenta y seguridad y copia tu Código de usuario (user code).\n2. Pégalo en el ajuste «Código de usuario» del plugin (menú ⋯).\n3. Pulsa «Generar QR» y escanéalo con la app.\n4. Pulsa «Ya lo escaneé»: el plugin guarda la sesión y ya puedes usar «Dispositivo» y «Listar dispositivos».' }, en: { name: 'Tuya', description: 'Control Tuya lights and devices with QR login: scan with the app and done, no developer project', instructions: 'To connect to Tuya (same as the official Home Assistant integration):\n\n1. Open the Tuya Smart / Smart Life app → Settings → Account and Security and copy your User Code.\n2. Paste it in the plugin “User code” setting (⋯ menu).\n3. Press “Generate QR” and scan it with the app.\n4. Press “I scanned it”: the plugin stores the session and you can use “Device” and “List devices”.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['http', 'network'],
            // Vinculación QR desde el diálogo de ajustes (como el OAuth de
            // Discord): el diálogo muestra la sección propia de Tuya cuando
            // ve oauth.provider === 'tuya' (ver PluginSettingsDialog).
            oauth: {
                provider: 'tuya',
                method: 'qr',
                notes: 'Escanea el QR con la app Tuya Smart / Smart Life para vincular tu hogar. Sin proyectos de desarrollador ni claves: solo tu código de usuario y un escaneo.',
            },
            settingsSchema: {
                type: 'object',
                properties: {
                    userCode: {
                        type: 'string',
                        title: 'Código de usuario',
                        description: 'Código de usuario de la app (Ajustes → Cuenta y seguridad → Código de usuario). Distingue mayúsculas.',
                        ui: { component: 'input', type: 'text', placeholder: 'Ej. eu1621...' },
                        i18n: { es: { 'title': 'Código de usuario', 'description': 'Código de usuario de la app (Ajustes → Cuenta y seguridad → Código de usuario). Distingue mayúsculas.', 'placeholder': 'Ej. eu1621...' }, en: { 'title': 'User code', 'description': 'App user code (Settings → Account and Security → User Code). Case-sensitive.', 'placeholder': 'E.g. eu1621...' } },
                    },
                    clientId: {
                        type: 'string',
                        title: 'Client ID (avanzado)',
                        description: 'Opcional: usa el Client ID público de Home Assistant salvo que Tuya te haya emitido uno propio.',
                        ui: { component: 'input', type: 'text', placeholder: 'Por defecto el de Home Assistant' },
                        i18n: { es: { 'title': 'Client ID (avanzado)', 'description': 'Opcional: usa el Client ID público de Home Assistant salvo que Tuya te haya emitido uno propio.', 'placeholder': 'Por defecto el de Home Assistant' }, en: { 'title': 'Client ID (advanced)', 'description': 'Optional: uses the public Home Assistant Client ID unless Tuya issued you your own.', 'placeholder': 'Home Assistant one by default' } },
                    },
                    schema: {
                        type: 'string',
                        title: 'Schema (avanzado)',
                        description: 'Opcional: schema de autorización QR. No lo toques salvo que uses tu propio Client ID.',
                        ui: { component: 'input', type: 'text', placeholder: 'Ej. haauthorize' },
                        i18n: { es: { 'title': 'Schema (avanzado)', 'description': 'Opcional: schema de autorización QR. No lo toques salvo que uses tu propio Client ID.', 'placeholder': 'Ej. haauthorize' }, en: { 'title': 'Schema (advanced)', 'description': 'Optional: QR authorization schema. Leave it unless you use your own Client ID.', 'placeholder': 'E.g. haauthorize' } },
                    },
                },
                required: ['userCode'],
            },
            instructions: 'Para conectar con Tuya (igual que la integración oficial de Home Assistant), todo desde el diálogo de ajustes de este plugin (menú ⋯):\n\n1. Abre la app Tuya Smart / Smart Life → Ajustes → Cuenta y seguridad y copia tu Código de usuario (user code).\n2. Pégalo en el ajuste «Código de usuario» y guarda.\n3. Pulsa «Generar QR» y escanéalo con la app.\n4. Pulsa «Ya lo escaneé»: el plugin guarda la sesión y ya puedes usar «Dispositivo» y «Listar dispositivos».',
            actions: [
                {
                    id: 'login-qr',
                    name: 'Generar QR de vinculación',
                    description: 'Genera el QR de vinculación (lo usa el diálogo de ajustes: no hace falta como botón)',
                    i18n: { es: { name: 'Generar QR de vinculación', description: 'Genera el QR de vinculación (lo usa el diálogo de ajustes: no hace falta como botón)' }, en: { name: 'Generate linking QR', description: 'Generate the linking QR (used by the settings dialog: not needed as a button)' } },
                    icon: 'QrCode',
                    hidden: true,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            userCode: {
                                type: 'string',
                                title: 'Código de usuario',
                                description: 'El de la app (Ajustes → Cuenta y seguridad). Si está en los ajustes del plugin no hace falta repetirlo.',
                                ui: { component: 'input', type: 'text', placeholder: 'Ej. eu1621...' },
                                i18n: { es: { 'title': 'Código de usuario', 'description': 'El de la app (Ajustes → Cuenta y seguridad). Si está en los ajustes del plugin no hace falta repetirlo.', 'placeholder': 'Ej. eu1621...' }, en: { 'title': 'User code', 'description': 'The one from the app (Settings → Account and Security). Skip it if already in the plugin settings.', 'placeholder': 'E.g. eu1621...' } },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'login-confirm',
                    name: 'Confirmar vinculación',
                    description: 'Confirma el QR ya escaneado y guarda la sesión (lo usa el diálogo de ajustes)',
                    i18n: { es: { name: 'Confirmar vinculación', description: 'Confirma el QR ya escaneado y guarda la sesión (lo usa el diálogo de ajustes)' }, en: { name: 'Confirm linking', description: 'Confirm the scanned QR and store the session (used by the settings dialog)' } },
                    icon: 'Check',
                    hidden: true,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            userCode: {
                                type: 'string',
                                title: 'Código de usuario',
                                description: 'El de la app. Si está en los ajustes del plugin no hace falta repetirlo.',
                                ui: { component: 'input', type: 'text', placeholder: 'Ej. eu1621...' },
                                i18n: { es: { 'title': 'Código de usuario', 'description': 'El de la app. Si está en los ajustes del plugin no hace falta repetirlo.', 'placeholder': 'Ej. eu1621...' }, en: { 'title': 'User code', 'description': 'The one from the app. Skip it if already in the plugin settings.', 'placeholder': 'E.g. eu1621...' } },
                            },
                            qrToken: {
                                type: 'string',
                                title: 'Token del QR',
                                description: 'El devuelto por «Vincular con QR» (el botón de vinculación lo pasa solo)',
                                ui: { component: 'input', type: 'text', placeholder: 'Token del QR generado' },
                                i18n: { es: { 'title': 'Token del QR', 'description': 'El devuelto por «Vincular con QR» (el botón de vinculación lo pasa solo)', 'placeholder': 'Token del QR generado' }, en: { 'title': 'QR token', 'description': 'The one returned by “Link with QR” (the linking button passes it automatically)', 'placeholder': 'Generated QR token' } },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'login-unlink',
                    name: 'Desvincular',
                    description: 'Cierra la sesión de Tuya en este daemon y borra los tokens guardados (lo usa el diálogo de ajustes)',
                    i18n: { es: { name: 'Desvincular', description: 'Cierra la sesión de Tuya en este daemon y borra los tokens guardados (lo usa el diálogo de ajustes)' }, en: { name: 'Unlink', description: 'Sign out of Tuya on this daemon and delete the stored tokens (used by the settings dialog)' } },
                    icon: 'LogOut',
                    hidden: true,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {},
                        required: [],
                    },
                },
                {
                    id: 'device',
                    name: 'Dispositivo',
                    description: 'Controla un dispositivo Tuya: encendido, brillo, color o temperatura de blanco',
                    i18n: { es: { name: 'Dispositivo', description: 'Controla un dispositivo Tuya: encendido, brillo, color o temperatura de blanco' }, en: { name: 'Device', description: 'Control a Tuya device: power, brightness, color or white temperature' } },
                    icon: 'Lightbulb',
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    variables: [{ name: 'tuyaOn', type: 'bool', label: 'Luz Tuya encendida', i18n: { es: { label: 'Luz Tuya encendida' }, en: { label: 'Tuya light on' } } }],
                    states: [
                        { value: 'on', label: 'Encendido', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Apagado', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } },
                    ],
                    optionsFrom: { field: 'deviceId', sourceAction: 'device-list', cacheMs: 30000, forwardParams: [] },
                    schema: {
                        type: 'object',
                        properties: {
                            deviceId: {
                                type: 'string',
                                title: 'ID de dispositivo',
                                description: 'ID del dispositivo (búscalo con «Listar dispositivos»). La sesión sale de la vinculación QR.',
                                examples: ['vdevo123...'],
                                ui: { component: 'input', type: 'text', placeholder: 'Ej. vdevo123...' },
                                i18n: { es: { 'title': 'ID de dispositivo', 'description': 'ID del dispositivo (búscalo con «Listar dispositivos»). La sesión sale de la vinculación QR.', 'placeholder': 'Ej. vdevo123...' }, en: { 'title': 'Device ID', 'description': 'Device ID (find it with “List devices”). The session comes from the QR linking.', 'placeholder': 'E.g. vdevo123...' } },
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
                                i18n: { es: { 'title': 'Color', 'description': 'Elige el color con muestras, tono y saturación. Equivale a H/S/V. Solo con acción Color.' }, en: { 'title': 'Color', 'description': 'Pick the color with swatches, hue and saturation. Same as H/S/V. Color action only.' } },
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
                                description: 'Temperatura de blanco 0-1000 (frío-cálido según modelo). Solo con Temperatura o Blanco.',
                                minimum: 0,
                                maximum: 1000,
                                ui: { component: 'gradient-slider', gradient: 'linear-gradient(90deg,#ffb45e,#fff3e0,#ffffff,#d8e6ff,#a9c4ff)' },
                                visibleWhen: { field: 'action', values: ['temperature', 'white'] },
                                i18n: { es: { 'title': 'Temperatura de blanco', 'description': 'Temperatura de blanco 0-1000 (frío-cálido según modelo). Solo con Temperatura o Blanco.', 'placeholder': '500' }, en: { 'title': 'White temperature', 'description': 'White temperature 0-1000 (cool-warm depends on the model). Temperature or White action only.', 'placeholder': '500' } },
                            },
                        },
                        required: ['deviceId'],
                    },
                },
                {
                    id: 'device-list',
                    name: 'Listar dispositivos',
                    description: 'Devuelve los dispositivos de tus hogares Tuya con su estado en línea',
                    i18n: { es: { name: 'Listar dispositivos', description: 'Devuelve los dispositivos de tus hogares Tuya con su estado en línea' }, en: { name: 'List devices', description: 'Return your Tuya home devices with their online state' } },
                    icon: 'List',
                    timeoutMs: REQUEST_TIMEOUT_MS,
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
        handlers.set('login-qr', this.executeLoginQrAction.bind(this))
        handlers.set('login-confirm', this.executeLoginConfirmAction.bind(this))
        handlers.set('login-unlink', this.executeLoginUnlinkAction.bind(this))
        handlers.set('device', this.executeDeviceAction.bind(this))
        handlers.set('device-list', this.executeDeviceListAction.bind(this))
        return handlers
    }

    // ------------------------------------------------------------------
    // Ajustes y sesión.
    // ------------------------------------------------------------------

    private setting(key: string): string | null {
        try {
            const v = this.context.getSetting?.(key)
            return typeof v === 'string' && v.length > 0 ? v : null
        } catch {
            return null
        }
    }

    private saveSetting(key: string, value: string): void {
        try { this.context.setSetting?.(key, value) } catch { /* mejor esfuerzo */ }
    }

    private clearSetting(key: string): void {
        try { this.context.deleteSetting?.(key) } catch { /* mejor esfuerzo */ }
    }

    private gateway(): string {
        const override = (process.env.TUYA_API_BASE ?? '').trim().replace(/\/+$/, '')
        if (override) return override
        return SHARE_GATEWAY
    }

    private clientId(): string {
        return (this.setting('clientId') ?? '').trim() || DEFAULT_CLIENT_ID
    }

    private schema(): string {
        return (this.setting('schema') ?? '').trim() || DEFAULT_SCHEMA
    }

    private requireUserCode(params: any): string {
        const code = String(params?.userCode ?? this.setting('userCode') ?? '').trim()
        if (!code) {
            throw new Error('Falta el código de usuario: cópialo de la app (Ajustes → Cuenta y seguridad → Código de usuario) y ponlo en los ajustes del plugin (⋯) o en userCode')
        }
        return code
    }

    private storedTokens(): SharingTokens | null {
        const accessToken = this.setting('accessToken')
        const refreshToken = this.setting('refreshToken')
        const endpoint = this.setting('endpoint')
        if (!accessToken || !refreshToken || !endpoint) return null
        return {
            accessToken,
            refreshToken,
            uid: this.setting('uid') ?? '',
            endpoint,
            terminalId: this.setting('terminalId') ?? '',
            expireAt: Number(this.setting('tokenExpireAt') ?? '0') || 0,
        }
    }

    private storeTokens(t: SharingTokens): void {
        this.saveSetting('accessToken', t.accessToken)
        this.saveSetting('refreshToken', t.refreshToken)
        this.saveSetting('uid', t.uid)
        this.saveSetting('endpoint', t.endpoint)
        this.saveSetting('terminalId', t.terminalId)
        this.saveSetting('tokenExpireAt', String(t.expireAt))
    }

    private clearTokens(): void {
        for (const k of ['accessToken', 'refreshToken', 'uid', 'endpoint', 'terminalId', 'tokenExpireAt']) {
            this.clearSetting(k)
        }
    }

    // ------------------------------------------------------------------
    // Cliente de la API móvil compartida (port de CustomerApi).
    // ------------------------------------------------------------------

    private async plainGet(url: string, label: string): Promise<any> {
        let response: Response
        try {
            response = await fetchWithTimeout(url, { method: 'GET' })
        } catch (error) {
            throw this.toConnectionError(error)
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`Tuya devolvió el error ${response.status} en ${label}${detail ? `: ${detail}` : ''}`)
        }
        return response.json().catch(() => null)
    }

    private async plainPost(url: string, label: string): Promise<any> {
        let response: Response
        try {
            response = await fetchWithTimeout(url, { method: 'POST' })
        } catch (error) {
            throw this.toConnectionError(error)
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`Tuya devolvió el error ${response.status} en ${label}${detail ? `: ${detail}` : ''}`)
        }
        return response.json().catch(() => null)
    }

    /**
     * Petición firmada+cifrada a la API móvil (igual que CustomerApi.__request).
     * Refresca el token si caduca en <60s y persiste los nuevos (listener).
     */
    private async sharingRequest(
        method: 'GET' | 'POST' | 'PUT' | 'DELETE',
        path: string,
        tokens: SharingTokens,
        opts: { params?: Record<string, any>; body?: Record<string, any> } = {},
    ): Promise<any> {
        const fresh = await this.ensureFreshToken(tokens)
        const rid = randomUUID()
        const sid = ''
        const hashKey = hashKeyOf(rid, fresh.refreshToken)
        const secret = secretOf(rid, hashKey)
        const t = Date.now().toString()

        let queryEnc = ''
        let params: Record<string, string> | undefined
        if (opts.params && Object.keys(opts.params).length > 0) {
            queryEnc = aesGcmEncrypt(compactJson(opts.params), secret)
            params = { encdata: queryEnc }
        }
        let bodyEnc = ''
        let body: Record<string, string> | undefined
        if (opts.body && Object.keys(opts.body).length > 0) {
            bodyEnc = aesGcmEncrypt(compactJson(opts.body), secret)
            body = { encdata: bodyEnc }
        }

        const headers: Record<string, string> = {
            'X-appKey': this.clientId(),
            'X-requestId': rid,
            'X-sid': sid,
            'X-time': t,
            'X-token': fresh.accessToken,
        }
        headers['X-sign'] = restfulSign(hashKey, queryEnc, bodyEnc, headers)

        const qs = params ? `?${new URLSearchParams(params).toString()}` : ''
        let response: Response
        try {
            response = await fetchWithTimeout(`${fresh.endpoint}${path}${qs}`, {
                method,
                headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
                body: body ? JSON.stringify(body) : undefined,
            })
        } catch (error) {
            throw this.toConnectionError(error)
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`Tuya devolvió el error ${response.status} en ${method} ${path}${detail ? `: ${detail}` : ''}`)
        }
        const ret = await response.json().catch(() => null)
        if (ret && ret.success === false) {
            const code = ret.code ?? '?'
            const msg = typeof ret.msg === 'string' && ret.msg ? ret.msg : 'error desconocido'
            if (code === 1013 || /token.*(invalid|expire)/i.test(msg)) {
                throw new Error(`Sesión de Tuya caducada o no válida (${code}): vincula de nuevo con «Vincular con QR»`)
            }
            throw new Error(`Tuya devolvió el error ${code} en ${method} ${path}: ${msg}`)
        }
        if (ret && typeof ret.result === 'string' && ret.result.length > 0) {
            try {
                ret.result = JSON.parse(aesGcmDecrypt(ret.result, secret))
            } catch {
                // Si no descifra, se deja el result tal cual (mejor esfuerzo).
            }
        }
        return ret
    }

    /** Refresca el access_token si caduca en <60s (igual que refresh_access_token_if_need). */
    private async ensureFreshToken(tokens: SharingTokens): Promise<SharingTokens> {
        if (Date.now() < tokens.expireAt - 60000) return tokens
        this.context.log('info', 'Tuya: refrescando access_token')
        const rid = randomUUID()
        const hashKey = hashKeyOf(rid, tokens.refreshToken)
        const secret = secretOf(rid, hashKey)
        const t = Date.now().toString()
        const headers: Record<string, string> = {
            'X-appKey': this.clientId(),
            'X-requestId': rid,
            'X-sid': '',
            'X-time': t,
            'X-token': tokens.accessToken,
        }
        headers['X-sign'] = restfulSign(hashKey, '', '', headers)
        let response: Response
        try {
            response = await fetchWithTimeout(`${tokens.endpoint}/v1.0/m/token/${encodeURIComponent(tokens.refreshToken)}`, {
                method: 'GET',
                headers,
            })
        } catch (error) {
            throw this.toConnectionError(error)
        }
        const ret = await response.json().catch(() => null)
        if (!ret?.success) {
            throw new Error(`No se pudo refrescar la sesión de Tuya (${ret?.code ?? '?'}): vincula de nuevo con «Vincular con QR»`)
        }
        let result = ret.result
        if (typeof result === 'string' && result.length > 0) {
            try { result = JSON.parse(aesGcmDecrypt(result, secret)) } catch { /* sigue */ }
        }
        if (!result?.accessToken || !result?.refreshToken) {
            throw new Error('Tuya no devolvió tokens al refrescar: vincula de nuevo con «Vincular con QR»')
        }
        const fresh: SharingTokens = {
            accessToken: result.accessToken,
            refreshToken: result.refreshToken,
            uid: result.uid ?? tokens.uid,
            endpoint: tokens.endpoint,
            terminalId: tokens.terminalId,
            expireAt: Number(ret.t ?? Date.now()) + Number(result.expireTime ?? 7200) * 1000,
        }
        this.storeTokens(fresh)
        return fresh
    }

    private toConnectionError(error: any): Error {
        if (error instanceof Error && error.name === 'AbortError') {
            return new Error('Tiempo de espera agotado (15s) contactando con la nube de Tuya')
        }
        return new Error(
            `No se pudo contactar con la nube de Tuya: ${error instanceof Error ? error.message : String(error)}`
        )
    }

    private requireSession(): SharingTokens {
        const tokens = this.storedTokens()
        if (!tokens) {
            throw new Error('Tuya no está vinculado: crea un botón con «Vincular con QR», escanea el código con la app y confirma')
        }
        return tokens
    }

    // ------------------------------------------------------------------
    // Acciones de vinculación.
    // ------------------------------------------------------------------

    /** Pide un token QR al gateway (sin auth, igual que LoginControl.qr_code). */
    private async executeLoginQrAction(params: any, _context: any): Promise<any> {
        const userCode = this.requireUserCode(params)
        const url =
            `${this.gateway()}/v1.0/m/life/home-assistant/qrcode/tokens` +
            `?clientid=${encodeURIComponent(this.clientId())}` +
            `&usercode=${encodeURIComponent(userCode)}` +
            `&schema=${encodeURIComponent(this.schema())}`
        this.context.log('info', 'Tuya: generando QR de vinculación')
        const body = await this.plainPost(url, 'generar QR')
        if (!body?.success) {
            throw new Error(`Tuya no generó el QR (${body?.code ?? '?'}): ${body?.msg ?? 'revisa el código de usuario'}`)
        }
        const qrToken = body?.result?.qrcode
        if (!qrToken || typeof qrToken !== 'string') {
            throw new Error('Tuya no devolvió código QR: inténtalo de nuevo')
        }
        return { success: true, action: 'login-qr', userCode, qrToken, qrPayload: `tuyaSmart--qrLogin?token=${qrToken}` }
    }

    /** Comprueba el escaneo y guarda la sesión (igual que LoginControl.login_result). */
    private async executeLoginConfirmAction(params: any, _context: any): Promise<any> {
        const userCode = this.requireUserCode(params)
        const qrToken = String(params?.qrToken ?? '').trim()
        if (!qrToken) {
            throw new Error('Falta el token del QR: genera uno con «Vincular con QR» y escanéalo primero')
        }
        const url =
            `${this.gateway()}/v1.0/m/life/home-assistant/qrcode/tokens/${encodeURIComponent(qrToken)}` +
            `?clientid=${encodeURIComponent(this.clientId())}` +
            `&usercode=${encodeURIComponent(userCode)}`
        this.context.log('info', 'Tuya: confirmando vinculación')
        const body = await this.plainGet(url, 'confirmar vinculación')
        if (!body?.success) {
            throw new Error(`Vinculación aún no confirmada (${body?.code ?? '?'}): escanea el QR con la app y pulsa de nuevo; si caducó, genera otro`)
        }
        const r = body?.result ?? {}
        if (!r.access_token || !r.refresh_token) {
            throw new Error('Tuya no devolvió sesión al confirmar: genera un QR nuevo')
        }
        const tokens: SharingTokens = {
            accessToken: r.access_token,
            refreshToken: r.refresh_token,
            uid: String(r.uid ?? ''),
            endpoint: String(r.endpoint ?? '').replace(/\/+$/, ''),
            terminalId: String(r.terminal_id ?? ''),
            expireAt: Number(body?.t ?? Date.now()) + Number(r.expire_time ?? 7200) * 1000,
        }
        if (!tokens.endpoint) throw new Error('Tuya no devolvió endpoint al confirmar: genera un QR nuevo')
        this.storeTokens(tokens)
        this.saveSetting('userCode', userCode)
        this.context.log('info', `Tuya vinculado (uid ${maskSecret(tokens.uid)})`)
        return { success: true, action: 'login-confirm', connected: true, uid: tokens.uid, endpoint: tokens.endpoint }
    }

    private async executeLoginUnlinkAction(_params: any, _context: any): Promise<any> {
        const tokens = this.storedTokens()
        if (tokens) {
            try {
                await this.sharingRequest('POST', '/v1.0/m/token/terminal/expire', tokens, {
                    body: { accessToken: tokens.accessToken, terminalId: tokens.terminalId },
                })
            } catch {
                // Best-effort: aunque falle el expire se borra la sesión local.
            }
        }
        this.clearTokens()
        this.context.log('info', 'Tuya desvinculado')
        return { success: true, action: 'login-unlink', connected: false }
    }

    // ------------------------------------------------------------------
    // Dispositivos y comandos (DeviceRepository, sin MQTT).
    // ------------------------------------------------------------------

    private async queryHomes(tokens: SharingTokens): Promise<Array<{ id: string; name: string }>> {
        const body = await this.sharingRequest('GET', '/v1.0/m/life/users/homes', tokens)
        const homes = Array.isArray(body?.result) ? body.result : []
        return homes
            .map((h: any) => ({ id: String(h?.ownerId ?? '').trim(), name: typeof h?.name === 'string' ? h.name : '' }))
            .filter((h: any) => h.id)
    }

    private async queryDevicesByIds(tokens: SharingTokens, ids: string[]): Promise<any[]> {
        const body = await this.sharingRequest('GET', '/v1.0/m/life/ha/devices/detail', tokens, {
            params: { devIds: ids.join(',') },
        })
        return Array.isArray(body?.result) ? body.result : []
    }

    private deviceStatusOf(device: any): Array<{ code: string; value: any }> {
        const st = Array.isArray(device?.status) ? device.status : []
        return st.filter((s: any) => s && typeof s.code === 'string')
    }

    /** Especificaciones del dispositivo (instruction set real del modelo). */
    private async getSpecCodes(tokens: SharingTokens, deviceId: string): Promise<string[]> {
        try {
            const body = await this.sharingRequest('GET', `/v1.1/m/life/${encodeURIComponent(deviceId)}/specifications`, tokens)
            const fns = body?.result?.functions
            if (Array.isArray(fns)) return fns.map((f: any) => String(f?.code ?? '')).filter(Boolean)
        } catch {
            // Sin spec: se usan los códigos estándar y el error real saldrá del comando.
        }
        return []
    }

    private pickCode(codes: string[], prefs: string[], fallbackPrefix?: RegExp): string {
        for (const p of prefs) {
            if (codes.length === 0 || codes.includes(p)) return p
        }
        if (fallbackPrefix) {
            const hit = codes.find((c) => fallbackPrefix.test(c))
            if (hit) return hit
        }
        return prefs[0]
    }

    private async sendCommands(tokens: SharingTokens, deviceId: string, commands: Array<{ code: string; value: unknown }>): Promise<void> {
        await this.sharingRequest('POST', `/v1.1/m/thing/${encodeURIComponent(deviceId)}/commands`, tokens, { body: { commands } })
    }

    private async executeDeviceAction(params: any, _context: any): Promise<any> {
        const tokens = this.requireSession()
        const deviceId = String(params?.deviceId ?? '').trim()
        if (!deviceId) throw new Error('El ID de dispositivo (deviceId) es obligatorio (míralo con "Listar dispositivos")')
        const action: string = params?.action ?? 'toggle'
        const valid = ['toggle', 'on', 'off', 'brightness', 'color', 'temperature', 'white', 'read']
        if (!valid.includes(action)) {
            throw new Error(`Acción no válida: "${action}". Usa ${valid.join(', ')}.`)
        }
        this.context.log('info', `Tuya: ${deviceId} -> ${action}`)
        const [details] = await this.queryDevicesByIds(tokens, [deviceId])
        if (!details) throw new Error(`Dispositivo "${deviceId}" no encontrado en tus hogares Tuya`)
        const status = this.deviceStatusOf(details)
        const codes = await this.getSpecCodes(tokens, deviceId)
        const switchCode = this.pickCode(codes, ['switch_led'], /^switch/)
        const brightCode = this.pickCode(codes, ['bright_value_v2', 'bright_value'])
        const tempCode = this.pickCode(codes, ['temp_value_v2', 'temp_value'])
        const colourCode = this.pickCode(codes, ['colour_data_v2', 'colour_data'])
        const hasWorkMode = codes.length === 0 || codes.includes('work_mode')

        const switchValue = (): boolean | null => {
            const exact = status.find((s) => s.code === switchCode)
            if (exact && typeof exact.value === 'boolean') return exact.value
            const anySwitch = status.find((s) => /^switch/.test(s.code) && typeof s.value === 'boolean')
            return anySwitch ? !!anySwitch.value : null
        }

        if (action === 'read') {
            const on = switchValue()
            return { success: true, action: 'read', deviceId, state: on === null ? 'unknown' : on ? 'on' : 'off', on }
        }

        if (action === 'on' || action === 'off') {
            const value = action === 'on'
            await this.sendCommands(tokens, deviceId, [{ code: switchCode, value }])
            return { success: true, action, deviceId, state: value ? 'on' : 'off' }
        }

        if (action === 'toggle') {
            const value = !(switchValue() === true)
            await this.sendCommands(tokens, deviceId, [{ code: switchCode, value }])
            return { success: true, action, deviceId, state: value ? 'on' : 'off' }
        }

        if (action === 'brightness' || action === 'white') {
            const raw = params?.brightness
            const pct = raw === undefined || raw === '' ? null : Number(raw)
            if (pct === null || !Number.isInteger(pct) || pct < 0 || pct > 100) {
                throw new Error(`Brillo no válido: "${params?.brightness}". Debe ser un entero entre 0 y 100`)
            }
            if (pct === 0) {
                await this.sendCommands(tokens, deviceId, [{ code: switchCode, value: false }])
                return { success: true, action, deviceId, state: 'off', brightness: 0 }
            }
            // Rango Tuya 10-1000 (mínimo físico 10 = 1% en app).
            const value = Math.round(10 + (pct / 100) * 990)
            const commands: Array<{ code: string; value: unknown }> = [{ code: brightCode, value }]
            if (action === 'white') {
                const tRaw = params?.temperature
                if (tRaw !== undefined && tRaw !== '') {
                    const tVal = Number(tRaw)
                    if (!Number.isInteger(tVal) || tVal < 0 || tVal > 1000) {
                        throw new Error(`Temperatura no válida: "${params?.temperature}". Debe ser un entero entre 0 y 1000`)
                    }
                    commands.push({ code: tempCode, value: tVal })
                }
                if (hasWorkMode) commands.push({ code: 'work_mode', value: 'white' })
            }
            await this.sendCommands(tokens, deviceId, commands)
            return { success: true, action, deviceId, state: 'on', brightness: pct, tuyaValue: value }
        }

        if (action === 'color') {
            // El selector de color (colorHex) tiene prioridad: equivale a H/S/V.
            const hexHsv = typeof params?.colorHex === 'string' && params.colorHex.trim() !== ''
                ? hexToTuyaHsv(params.colorHex)
                : null
            if (typeof params?.colorHex === 'string' && params.colorHex.trim() !== '' && !hexHsv) {
                throw new Error(`Color no válido: "${params?.colorHex}". Usa formato #rrggbb (ej. #ff8800)`)
            }
            const hRaw = hexHsv ? hexHsv.h : params?.colorH
            const h = hRaw === undefined || hRaw === '' ? null : Number(hRaw)
            if (h === null || !Number.isInteger(h) || h < 0 || h > 360) {
                throw new Error(`Tono no válido: "${params?.colorH}". Debe ser un entero entre 0 y 360 (o elige un color en el selector)`)
            }
            const s = hexHsv ? hexHsv.s : (params?.colorS === undefined || params?.colorS === '' ? 1000 : Number(params.colorS))
            const v = hexHsv ? hexHsv.v : (params?.colorV === undefined || params?.colorV === '' ? 1000 : Number(params.colorV))
            for (const [k, val] of [['colorS', s], ['colorV', v]] as const) {
                if (!Number.isInteger(val) || val < 0 || val > 1000) {
                    throw new Error(`Componente no válido (${k}): debe ser un entero entre 0 y 1000`)
                }
            }
            const commands: Array<{ code: string; value: unknown }> = [{ code: colourCode, value: { h, s, v } }]
            if (hasWorkMode) commands.push({ code: 'work_mode', value: 'colour' })
            await this.sendCommands(tokens, deviceId, commands)
            return { success: true, action, deviceId, state: 'on', h, s, v }
        }

        // action === 'temperature'
        const tRaw = params?.temperature
        const tVal = tRaw === undefined || tRaw === '' ? null : Number(tRaw)
        if (tVal === null || !Number.isInteger(tVal) || tVal < 0 || tVal > 1000) {
            throw new Error(`Temperatura no válida: "${params?.temperature}". Debe ser un entero entre 0 y 1000`)
        }
        {
            const commands: Array<{ code: string; value: unknown }> = [{ code: tempCode, value: tVal }]
            if (hasWorkMode) commands.push({ code: 'work_mode', value: 'white' })
            await this.sendCommands(tokens, deviceId, commands)
            return { success: true, action, deviceId, state: 'on', temperature: tVal }
        }
    }

    /** Dispositivos de todos los hogares (fuente de `optionsFrom`). */
    private async executeDeviceListAction(_params: any, _context: any): Promise<any> {
        const tokens = this.requireSession()
        this.context.log('info', 'Tuya: listar dispositivos de los hogares')
        const homes = await this.queryHomes(tokens)
        if (homes.length === 0) {
            throw new Error('Tuya no devolvió hogares: revisa que la app tenga dispositivos y que la vinculación siga vigente')
        }
        const seen = new Map<string, any>()
        for (const home of homes) {
            const body = await this.sharingRequest('GET', '/v1.0/m/life/ha/home/devices', tokens, {
                params: { homeId: home.id },
            })
            const list = Array.isArray(body?.result) ? body.result : []
            for (const d of list) {
                const id = String(d?.id ?? '').trim()
                if (!id || seen.has(id)) continue
                const st = this.deviceStatusOf(d)
                const on = st.find((s) => /^switch/.test(s.code) && typeof s.value === 'boolean')
                seen.set(id, {
                    value: id,
                    label: d?.name && d.name !== id ? `${d.name} (${id})` : id,
                    category: typeof d?.category === 'string' ? d.category : null,
                    online: typeof d?.online === 'boolean' ? d.online : null,
                    home: home.name || null,
                    state: on ? (on.value ? 'on' : 'off') : undefined,
                })
            }
        }
        const options = [...seen.values()].sort((a, b) => a.value.localeCompare(b.value))
        this.context.log('info', `Tuya: ${options.length} dispositivos en ${homes.length} hogares`)
        return { success: true, count: options.length, options, action: 'device-list' }
    }

    public dispose(): void {
        // Sin recursos que liberar (sesión en ajustes, sin MQTT).
    }
}
