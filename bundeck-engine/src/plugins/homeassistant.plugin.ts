/**
 * Native Home Assistant Plugin
 * Una sola acción «Entidad»: el dominio se deduce del entity_id
 * (light.salon, switch.cafetera, cover.salon, climate.salon, scene.x,
 * automation.x, sensor.x…). Las acciones antiguas se conservan como
 * alias ocultos para no romper botones existentes.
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

const REQUEST_TIMEOUT_MS = 15000

/** Dominios de solo lectura: cualquier acción de escritura se rechaza. */
const READ_ONLY_DOMAINS = new Set([
    'sensor',
    'binary_sensor',
    'device_tracker',
    'person',
    'zone',
    'weather',
    'sun',
    'calendar',
    'image',
    'event'
])

/**
 * Acciones compatibles por dominio (las muestra entity-list, las filtra la
 * UI y las aplica executeEntityAction). Dominio ausente = genérico
 * on/off/toggle/read (la mayoría expone homeassistant.turn_on/off).
 * `cover` ya no anuncia on/off (alias heredados que siguen funcionando).
 */
export const HA_DOMAIN_ACTIONS: Record<string, string[]> = {
    light: ['toggle', 'on', 'off', 'read'],
    switch: ['toggle', 'on', 'off', 'read'],
    fan: ['toggle', 'on', 'off', 'set-fan', 'read'],
    input_boolean: ['toggle', 'on', 'off', 'read'],
    group: ['toggle', 'on', 'off', 'read'],
    siren: ['toggle', 'on', 'off', 'read'],
    remote: ['toggle', 'on', 'off', 'read'],
    camera: ['toggle', 'on', 'off', 'read'],
    button: ['press', 'read'],
    input_button: ['press', 'read'],
    cover: ['open', 'close', 'stop', 'toggle', 'set-position', 'set-tilt', 'read'],
    climate: ['set-climate', 'read'],
    scene: ['activate', 'read'],
    script: ['activate', 'read'],
    automation: ['trigger', 'on', 'off', 'toggle', 'read'],
    lock: ['lock', 'unlock', 'open-lock', 'read'],
    media_player: ['on', 'off', 'toggle', 'media-play', 'media-pause', 'media-stop', 'media-next', 'media-prev', 'media-volume', 'media-mute', 'media-unmute', 'read'],
    vacuum: ['vacuum-start', 'vacuum-pause', 'vacuum-stop', 'vacuum-home', 'vacuum-locate', 'vacuum-spot', 'read'],
    humidifier: ['on', 'off', 'toggle', 'set-humidity', 'read'],
    input_number: ['set-value', 'increment', 'decrement', 'read'],
    number: ['set-value', 'read'],
    input_select: ['select-option', 'select-next', 'select-prev', 'read'],
    select: ['select-option', 'select-next', 'select-prev', 'read'],
    input_text: ['set-text', 'read'],
    text: ['set-text', 'read'],
    input_datetime: ['set-datetime', 'read'],
    counter: ['increment', 'decrement', 'reset-counter', 'read'],
    timer: ['timer-start', 'timer-pause', 'timer-cancel', 'timer-finish', 'read'],
    alarm_control_panel: ['alarm-home', 'alarm-away', 'alarm-night', 'alarm-disarm', 'alarm-trigger', 'read'],
    sensor: ['read'],
    binary_sensor: ['read'],
    device_tracker: ['read'],
    person: ['read'],
    zone: ['read'],
    weather: ['read'],
    sun: ['read'],
    calendar: ['read'],
    image: ['read'],
    event: ['read']
}

/** Alias heredados que siguen funcionando aunque la UI ya no los ofrezca. */
const DEPRECATED_ACTION_ALIASES: Record<string, string[]> = {
    cover: ['on', 'off'],
    scene: ['on', 'toggle'],
    script: ['on', 'toggle'],
    automation: ['on', 'toggle', 'activate']
}

/**
 * Visibilidad condicional de campos por dominio de entidad (la UI solo
 * muestra los campos con sentido para el dominio seleccionado).
 * Dominios ausentes en la tabla o entidad vacia -> fallback: mostrar todo.
 * El filtrado fino por acción vive en `visibleWhen.actions` del schema.
 */
export const HA_DOMAIN_FIELDS: Record<string, string[]> = {
    light: ['brightness', 'color', 'colorTemp', 'transition'],
    switch: [],
    fan: ['percentage', 'presetMode'],
    input_boolean: [],
    group: [],
    siren: [],
    remote: [],
    camera: [],
    cover: ['position', 'tilt'],
    climate: ['hvacMode', 'temperature'],
    humidifier: ['humidity'],
    media_player: ['volume'],
    vacuum: [],
    input_number: ['value'],
    number: ['value'],
    input_select: ['option'],
    select: ['option'],
    input_text: ['textValue'],
    text: ['textValue'],
    input_datetime: ['datetime'],
    counter: [],
    timer: [],
    lock: ['code'],
    alarm_control_panel: ['code'],
    calendar: [],
    image: [],
    event: [],
    sensor: [],
    binary_sensor: [],
    device_tracker: [],
    person: [],
    zone: [],
    weather: [],
    sun: [],
    scene: [],
    script: [],
    automation: [],
    button: [],
    input_button: []
}

/**
 * Campos visibles para un dominio; `null` = todos (fallback para dominios
 * desconocidos o entidad vacia). Acepta dominio o entity_id completo.
 */
export function visibleFieldsForDomain(domainOrEntityId: string): string[] | null {
    const d = String(domainOrEntityId ?? '').split('.')[0]?.trim().toLowerCase() ?? ''
    if (!d) return null
    if (d in HA_DOMAIN_FIELDS) return HA_DOMAIN_FIELDS[d]
    return null
}

function normalizeBaseUrl(baseUrl: string): string {
    return (baseUrl || '').trim().replace(/\/+$/, '')
}

function maskToken(token: string): string {
    if (!token || token.length <= 8) return '****'
    return `${token.slice(0, 4)}****${token.slice(-4)}`
}

function domainOf(entityId: string): string {
    return String(entityId).split('.')[0]?.trim().toLowerCase() ?? ''
}

/** `#rrggbb` -> [r, g, b] o null (para `light.turn_on` con `rgb_color`). */
function hexToRgb(hex: unknown): [number, number, number] | null {
    const m = /^#([0-9a-fA-F]{6})$/.exec(String(hex ?? '').trim())
    if (!m) return null
    const n = parseInt(m[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/**
 * Estado discreto on/off para persianas: lo lee del estado real de HA
 * (`open`/`opening` ⇒ on, `closed`/`closing` ⇒ off). Sin lectura usa la
 * acción pedida (`open`/`close`, alias de on/off, o `set-position` > 0).
 * `null` = indeterminado (stop/toggle sin lectura: no se publica).
 */
function coverDiscreteState(raw: unknown, normalized: string, position?: unknown): 'on' | 'off' | null {
    const s = String(raw ?? '').trim().toLowerCase()
    if (s === 'open' || s === 'opening' || s === 'on') return 'on'
    if (s === 'closed' || s === 'closing' || s === 'off') return 'off'
    if (normalized === 'open') return 'on'
    if (normalized === 'close') return 'off'
    if (normalized === 'set-position') {
        const p = Number(position)
        if (Number.isFinite(p)) return p > 0 ? 'on' : 'off'
    }
    return null
}

/**
 * Estado discreto on/off para clima: cualquier modo hvac activo
 * (`heat`, `cool`, `auto`…) ⇒ on; `off` ⇒ off. `null` = sin lectura o
 * estado no disponible (no se publica nada).
 */
function climateDiscreteState(raw: unknown): 'on' | 'off' | null {
    const s = String(raw ?? '').trim().toLowerCase()
    if (!s || s === 'unavailable' || s === 'unknown') return null
    if (s === 'off') return 'off'
    return 'on'
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
        return await fetch(url, { ...init, signal: controller.signal })
    } finally {
        clearTimeout(timer)
    }
}

function toConnectionError(error: any, baseUrl: string): Error {
    if (error instanceof Error && error.name === 'AbortError') {
        return new Error(`Tiempo de espera agotado (15s) al conectar con Home Assistant en ${baseUrl}`)
    }
    return new Error(
        `No se pudo conectar con Home Assistant en ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`
    )
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
}

export class HomeAssistantPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        // NOTA: la conexion (URL base + token) vive SOLO en settingsSchema
        // (ajustes del plugin, menu ⋯). Las acciones la heredan via
        // requireConnection(); los params baseUrl/token antiguos se siguen
        // aceptando por compatibilidad pero ya no se muestran por accion.
                const entityIdProp = {
            type: 'string',
            title: 'Entidad',
            description: 'Cualquier entidad: light.salon, switch.cafetera, cover.salon, climate.salon, scene.pelicula, automation.buenos_dias, sensor.temperatura… (conexión: ajustes del plugin, menú ⋯).',
            i18n: { es: { 'title': 'Entidad', 'description': 'Cualquier entidad: light.salon, switch.cafetera, cover.salon, climate.salon, scene.pelicula, automation.buenos_dias, sensor.temperatura… (conexión: ajustes del plugin, menú ⋯).', 'placeholder': 'light.salon' }, en: { 'title': 'Entity', 'description': 'Any entity: light.living_room, switch.coffee_maker, cover.living_room, climate.living_room, scene.movie, automation.good_morning, sensor.temperature… (connection: plugin settings, ⋯ menu).', 'placeholder': 'light.living_room' } },
            examples: ['light.salon'],
            ui: {
                component: 'input',
                type: 'text',
                placeholder: 'light.salon'
            }
        }
        const hiddenAlias = { deprecated: true, hidden: true }
        return {
            id: 'homeassistant',
            name: 'Home Assistant',
            version: '2.3.0',
            description: 'Controla cualquier entidad de Home Assistant con una sola acción; la lista de entidades se obtiene de tu instancia',
            i18n: { es: { name: 'Home Assistant', description: 'Controla cualquier entidad de Home Assistant con una sola acción; la lista de entidades se obtiene de tu instancia', instructions: 'Para conectar con Home Assistant:\n\n1. En Home Assistant abre tu perfil de usuario y crea un "Token de acceso de larga duración".\n2. Pega la URL base (ej. http://homeassistant.local:8123) y el token en los ajustes del plugin (menú ⋯).\n3. Añade la acción «Entidad», indica cualquier entity_id (ej. light.salon, cover.salon, climate.salon) y elige la acción.' }, en: { name: 'Home Assistant', description: 'Control any Home Assistant entity with a single action; the entity list comes from your instance', instructions: 'To connect to Home Assistant:\n\n1. In Home Assistant open your user profile and create a "Long-lived access token".\n2. Paste the base URL (e.g. http://homeassistant.local:8123) and the token in the plugin settings (⋯ menu).\n3. Add the "Entity" action, enter any entity_id (e.g. light.living_room, cover.living_room, climate.living_room) and pick the action.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    baseUrl: {
                        type: 'string',
                        format: 'uri',
                        title: 'URL base',
                        description: 'URL base de Home Assistant. Vale para todas las acciones (los botones antiguos con URL propia la conservan).',
                        examples: ['http://homeassistant.local:8123'],
                        ui: { component: 'input', type: 'url', placeholder: 'http://homeassistant.local:8123' }
                    ,
                        i18n: { es: { 'title': 'URL base', 'description': 'URL base de Home Assistant. Vale para todas las acciones (los botones antiguos con URL propia la conservan).', 'placeholder': 'http://homeassistant.local:8123' }, en: { 'title': 'Base URL', 'description': 'Home Assistant base URL. Applies to every action (old buttons with their own URL keep it).', 'placeholder': 'http://homeassistant.local:8123' } },},
                    token: {
                        type: 'string',
                        title: 'Token de acceso',
                        description: 'Token de larga duración (perfil de usuario → Tokens de acceso de larga duración)',
                        ui: { component: 'input', type: 'password', placeholder: 'Pega aquí tu token de larga duración' }
                    ,
                        i18n: { es: { 'title': 'Token de acceso', 'description': 'Token de larga duración (perfil de usuario → Tokens de acceso de larga duración)', 'placeholder': 'Pega aquí tu token de larga duración' }, en: { 'title': 'Access token', 'description': 'Long-lived token (user profile → Long-lived access tokens)', 'placeholder': 'Paste your long-lived token here' } },}
                },
                required: ['baseUrl', 'token']
            },
            instructions: 'Para conectar con Home Assistant:\n\n1. En Home Assistant abre tu perfil de usuario y crea un "Token de acceso de larga duración".\n2. Pega la URL base (ej. http://homeassistant.local:8123) y el token en los ajustes del plugin (menú ⋯).\n3. Añade la acción «Entidad», indica cualquier entity_id (ej. light.salon, cover.salon, climate.salon) y elige la acción.',
            actions: [
                {
                    id: 'entity',
                    name: 'Entidad',
                    description: 'Controla o lee cualquier entidad: el dominio se deduce del entity_id (luz, interruptor, persiana, clima, escena, automatización, sensor…)',
                    i18n: { es: { name: 'Entidad', description: 'Controla o lee cualquier entidad: el dominio se deduce del entity_id (luz, interruptor, persiana, clima, escena, automatización, sensor…)' }, en: { name: 'Entity', description: 'Control or read any entity: the domain is inferred from the entity_id (light, switch, cover, climate, scene, automation, sensor...)' } },
                    icon: 'House',
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    states: [
                        { value: 'on', label: 'Encendido', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Apagado', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } }
                    ],
                    variables: [{ name: 'homeassistantOn', type: 'bool', label: 'Entidad encendida', i18n: { es: { label: 'Entidad encendida' }, en: { label: 'Entity on' } } }],
                    optionsFrom: { field: 'entityId', sourceAction: 'entity-list', cacheMs: 30000, forwardParams: [] },
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: entityIdProp,
                            action: {
                                type: 'string',
                                title: 'Acción',
                                description: 'Qué hacer con la entidad (la lista se filtra según el dominio de la entidad elegida)',
                                enum: ['toggle', 'on', 'off', 'press', 'open', 'close', 'stop', 'set-position', 'set-tilt', 'activate', 'trigger', 'set-climate', 'lock', 'unlock', 'open-lock', 'media-play', 'media-pause', 'media-stop', 'media-next', 'media-prev', 'media-volume', 'media-mute', 'media-unmute', 'vacuum-start', 'vacuum-pause', 'vacuum-stop', 'vacuum-home', 'vacuum-locate', 'vacuum-spot', 'set-fan', 'set-humidity', 'set-value', 'increment', 'decrement', 'reset-counter', 'select-option', 'select-next', 'select-prev', 'set-text', 'set-datetime', 'timer-start', 'timer-pause', 'timer-cancel', 'timer-finish', 'alarm-home', 'alarm-away', 'alarm-night', 'alarm-disarm', 'alarm-trigger', 'read'],
                                default: 'toggle',
                                ui: {
                                    component: 'chips',
                                    options: [
                                        { value: 'toggle', label: 'Alternar' },
                                        { value: 'on', label: 'Encender' },
                                        { value: 'off', label: 'Apagar' },
                                        { value: 'press', label: 'Pulsar (botón)' },
                                        { value: 'open', label: 'Abrir (persiana)' },
                                        { value: 'close', label: 'Cerrar (persiana)' },
                                        { value: 'stop', label: 'Detener (persiana)' },
                                        { value: 'set-position', label: 'Ir a posición (persiana)' },
                                        { value: 'set-tilt', label: 'Inclinar (persiana)' },
                                        { value: 'activate', label: 'Activar (escena / script)' },
                                        { value: 'trigger', label: 'Disparar (automatización)' },
                                        { value: 'set-climate', label: 'Ajustar clima (modo / temperatura)' },
                                        { value: 'lock', label: 'Bloquear (cerradura)' },
                                        { value: 'unlock', label: 'Desbloquear (cerradura)' },
                                        { value: 'open-lock', label: 'Abrir (cerradura)' },
                                        { value: 'media-play', label: 'Reproducir (multimedia)' },
                                        { value: 'media-pause', label: 'Pausar (multimedia)' },
                                        { value: 'media-stop', label: 'Detener (multimedia)' },
                                        { value: 'media-next', label: 'Siguiente (multimedia)' },
                                        { value: 'media-prev', label: 'Anterior (multimedia)' },
                                        { value: 'media-volume', label: 'Fijar volumen (multimedia)' },
                                        { value: 'media-mute', label: 'Silenciar (multimedia)' },
                                        { value: 'media-unmute', label: 'Activar sonido (multimedia)' },
                                        { value: 'vacuum-start', label: 'Iniciar (aspiradora)' },
                                        { value: 'vacuum-pause', label: 'Pausar (aspiradora)' },
                                        { value: 'vacuum-stop', label: 'Detener (aspiradora)' },
                                        { value: 'vacuum-home', label: 'Volver a base (aspiradora)' },
                                        { value: 'vacuum-locate', label: 'Localizar (aspiradora)' },
                                        { value: 'vacuum-spot', label: 'Limpieza puntual (aspiradora)' },
                                        { value: 'set-fan', label: 'Ajustar ventilador' },
                                        { value: 'set-humidity', label: 'Fijar humedad' },
                                        { value: 'set-value', label: 'Fijar valor (número / contador)' },
                                        { value: 'increment', label: 'Incrementar' },
                                        { value: 'decrement', label: 'Decrementar' },
                                        { value: 'reset-counter', label: 'Restablecer (contador)' },
                                        { value: 'select-option', label: 'Elegir opción' },
                                        { value: 'select-next', label: 'Opción siguiente' },
                                        { value: 'select-prev', label: 'Opción anterior' },
                                        { value: 'set-text', label: 'Fijar texto' },
                                        { value: 'set-datetime', label: 'Fijar fecha y hora' },
                                        { value: 'timer-start', label: 'Iniciar (temporizador)' },
                                        { value: 'timer-pause', label: 'Pausar (temporizador)' },
                                        { value: 'timer-cancel', label: 'Cancelar (temporizador)' },
                                        { value: 'timer-finish', label: 'Terminar (temporizador)' },
                                        { value: 'alarm-home', label: 'Armar en casa (alarma)' },
                                        { value: 'alarm-away', label: 'Armar fuera (alarma)' },
                                        { value: 'alarm-night', label: 'Armar noche (alarma)' },
                                        { value: 'alarm-disarm', label: 'Desarmar (alarma)' },
                                        { value: 'alarm-trigger', label: 'Disparar (alarma)' },
                                        { value: 'read', label: 'Leer estado (sensor / cualquiera)' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Acción', 'description': 'Qué hacer con la entidad (la lista se filtra según el dominio de la entidad elegida)', 'options': { 'toggle': 'Alternar', 'on': 'Encender', 'off': 'Apagar', 'press': 'Pulsar (botón)', 'open': 'Abrir (persiana)', 'close': 'Cerrar (persiana)', 'stop': 'Detener (persiana)', 'set-position': 'Ir a posición (persiana)', 'set-tilt': 'Inclinar (persiana)', 'activate': 'Activar (escena / script)', 'trigger': 'Disparar (automatización)', 'set-climate': 'Ajustar clima (modo / temperatura)', 'lock': 'Bloquear (cerradura)', 'unlock': 'Desbloquear (cerradura)', 'open-lock': 'Abrir (cerradura)', 'media-play': 'Reproducir (multimedia)', 'media-pause': 'Pausar (multimedia)', 'media-stop': 'Detener (multimedia)', 'media-next': 'Siguiente (multimedia)', 'media-prev': 'Anterior (multimedia)', 'media-volume': 'Fijar volumen (multimedia)', 'media-mute': 'Silenciar (multimedia)', 'media-unmute': 'Activar sonido (multimedia)', 'vacuum-start': 'Iniciar (aspiradora)', 'vacuum-pause': 'Pausar (aspiradora)', 'vacuum-stop': 'Detener (aspiradora)', 'vacuum-home': 'Volver a base (aspiradora)', 'vacuum-locate': 'Localizar (aspiradora)', 'vacuum-spot': 'Limpieza puntual (aspiradora)', 'set-fan': 'Ajustar ventilador', 'set-humidity': 'Fijar humedad', 'set-value': 'Fijar valor (número / contador)', 'increment': 'Incrementar', 'decrement': 'Decrementar', 'reset-counter': 'Restablecer (contador)', 'select-option': 'Elegir opción', 'select-next': 'Opción siguiente', 'select-prev': 'Opción anterior', 'set-text': 'Fijar texto', 'set-datetime': 'Fijar fecha y hora', 'timer-start': 'Iniciar (temporizador)', 'timer-pause': 'Pausar (temporizador)', 'timer-cancel': 'Cancelar (temporizador)', 'timer-finish': 'Terminar (temporizador)', 'alarm-home': 'Armar en casa (alarma)', 'alarm-away': 'Armar fuera (alarma)', 'alarm-night': 'Armar noche (alarma)', 'alarm-disarm': 'Desarmar (alarma)', 'alarm-trigger': 'Disparar (alarma)', 'read': 'Leer estado (sensor / cualquiera)' } }, en: { 'title': 'Action', 'description': 'What to do with the entity (the list is filtered by the chosen entity domain)', 'options': { 'toggle': 'Toggle', 'on': 'On', 'off': 'Off', 'press': 'Press (button)', 'open': 'Open (blind)', 'close': 'Close (blind)', 'stop': 'Stop (blind)', 'set-position': 'Go to position (blind)', 'set-tilt': 'Tilt (blind)', 'activate': 'Activate (scene / script)', 'trigger': 'Trigger (automation)', 'set-climate': 'Set climate (mode / temperature)', 'lock': 'Lock', 'unlock': 'Unlock', 'open-lock': 'Open (lock)', 'media-play': 'Play (media)', 'media-pause': 'Pause (media)', 'media-stop': 'Stop (media)', 'media-next': 'Next (media)', 'media-prev': 'Previous (media)', 'media-volume': 'Set volume (media)', 'media-mute': 'Mute (media)', 'media-unmute': 'Unmute (media)', 'vacuum-start': 'Start (vacuum)', 'vacuum-pause': 'Pause (vacuum)', 'vacuum-stop': 'Stop (vacuum)', 'vacuum-home': 'Return to base (vacuum)', 'vacuum-locate': 'Locate (vacuum)', 'vacuum-spot': 'Spot clean (vacuum)', 'set-fan': 'Set fan', 'set-humidity': 'Set humidity', 'set-value': 'Set value (number / counter)', 'increment': 'Increment', 'decrement': 'Decrement', 'reset-counter': 'Reset (counter)', 'select-option': 'Select option', 'select-next': 'Next option', 'select-prev': 'Previous option', 'set-text': 'Set text', 'set-datetime': 'Set date and time', 'timer-start': 'Start (timer)', 'timer-pause': 'Pause (timer)', 'timer-cancel': 'Cancel (timer)', 'timer-finish': 'Finish (timer)', 'alarm-home': 'Arm home (alarm)', 'alarm-away': 'Arm away (alarm)', 'alarm-night': 'Arm night (alarm)', 'alarm-disarm': 'Disarm (alarm)', 'alarm-trigger': 'Trigger (alarm)', 'read': 'Read state (sensor / any)' } } },},
                            brightness: {
                                type: 'integer',
                                title: 'Brillo',
                                description: 'Brillo 0-255. Solo luces al encender o alternar.',
                                minimum: 0,
                                maximum: 255,
                                default: 180,
                                ui: { component: 'fill-slider', unit: '%', optional: true },
                                visibleWhen: { field: 'entityId', domains: ['light'], actions: ['on', 'toggle'] }
                            ,
                                i18n: { es: { 'title': 'Brillo', 'description': 'Brillo 0-255. Solo luces al encender o alternar.' }, en: { 'title': 'Brightness', 'description': 'Brightness 0-255. Lights only when turning on or toggling.' } },},
                            color: {
                                type: 'string',
                                title: 'Color',
                                description: 'Color de la luz (selector). Solo luces al encender o alternar.',
                                ui: { component: 'hsl-color', optional: true },
                                visibleWhen: { field: 'entityId', domains: ['light'], actions: ['on', 'toggle'] }
                            ,
                                i18n: { es: { 'title': 'Color', 'description': 'Color de la luz (selector). Solo luces al encender o alternar.', 'placeholder': '#ff8800' }, en: { 'title': 'Color', 'description': 'Light color (picker). Lights only when turning on or toggling.', 'placeholder': '#00aaff' } },},
                            colorTemp: {
                                type: 'integer',
                                title: 'Temperatura de color',
                                description: 'Kelvin 1000-10000. Solo luces al encender o alternar.',
                                minimum: 1000,
                                maximum: 10000,
                                default: 3000,
                                ui: { component: 'gradient-slider', unit: ' K', gradient: 'linear-gradient(90deg,#ff9a3c,#ffd9a0,#ffffff,#cfe4ff,#9ec3ff)', optional: true },
                                visibleWhen: { field: 'entityId', domains: ['light'], actions: ['on', 'toggle'] }
                            ,
                                i18n: { es: { 'title': 'Temperatura de color', 'description': 'Kelvin 1000-10000. Solo luces al encender o alternar.' }, en: { 'title': 'Color temperature', 'description': 'Kelvin 1000-10000. Lights only when turning on or toggling.' } },},
                            transition: {
                                type: 'number',
                                title: 'Transición',
                                description: 'Segundos de transición. Solo luces.',
                                minimum: 0,
                                maximum: 300,
                                default: 1,
                                ui: { component: 'stepper', unit: ' s', step: 1, optional: true },
                                visibleWhen: { field: 'entityId', domains: ['light'], actions: ['on', 'off', 'toggle'] }
                            ,
                                i18n: { es: { 'title': 'Transición', 'description': 'Segundos de transición. Solo luces.', 'placeholder': '1' }, en: { 'title': 'Transition', 'description': 'Transition seconds. Lights only.', 'placeholder': '1' } },},
                            position: {
                                type: 'integer',
                                title: 'Posición',
                                description: 'Posición 0-100. Solo persianas con «Ir a posición».',
                                minimum: 0,
                                maximum: 100,
                                default: 50,
                                ui: { component: 'fill-slider', unit: '%' },
                                visibleWhen: { field: 'entityId', domains: ['cover'], actions: ['set-position'] }
                            ,
                                i18n: { es: { 'title': 'Posición', 'description': 'Posición 0-100. Solo persianas con «Ir a posición».', 'placeholder': '50' }, en: { 'title': 'Position', 'description': 'Position 0-100. Blinds only with “Go to position”.', 'placeholder': '50' } },},
                            tilt: {
                                type: 'integer',
                                title: 'Inclinación',
                                description: 'Inclinación de lamas 0-100. Solo persianas con «Inclinar».',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                visibleWhen: { field: 'entityId', domains: ['cover'], actions: ['set-tilt'] }
                            ,
                                i18n: { es: { 'title': 'Inclinación', 'description': 'Inclinación de lamas 0-100. Solo persianas con «Inclinar».', 'placeholder': '50' }, en: { 'title': 'Tilt', 'description': 'Slat tilt 0-100. Blinds only with “Tilt”.', 'placeholder': '50' } },},
                            hvacMode: {
                                type: 'string',
                                title: 'Modo',
                                description: 'Modo HVAC. Solo clima con «Ajustar clima».',
                                enum: ['off', 'heat', 'cool', 'auto', 'fan_only', 'dry'],
                                visibleWhen: { field: 'entityId', domains: ['climate'], actions: ['set-climate'] },
                                ui: {
                                    component: 'chips',
                                    options: [
                                        { value: 'off', label: 'Apagado' },
                                        { value: 'heat', label: 'Calor' },
                                        { value: 'cool', label: 'Frío' },
                                        { value: 'auto', label: 'Automático' },
                                        { value: 'fan_only', label: 'Solo ventilador' },
                                        { value: 'dry', label: 'Deshumidificar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Modo', 'description': 'Modo HVAC. Solo clima con «Ajustar clima».', 'options': { 'off': 'Apagado', 'heat': 'Calor', 'cool': 'Frío', 'auto': 'Automático', 'fan_only': 'Solo ventilador', 'dry': 'Deshumidificar' } }, en: { 'title': 'Mode', 'description': 'HVAC mode. Climate only with “Set climate”.', 'options': { 'off': 'Off', 'heat': 'Heat', 'cool': 'Cool', 'auto': 'Automatic', 'fan_only': 'Fan only', 'dry': 'Dry' } } },},
                            temperature: {
                                type: 'number',
                                title: 'Temperatura',
                                description: 'Temperatura objetivo en °C. Solo clima con «Ajustar clima».',
                                minimum: 5,
                                maximum: 35,
                                default: 21,
                                ui: { component: 'dial', unit: '°C', step: 0.5 },
                                visibleWhen: { field: 'entityId', domains: ['climate'], actions: ['set-climate'] }
                            ,
                                i18n: { es: { 'title': 'Temperatura', 'description': 'Temperatura objetivo en °C. Solo clima con «Ajustar clima».', 'placeholder': '21' }, en: { 'title': 'Temperature', 'description': 'Target temperature in °C. Climate only with “Set climate”.', 'placeholder': '21' } },},
                            humidity: {
                                type: 'integer',
                                title: 'Humedad',
                                description: 'Humedad objetivo 0-100%. Solo humidificador con «Fijar humedad».',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                visibleWhen: { field: 'entityId', domains: ['humidifier'], actions: ['set-humidity'] }
                            ,
                                i18n: { es: { 'title': 'Humedad', 'description': 'Humedad objetivo 0-100%. Solo humidificador con «Fijar humedad».' }, en: { 'title': 'Humidity', 'description': 'Target humidity 0-100%. Humidifier only with “Set humidity”.' } },},
                            percentage: {
                                type: 'integer',
                                title: 'Velocidad',
                                description: 'Velocidad del ventilador 0-100%. Solo ventilador con «Ajustar ventilador».',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                visibleWhen: { field: 'entityId', domains: ['fan'], actions: ['set-fan'] }
                            ,
                                i18n: { es: { 'title': 'Velocidad', 'description': 'Velocidad del ventilador 0-100%. Solo ventilador con «Ajustar ventilador».' }, en: { 'title': 'Speed', 'description': 'Fan speed 0-100%. Fan only with “Set fan”.' } },},
                            presetMode: {
                                type: 'string',
                                title: 'Modo preset',
                                description: 'Modo preset del ventilador (vacío = no cambiar). Solo ventilador con «Ajustar ventilador».',
                                ui: { component: 'input', type: 'text', placeholder: 'auto' },
                                visibleWhen: { field: 'entityId', domains: ['fan'], actions: ['set-fan'] }
                            ,
                                i18n: { es: { 'title': 'Modo preset', 'description': 'Modo preset del ventilador (vacío = no cambiar). Solo ventilador con «Ajustar ventilador».', 'placeholder': 'auto' }, en: { 'title': 'Preset mode', 'description': 'Fan preset mode (empty = keep). Fan only with “Set fan”.', 'placeholder': 'eco' } },},
                            volume: {
                                type: 'integer',
                                title: 'Volumen',
                                description: 'Volumen 0-100. Solo multimedia con «Fijar volumen».',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'fill-slider', unit: '%' },
                                visibleWhen: { field: 'entityId', domains: ['media_player'], actions: ['media-volume'] }
                            ,
                                i18n: { es: { 'title': 'Volumen', 'description': 'Volumen 0-100. Solo multimedia con «Fijar volumen».' }, en: { 'title': 'Volume', 'description': 'Volume 0-100. Media only with “Set volume”.' } },},
                            option: {
                                type: 'string',
                                title: 'Opción',
                                description: 'Opción a elegir. Solo selector con «Elegir opción».',
                                ui: { component: 'input', type: 'text', placeholder: 'Opción' },
                                visibleWhen: { field: 'entityId', domains: ['input_select', 'select'], actions: ['select-option'] }
                            ,
                                i18n: { es: { 'title': 'Opción', 'description': 'Opción a elegir. Solo selector con «Elegir opción».', 'placeholder': 'Opción' }, en: { 'title': 'Option', 'description': 'Option to select. Selector only with “Select option”.', 'placeholder': 'Option' } },},
                            value: {
                                type: 'number',
                                title: 'Valor',
                                description: 'Valor numérico. Solo número con «Fijar valor».',
                                ui: { component: 'input', type: 'number', placeholder: '21' },
                                visibleWhen: { field: 'entityId', domains: ['input_number', 'number'], actions: ['set-value'] }
                            ,
                                i18n: { es: { 'title': 'Valor', 'description': 'Valor numérico. Solo número con «Fijar valor».', 'placeholder': '21' }, en: { 'title': 'Value', 'description': 'Numeric value. Number only with “Set value”.', 'placeholder': '21' } },},
                            textValue: {
                                type: 'string',
                                title: 'Texto',
                                description: 'Texto a fijar. Solo texto con «Fijar texto».',
                                ui: { component: 'input', type: 'text', placeholder: 'Hola' },
                                visibleWhen: { field: 'entityId', domains: ['input_text', 'text'], actions: ['set-text'] }
                            ,
                                i18n: { es: { 'title': 'Texto', 'description': 'Texto a fijar. Solo texto con «Fijar texto».', 'placeholder': 'Hola' }, en: { 'title': 'Text', 'description': 'Text to set. Text only with “Set text”.', 'placeholder': 'Hello' } },},
                            datetime: {
                                type: 'string',
                                title: 'Fecha y hora',
                                description: 'Formato «AAAA-MM-DD HH:MM:SS». Solo fecha/hora con «Fijar fecha y hora».',
                                ui: { component: 'input', type: 'text', placeholder: '2026-12-10 21:00:00' },
                                visibleWhen: { field: 'entityId', domains: ['input_datetime'], actions: ['set-datetime'] }
                            ,
                                i18n: { es: { 'title': 'Fecha y hora', 'description': 'Formato «AAAA-MM-DD HH:MM:SS». Solo fecha/hora con «Fijar fecha y hora».', 'placeholder': '2026-12-10 21:00:00' }, en: { 'title': 'Date and time', 'description': 'Format “YYYY-MM-DD HH:MM:SS”. Date/time only with “Set date and time”.', 'placeholder': '2026-12-10 21:00:00' } },},
                            code: {
                                type: 'string',
                                title: 'Código',
                                description: 'PIN opcional de cerradura o alarma (vacío = sin código).',
                                ui: { component: 'input', type: 'text', placeholder: '1234' },
                                visibleWhen: { field: 'entityId', domains: ['lock', 'alarm_control_panel'] }
                            ,
                                i18n: { es: { 'title': 'Código', 'description': 'PIN opcional de cerradura o alarma (vacío = sin código).', 'placeholder': '1234' }, en: { 'title': 'Code', 'description': 'Optional lock or alarm PIN (empty = no code).', 'placeholder': '1234' } },},
                        },
                        required: ['entityId']
                    }
                },
                {
                    // Fuente de opciones para el campo Entidad (no se muestra: la llama la UI).
                    id: 'entity-list',
                    name: 'Listar entidades',
                    description: 'Devuelve las entidades de Home Assistant con sus acciones compatibles',
                    i18n: { es: { name: 'Listar entidades', description: 'Devuelve las entidades de Home Assistant con sus acciones compatibles' }, en: { name: 'List entities', description: 'Return the Home Assistant entities with their compatible actions' } },
                    icon: 'List',
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                        },
                        required: []
                    }
                },
                // ---- Alias heredados (ocultos): no se muestran en la biblioteca,
                // ---- pero siguen funcionando para no romper botones existentes.
                {
                    id: 'light',
                    name: 'Luz (clásico)',
                    description: 'Alias de «Entidad» para light.*',
                    i18n: { es: { name: 'Luz (clásico)', description: 'Alias de «Entidad» para light.*' }, en: { name: 'Light (legacy)', description: 'Alias of Entity for light.*' } },
                    icon: 'Lightbulb',
                    surface: 'control',
                    component: 'smart-home',
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    ...hiddenAlias,
                    states: [
                        { value: 'on', label: 'Encendida', icon: 'Lightbulb', i18n: { es: { label: 'Encendida' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Apagada', icon: 'LightbulbOff', i18n: { es: { label: 'Apagada' }, en: { label: 'Off' } } }
                    ],
                    variables: [{ name: 'homeassistantOn', type: 'bool', label: 'Entidad encendida', i18n: { es: { label: 'Entidad encendida' }, en: { label: 'Entity on' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Entidad',
                                description: 'Entidad de la luz (ej. light.salon)',
                                examples: ['light.salon'],
                                ui: { component: 'input', type: 'text', placeholder: 'light.salon' }
                            ,
                                i18n: { es: { 'title': 'Entidad', 'description': 'Entidad de la luz (ej. light.salon)', 'placeholder': 'light.salon' }, en: { 'title': 'Entity', 'description': 'Light entity (e.g. light.living_room)', 'placeholder': 'light.living_room' } },},
                            action: {
                                type: 'string',
                                title: 'Acción',
                                description: 'Acción a realizar sobre la luz',
                                enum: ['on', 'off', 'toggle'],
                                default: 'toggle',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'on', label: 'Encender' },
                                        { value: 'off', label: 'Apagar' },
                                        { value: 'toggle', label: 'Alternar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Acción', 'description': 'Acción a realizar sobre la luz', 'options': { 'on': 'Encender', 'off': 'Apagar', 'toggle': 'Alternar' } }, en: { 'title': 'Action', 'description': 'Action to perform on the light', 'options': { 'on': 'On', 'off': 'Off', 'toggle': 'Toggle' } } },},
                            brightness: {
                                type: 'integer',
                                title: 'Brillo',
                                description: 'Brillo de la luz (0-255). Solo para encender.',
                                minimum: 0,
                                maximum: 255,
                                ui: { component: 'input', type: 'number', placeholder: '255' }
                            ,
                                i18n: { es: { 'title': 'Brillo', 'description': 'Brillo de la luz (0-255). Solo para encender.', 'placeholder': '255' }, en: { 'title': 'Brightness', 'description': 'Light brightness (0-255). Only for turning on.', 'placeholder': '255' } },},
                            colorTemp: {
                                type: 'integer',
                                title: 'Temperatura de color',
                                description: 'Temperatura de color en kelvin. Solo para encender.',
                                minimum: 1000,
                                maximum: 10000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Temperatura de color', 'description': 'Temperatura de color en kelvin. Solo para encender.', 'placeholder': '4000' }, en: { 'title': 'Color temperature', 'description': 'Color temperature in kelvin. Only for turning on.', 'placeholder': '4000' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'scene',
                    name: 'Ambiente (clásico)',
                    description: 'Alias de «Entidad» → Activar para scene.*',
                    i18n: { es: { name: 'Ambiente (clásico)', description: 'Alias de «Entidad» → Activar para scene.*' }, en: { name: 'Ambience (legacy)', description: 'Alias of Entity - turn on for scene.*' } },
                    icon: 'Sparkles',
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Escena',
                                description: 'Entidad de la escena (ej. scene.pelicula)',
                                examples: ['scene.pelicula'],
                                ui: { component: 'input', type: 'text', placeholder: 'scene.pelicula' }
                            ,
                                i18n: { es: { 'title': 'Escena', 'description': 'Entidad de la escena (ej. scene.pelicula)', 'placeholder': 'scene.pelicula' }, en: { 'title': 'Scene', 'description': 'Scene entity (e.g. scene.movie)', 'placeholder': 'scene.movie' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'switch',
                    name: 'Interruptor (clásico)',
                    description: 'Alias de «Entidad» para switch.*',
                    i18n: { es: { name: 'Interruptor (clásico)', description: 'Alias de «Entidad» para switch.*' }, en: { name: 'Switch (legacy)', description: 'Alias of Entity for switch.*' } },
                    icon: 'Plug',
                    surface: 'control',
                    component: 'smart-home',
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    ...hiddenAlias,
                    states: [
                        { value: 'on', label: 'Encendido', icon: 'Plug', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Apagado', icon: 'PlugZap', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } }
                    ],
                    variables: [{ name: 'homeassistantOn', type: 'bool', label: 'Entidad encendida', i18n: { es: { label: 'Entidad encendida' }, en: { label: 'Entity on' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Entidad',
                                description: 'Entidad del interruptor (ej. switch.cafetera)',
                                examples: ['switch.cafetera'],
                                ui: { component: 'input', type: 'text', placeholder: 'switch.cafetera' }
                            ,
                                i18n: { es: { 'title': 'Entidad', 'description': 'Entidad del interruptor (ej. switch.cafetera)', 'placeholder': 'switch.cafetera' }, en: { 'title': 'Entity', 'description': 'Switch entity (e.g. switch.coffee_maker)', 'placeholder': 'switch.coffee_maker' } },},
                            action: {
                                type: 'string',
                                title: 'Acción',
                                description: 'Acción a realizar sobre el interruptor',
                                enum: ['on', 'off', 'toggle'],
                                default: 'toggle',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'on', label: 'Encender' },
                                        { value: 'off', label: 'Apagar' },
                                        { value: 'toggle', label: 'Alternar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Acción', 'description': 'Acción a realizar sobre el interruptor', 'options': { 'on': 'Encender', 'off': 'Apagar', 'toggle': 'Alternar' } }, en: { 'title': 'Action', 'description': 'Action to perform on the switch', 'options': { 'on': 'On', 'off': 'Off', 'toggle': 'Toggle' } } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'scene-activate',
                    name: 'Activar escena (clásico)',
                    description: 'Alias de «Entidad» → Activar',
                    i18n: { es: { name: 'Activar escena (clásico)', description: 'Alias de «Entidad» → Activar' }, en: { name: 'Activate scene (legacy)', description: 'Alias of Entity - turn on' } },
                    icon: 'Sparkles',
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Escena',
                                description: 'Entidad de la escena (ej. scene.atardecer)',
                                examples: ['scene.atardecer'],
                                ui: { component: 'input', type: 'text', placeholder: 'scene.atardecer' }
                            ,
                                i18n: { es: { 'title': 'Escena', 'description': 'Entidad de la escena (ej. scene.atardecer)', 'placeholder': 'scene.atardecer' }, en: { 'title': 'Scene', 'description': 'Scene entity (e.g. scene.sunset)', 'placeholder': 'scene.sunset' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'automation-trigger',
                    name: 'Disparar automatización (clásico)',
                    description: 'Alias de «Entidad» → Disparar',
                    i18n: { es: { name: 'Disparar automatización (clásico)', description: 'Alias de «Entidad» → Disparar' }, en: { name: 'Trigger automation (legacy)', description: 'Alias of Entity - trigger' } },
                    icon: 'Zap',
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Automatización',
                                description: 'Entidad de la automatización (ej. automation.buenos_dias)',
                                examples: ['automation.buenos_dias'],
                                ui: { component: 'input', type: 'text', placeholder: 'automation.buenos_dias' }
                            ,
                                i18n: { es: { 'title': 'Automatización', 'description': 'Entidad de la automatización (ej. automation.buenos_dias)', 'placeholder': 'automation.buenos_dias' }, en: { 'title': 'Automation', 'description': 'Automation entity (e.g. automation.good_morning)', 'placeholder': 'automation.good_morning' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'cover-control',
                    name: 'Persiana / Toldo (clásico)',
                    description: 'Alias de «Entidad» para cover.*',
                    i18n: { es: { name: 'Persiana / Toldo (clásico)', description: 'Alias de «Entidad» para cover.*' }, en: { name: 'Blind / awning (legacy)', description: 'Alias of Entity for cover.*' } },
                    icon: 'Blinds',
                    surface: 'control',
                    component: 'smart-home',
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Entidad',
                                description: 'Entidad de la persiana (ej. cover.salon)',
                                examples: ['cover.salon'],
                                ui: { component: 'input', type: 'text', placeholder: 'cover.salon' }
                            ,
                                i18n: { es: { 'title': 'Entidad', 'description': 'Entidad de la persiana (ej. cover.salon)', 'placeholder': 'cover.salon' }, en: { 'title': 'Entity', 'description': 'Blind entity (e.g. cover.living_room)', 'placeholder': 'cover.living_room' } },},
                            action: {
                                type: 'string',
                                title: 'Acción',
                                description: 'Acción a realizar',
                                enum: ['open', 'close', 'stop', 'set-position'],
                                default: 'open',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'open', label: 'Abrir' },
                                        { value: 'close', label: 'Cerrar' },
                                        { value: 'stop', label: 'Detener' },
                                        { value: 'set-position', label: 'Ir a posición' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Acción', 'description': 'Acción a realizar', 'options': { 'open': 'Abrir', 'close': 'Cerrar', 'stop': 'Detener', 'set-position': 'Ir a posición' } }, en: { 'title': 'Action', 'description': 'Action to perform', 'options': { 'open': 'Open', 'close': 'Close', 'stop': 'Stop', 'set-position': 'Go to position' } } },},
                            position: {
                                type: 'integer',
                                title: 'Posición',
                                description: 'Posición 0-100 (solo para Ir a posición)',
                                minimum: 0,
                                maximum: 100,
                                ui: { component: 'input', type: 'number', placeholder: '50' }
                            ,
                                i18n: { es: { 'title': 'Posición', 'description': 'Posición 0-100 (solo para Ir a posición)', 'placeholder': '50' }, en: { 'title': 'Position', 'description': 'Position 0-100 (only for Go to position)', 'placeholder': '50' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'climate-set',
                    name: 'Climatización (clásico)',
                    description: 'Alias de «Entidad» → Ajustar clima',
                    i18n: { es: { name: 'Climatización (clásico)', description: 'Alias de «Entidad» → Ajustar clima' }, en: { name: 'Climate (legacy)', description: 'Alias of Entity - set climate' } },
                    icon: 'Thermometer',
                    surface: 'control',
                    component: 'smart-home',
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Entidad',
                                description: 'Entidad del clima (ej. climate.salon)',
                                examples: ['climate.salon'],
                                ui: { component: 'input', type: 'text', placeholder: 'climate.salon' }
                            ,
                                i18n: { es: { 'title': 'Entidad', 'description': 'Entidad del clima (ej. climate.salon)', 'placeholder': 'climate.salon' }, en: { 'title': 'Entity', 'description': 'Climate entity (e.g. climate.living_room)', 'placeholder': 'climate.living_room' } },},
                            hvacMode: {
                                type: 'string',
                                title: 'Modo',
                                description: 'Modo HVAC (vacío = no cambiar)',
                                enum: ['off', 'heat', 'cool', 'auto', 'fan_only', 'dry'],
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'off', label: 'Apagado' },
                                        { value: 'heat', label: 'Calor' },
                                        { value: 'cool', label: 'Frío' },
                                        { value: 'auto', label: 'Automático' },
                                        { value: 'fan_only', label: 'Solo ventilador' },
                                        { value: 'dry', label: 'Deshumidificar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Modo', 'description': 'Modo HVAC (vacío = no cambiar)', 'options': { 'off': 'Apagado', 'heat': 'Calor', 'cool': 'Frío', 'auto': 'Automático', 'fan_only': 'Solo ventilador', 'dry': 'Deshumidificar' } }, en: { 'title': 'Mode', 'description': 'HVAC mode (empty = keep)', 'options': { 'off': 'Off', 'heat': 'Heat', 'cool': 'Cool', 'auto': 'Automatic', 'fan_only': 'Fan only', 'dry': 'Dry' } } },},
                            temperature: {
                                type: 'number',
                                title: 'Temperatura',
                                description: 'Temperatura objetivo en °C (vacío = no cambiar)',
                                minimum: 5,
                                maximum: 35,
                                ui: { component: 'input', type: 'number', placeholder: '21' }
                            ,
                                i18n: { es: { 'title': 'Temperatura', 'description': 'Temperatura objetivo en °C (vacío = no cambiar)', 'placeholder': '21' }, en: { 'title': 'Temperature', 'description': 'Target temperature in °C (empty = keep)', 'placeholder': '21' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'sensor-value',
                    name: 'Leer sensor (clásico)',
                    description: 'Alias de «Entidad» → Leer estado',
                    i18n: { es: { name: 'Leer sensor (clásico)', description: 'Alias de «Entidad» → Leer estado' }, en: { name: 'Read sensor (legacy)', description: 'Alias of Entity - read state' } },
                    icon: 'Gauge',
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 30000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    ...hiddenAlias,
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Entidad',
                                description: 'Entidad del sensor (ej. sensor.temperatura_salon)',
                                examples: ['sensor.temperatura_salon'],
                                ui: { component: 'input', type: 'text', placeholder: 'sensor.temperatura_salon' }
                            ,
                                i18n: { es: { 'title': 'Entidad', 'description': 'Entidad del sensor (ej. sensor.temperatura_salon)', 'placeholder': 'sensor.temperatura_salon' }, en: { 'title': 'Entity', 'description': 'Sensor entity (e.g. sensor.living_room_temperature)', 'placeholder': 'sensor.living_room_temperature' } },}
                        },
                        required: ['entityId']
                    }
                },
                {
                    id: 'get-state',
                    name: 'Estado de entidad (clásico)',
                    description: 'Alias de «Entidad» → Leer estado',
                    i18n: { es: { name: 'Estado de entidad (clásico)', description: 'Alias de «Entidad» → Leer estado' }, en: { name: 'Entity state (legacy)', description: 'Alias of Entity - read state' } },
                    icon: 'Activity',
                    surface: 'control',
                    component: 'smart-home',
                    dynamic: true,
                    pollMs: 15000,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                    ...hiddenAlias,
                    states: [
                        { value: 'on', label: 'Encendido', icon: 'ToggleRight', i18n: { es: { label: 'Encendido' }, en: { label: 'On' } } },
                        { value: 'off', label: 'Apagado', icon: 'ToggleLeft', i18n: { es: { label: 'Apagado' }, en: { label: 'Off' } } }
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            entityId: {
                                type: 'string',
                                title: 'Entidad',
                                description: 'Cualquier entidad (ej. light.salon, switch.cafetera, sensor.temperatura)',
                                examples: ['light.salon'],
                                ui: { component: 'input', type: 'text', placeholder: 'light.salon' }
                            ,
                                i18n: { es: { 'title': 'Entidad', 'description': 'Cualquier entidad (ej. light.salon, switch.cafetera, sensor.temperatura)', 'placeholder': 'light.salon' }, en: { 'title': 'Entity', 'description': 'Any entity (e.g. light.living_room, switch.coffee_maker, sensor.temperature)', 'placeholder': 'light.living_room' } },}
                        },
                        required: ['entityId']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('entity', this.executeEntityAction.bind(this))
        handlers.set('entity-list', this.executeEntityListAction.bind(this))
        // Alias heredados: delegan en la acción unificada.
        handlers.set('light', async (p, c) => this.executeEntityAction({ ...p, action: p?.action ?? 'toggle' }, c))
        handlers.set('switch', async (p, c) => this.executeEntityAction({ ...p, action: p?.action ?? 'toggle' }, c))
        handlers.set('cover-control', async (p, c) => this.executeEntityAction({ ...p, action: p?.action ?? 'open' }, c))
        handlers.set('scene', async (p, c) => this.executeEntityAction({ ...p, action: 'activate' }, c))
        handlers.set('scene-activate', async (p, c) => this.executeEntityAction({ ...p, action: 'activate' }, c))
        handlers.set('automation-trigger', async (p, c) => this.executeEntityAction({ ...p, action: 'trigger' }, c))
        handlers.set('climate-set', async (p, c) => this.executeEntityAction({ ...p, action: 'set-climate' }, c))
        handlers.set('sensor-value', async (p, c) => this.executeEntityAction({ ...p, action: 'read' }, c))
        handlers.set('get-state', async (p, c) => this.executeEntityAction({ ...p, action: 'read' }, c))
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

    private requireConnection(params: any): { baseUrl: string; token: string } {
        // Conexión con fallback a los ajustes del plugin (sin exigir entidad:
        // la usa entity-list para descubrir entidades).
        const baseUrl = params?.baseUrl ?? this.setting('baseUrl')
        const token = params?.token ?? this.setting('token')
        if (!baseUrl) throw new Error('La URL base es obligatoria: ponla en los ajustes del plugin (⋯) o en baseUrl, ej. http://homeassistant.local:8123')
        if (!token) throw new Error('El token de acceso es obligatorio: ponlo en los ajustes del plugin (⋯) o en token')
        return { baseUrl: normalizeBaseUrl(String(baseUrl)), token: String(token) }
    }

    private requireBaseParams(params: any): { baseUrl: string; token: string; entityId: string } {
        // Los parámetros de la acción tienen prioridad; si faltan, se usan los ajustes del plugin.
        const { baseUrl, token } = this.requireConnection(params)
        const entityId = params?.entityId
        if (!entityId) throw new Error('La entidad (entityId) es obligatoria, ej. light.salon')
        return { baseUrl, token, entityId: String(entityId) }
    }

    private async callService(
        baseUrl: string,
        token: string,
        domain: string,
        service: string,
        entityId: string,
        extraData: Record<string, unknown> = {}
    ): Promise<void> {
        const url = `${baseUrl}/api/services/${domain}/${service}`
        const body = JSON.stringify({ entity_id: entityId, ...extraData })
        let response: Response
        try {
            response = await fetchWithTimeout(url, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body
            })
        } catch (error) {
            throw toConnectionError(error, baseUrl)
        }
        if (response.status === 401) {
            throw new Error('Token inválido o sin autorización (401): revisa el long-lived access token de Home Assistant')
        }
        if (response.status === 404) {
            throw new Error(`Entidad no encontrada (404): "${entityId}" no existe en Home Assistant`)
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 300)
            throw new Error(`Home Assistant devolvió el error ${response.status} al llamar a ${domain}.${service}${detail ? `: ${detail}` : ''}`)
        }
    }

    private async readState(baseUrl: string, token: string, entityId: string): Promise<any | null> {
        try {
            const response = await fetchWithTimeout(`${baseUrl}/api/states/${entityId}`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` }
            })
            if (!response.ok) return null
            return await response.json().catch(() => null)
        } catch {
            return null
        }
    }

    /**
     * Lee el estado hasta que refleja la acción (`want`) o se agota el
     * margen (~1s). Sin esto, la lectura inmediata tras `toggle`/`turn_on`
     * suele devolver el estado PREVIO (HA lo aplica de forma asíncrona) y
     * el icono publicado quedaba invertido de forma persistente.
     * - `want: 'on'|'off'` = estado discreto esperado (on/off, open/closed y
     *   modos hvac se normalizan con los mismos mapeos del resultado).
     * - `want: null` + `notRaw` = alternancia: vale cualquier lectura
     *   distinta de la previa.
     * - Sin expectativa (`want` y `notRaw` nulos) = primera lectura válida.
     * Devuelve la última lectura válida (o null): nunca inventa un estado.
     */
    private async readSettled(
        baseUrl: string,
        token: string,
        entityId: string,
        opts: { want?: 'on' | 'off' | null; notRaw?: string | null } = {},
        tries = 4,
        delayMs = 250
    ): Promise<any | null> {
        const { want = null, notRaw = null } = opts
        let last: any | null = null
        for (let i = 0; i < tries; i++) {
            const st = await this.readState(baseUrl, token, entityId)
            if (st) {
                last = st
                const raw = String(st?.state ?? '')
                if (want == null && notRaw == null) return st
                if (want != null && (
                    raw === want ||
                    coverDiscreteState(raw, '', undefined) === want ||
                    climateDiscreteState(raw) === want
                )) return st
                if (want == null && notRaw != null && raw !== notRaw) return st
            }
            if (i < tries - 1) await sleep(delayMs)
        }
        return last
    }

    private hasValue(v: unknown): boolean {
        return v !== undefined && v !== null && v !== ''
    }

    /** Acciones de «Entidad» válidas por dominio (las muestra entity-list y las aplica executeEntityAction). */
    public static supportedActionsFor(domain: string): string[] {
        const d = String(domain ?? '').trim().toLowerCase()
        if (d in HA_DOMAIN_ACTIONS) return [...HA_DOMAIN_ACTIONS[d]]
        if (READ_ONLY_DOMAINS.has(d)) return ['read']
        return ['toggle', 'on', 'off', 'read']
    }

    /** Descubre entidades (GET /api/states) con sus acciones compatibles. Fuente de `optionsFrom`. */
    private async executeEntityListAction(params: any, _context: any): Promise<any> {
        const { baseUrl, token } = this.requireConnection(params)
        this.context.log('info', `Home Assistant: listar entidades en ${baseUrl}`, { token: maskToken(token) })
        let response: Response
        try {
            response = await fetchWithTimeout(`${baseUrl}/api/states`, {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` }
            })
        } catch (error) {
            throw toConnectionError(error, baseUrl)
        }
        if (response.status === 401) {
            throw new Error('Token inválido o sin autorización (401): revisa el long-lived access token de Home Assistant')
        }
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 200)
            throw new Error(`Home Assistant devolvió el error ${response.status} al listar entidades${detail ? `: ${detail}` : ''}`)
        }
        const states: any[] = await response.json().catch(() => [])
        const options = (Array.isArray(states) ? states : [])
            .filter((s) => s && typeof s.entity_id === 'string')
            .map((s) => {
                const entityId: string = s.entity_id
                const domain = domainOf(entityId)
                const state = s.state ?? 'unknown'
                const friendly = s.attributes?.friendly_name
                return {
                    value: entityId,
                    label: friendly && friendly !== entityId ? `${friendly} (${entityId})` : entityId,
                    domain,
                    state: String(state),
                    actions: HomeAssistantPlugin.supportedActionsFor(domain)
                }
            })
            .sort((a, b) => a.value.localeCompare(b.value))
        this.context.log('info', `Home Assistant: ${options.length} entidades encontradas`)
        return { success: true, count: options.length, options, action: 'entity-list' }
    }

    /** Acción unificada: deduce el dominio del entity_id y llama al servicio que toca. */
    private async executeEntityAction(params: any, _context: any): Promise<any> {
        const { baseUrl, token, entityId } = this.requireBaseParams(params)
        const domain = domainOf(entityId)
        if (!domain || !entityId.includes('.')) {
            throw new Error(`Entidad no válida: "${entityId}". Usa el formato dominio.nombre, ej. light.salon, cover.salon, climate.salon`)
        }
        const action: string = params?.action ?? 'toggle'

        // ---- Solo lectura (vale para cualquier dominio, único camino para sensores).
        if (action === 'read') {
            this.context.log('info', `Home Assistant: leer ${entityId} en ${baseUrl}`, { token: maskToken(token) })
            const full = await this.readState(baseUrl, token, entityId)
            if (!full) {
                throw new Error(`No se pudo leer "${entityId}": no existe o no responde (revisa la entidad)`)
            }
            const raw: string = String(full.state ?? 'unknown')
            const discreteState = raw === 'on' ? 'on' : raw === 'off' ? 'off' : raw
            return { success: true, entityId, domain, state: discreteState, rawState: raw, fullState: full, attributes: full.attributes ?? null, action: 'read' }
        }

        // ---- Sensores y dominios de solo lectura.
        if (READ_ONLY_DOMAINS.has(domain)) {
            throw new Error(`"${entityId}" es de solo lectura: usa la acción «Leer estado» en lugar de "${action}"`)
        }

        // ---- Guardas cruzadas: mensaje dirigido al dominio correcto (antes
        // ---- de la validación genérica, para conservar la ayuda concreta).
        if (['open', 'close', 'stop', 'set-position', 'set-tilt'].includes(action) && domain !== 'cover') {
            throw new Error(`«${action}» solo vale para cover.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'press' && domain !== 'button' && domain !== 'input_button') {
            throw new Error(`«Pulsar» solo vale para button.* e input_button.*: "${entityId}" es del dominio ${domain}`)
        }
        if (['lock', 'unlock', 'open-lock'].includes(action) && domain !== 'lock') {
            throw new Error(`«${action}» solo vale para lock.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('media-') && domain !== 'media_player') {
            throw new Error(`«${action}» solo vale para media_player.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('vacuum-') && domain !== 'vacuum') {
            throw new Error(`«${action}» solo vale para vacuum.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-fan' && domain !== 'fan') {
            throw new Error(`«Ajustar ventilador» solo vale para fan.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-humidity' && domain !== 'humidifier') {
            throw new Error(`«Fijar humedad» solo vale para humidifier.*: "${entityId}" es del dominio ${domain}`)
        }
        if (['set-value', 'increment', 'decrement', 'reset-counter'].includes(action) && domain !== 'input_number' && domain !== 'number' && domain !== 'counter') {
            throw new Error(`«${action}» solo vale para input_number/number/counter: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('select-') && domain !== 'input_select' && domain !== 'select') {
            throw new Error(`«${action}» solo vale para input_select/select: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-text' && domain !== 'input_text' && domain !== 'text') {
            throw new Error(`«Fijar texto» solo vale para input_text/text: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-datetime' && domain !== 'input_datetime') {
            throw new Error(`«Fijar fecha y hora» solo vale para input_datetime.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('timer-') && domain !== 'timer') {
            throw new Error(`«${action}» solo vale para timer.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('alarm-') && domain !== 'alarm_control_panel') {
            throw new Error(`«${action}» solo vale para alarm_control_panel.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-climate' && domain !== 'climate') {
            throw new Error(`«Ajustar clima» solo vale para climate.*: "${entityId}" es del dominio ${domain}`)
        }
        if ((action === 'activate' && domain !== 'scene' && domain !== 'script' && domain !== 'automation') || (action === 'trigger' && domain !== 'automation')) {
            throw new Error(`«${action}» no vale para "${entityId}" (dominio ${domain}): las escenas se activan y las automatizaciones se disparan`)
        }
        if (domain === 'climate' && action !== 'set-climate') {
            throw new Error(`"${entityId}" es climatización: usa «Ajustar clima» con modo o temperatura en lugar de "${action}"`)
        }

        // ---- Validación genérica por dominio (incluye alias heredados).
        const allowed = HomeAssistantPlugin.supportedActionsFor(domain)
        const deprecated: string[] = DEPRECATED_ACTION_ALIASES[domain] ?? []
        if (!allowed.includes(action) && !deprecated.includes(action)) {
            throw new Error(`Acción no válida: "${action}" para "${entityId}" (dominio ${domain}). Acciones válidas: ${allowed.join(', ')}.`)
        }

        // ---- Parámetros fuera de ámbito: cada campo solo vale para su
        // ---- dominio/acción (evita 400 de HA y campos sin sentido en la UI).
        this.assertParamScope(domain, action, params, entityId)

        // ---- Escenas y scripts: solo activar.
        if (domain === 'scene' || domain === 'script') {
            this.context.log('info', `Home Assistant: activar ${entityId} en ${baseUrl}`, { token: maskToken(token) })
            await this.callService(baseUrl, token, domain, 'turn_on', entityId)
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action: 'activate', service: `${domain}.turn_on`, state }
        }

        // ---- Automatizaciones: disparar o habilitar/deshabilitar.
        if (domain === 'automation') {
            if (action === 'trigger' || action === 'activate') {
                this.context.log('info', `Home Assistant: disparar automatización ${entityId} en ${baseUrl}`, { token: maskToken(token) })
                await this.callService(baseUrl, token, 'automation', 'trigger', entityId)
                const state = await this.readState(baseUrl, token, entityId)
                return { success: true, entityId, domain, action: 'trigger', service: 'automation.trigger', state }
            }
            const service = action === 'on' ? 'turn_on' : action === 'off' ? 'turn_off' : 'toggle'
            this.context.log('info', `Home Assistant: automatización ${service} ${entityId} en ${baseUrl}`, { token: maskToken(token) })
            await this.callService(baseUrl, token, 'automation', service, entityId)
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action, service: `automation.${service}`, state }
        }

        // ---- Clima: solo ajustar modo/temperatura.
        if (domain === 'climate') {
            return this.applyClimate(baseUrl, token, entityId, params)
        }

        // ---- Persianas / toldos / cortinas.
        if (domain === 'cover') {
            return this.applyCover(baseUrl, token, entityId, action, params)
        }

        // ---- Botones momentáneos (button.*, input_button.*): solo pulsar.
        if (domain === 'button' || domain === 'input_button') {
            this.context.log('info', `Home Assistant: pulsar ${entityId} en ${baseUrl}`, { token: maskToken(token) })
            await this.callService(baseUrl, token, domain, 'press', entityId)
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action: 'press', service: `${domain}.press`, state }
        }

        // ---- Cerraduras.
        if (domain === 'lock') {
            return this.applyLock(baseUrl, token, entityId, action, params)
        }

        // ---- Multimedia.
        if (domain === 'media_player') {
            return this.applyMedia(baseUrl, token, entityId, action, params)
        }

        // ---- Aspiradoras.
        if (domain === 'vacuum') {
            return this.applyVacuum(baseUrl, token, entityId, action, params)
        }

        // ---- Ventilador: on/off/toggle genérico o ajuste de velocidad.
        if (domain === 'fan' && action === 'set-fan') {
            return this.applyFan(baseUrl, token, entityId, params)
        }

        // ---- Humidificador: fijar humedad.
        if (domain === 'humidifier' && action === 'set-humidity') {
            return this.applyHumidifier(baseUrl, token, entityId, params)
        }

        // ---- Números y contadores.
        if (domain === 'input_number' || domain === 'number' || domain === 'counter') {
            return this.applyNumberLike(baseUrl, token, entityId, domain, action, params)
        }

        // ---- Selectores.
        if (domain === 'input_select' || domain === 'select') {
            return this.applySelect(baseUrl, token, entityId, domain, action, params)
        }

        // ---- Textos.
        if (domain === 'input_text' || domain === 'text') {
            return this.applyTextEntity(baseUrl, token, entityId, domain, action, params)
        }

        // ---- Fecha/hora.
        if (domain === 'input_datetime') {
            return this.applyDatetime(baseUrl, token, entityId, params)
        }

        // ---- Temporizadores.
        if (domain === 'timer') {
            return this.applyTimer(baseUrl, token, entityId, action, params)
        }

        // ---- Alarmas.
        if (domain === 'alarm_control_panel') {
            return this.applyAlarm(baseUrl, token, entityId, action, params)
        }

        // ---- Guardas cruzadas con mensaje dirigido al dominio correcto.
        if (['open', 'close', 'stop', 'set-position', 'set-tilt'].includes(action)) {
            throw new Error(`«${action}» solo vale para cover.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'press') {
            throw new Error(`«Pulsar» solo vale para button.* e input_button.*: "${entityId}" es del dominio ${domain}`)
        }
        if (['lock', 'unlock', 'open-lock'].includes(action)) {
            throw new Error(`«${action}» solo vale para lock.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('media-')) {
            throw new Error(`«${action}» solo vale para media_player.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('vacuum-')) {
            throw new Error(`«${action}» solo vale para vacuum.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-fan') {
            throw new Error(`«Ajustar ventilador» solo vale para fan.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-humidity') {
            throw new Error(`«Fijar humedad» solo vale para humidifier.*: "${entityId}" es del dominio ${domain}`)
        }
        if (['set-value', 'increment', 'decrement', 'reset-counter'].includes(action)) {
            throw new Error(`«${action}» solo vale para input_number/number/counter: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('select-')) {
            throw new Error(`«${action}» solo vale para input_select/select: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-text') {
            throw new Error(`«Fijar texto» solo vale para input_text/text: "${entityId}" es del dominio ${domain}`)
        }
        if (action === 'set-datetime') {
            throw new Error(`«Fijar fecha y hora» solo vale para input_datetime.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('timer-')) {
            throw new Error(`«${action}» solo vale para timer.*: "${entityId}" es del dominio ${domain}`)
        }
        if (action.startsWith('alarm-')) {
            throw new Error(`«${action}» solo vale para alarm_control_panel.*: "${entityId}" es del dominio ${domain}`)
        }
        if (['activate', 'trigger', 'set-climate'].includes(action)) {
            throw new Error(`«${action}» no vale para "${entityId}" (dominio ${domain}): las escenas se activan, las automatizaciones se disparan y el clima se ajusta`)
        }

        // ---- Resto (light, switch, fan, input_boolean, group y genéricos):
        // ---- encender / apagar / alternar con el servicio del propio dominio.
        if (!['on', 'off', 'toggle'].includes(action)) {
            throw new Error(`Acción no válida para "${entityId}": usa on, off o toggle (o «Leer estado» para consultar)`)
        }
        const service = action === 'on' ? 'turn_on' : action === 'off' ? 'turn_off' : 'toggle'
        const serviceData: Record<string, unknown> = {}
        if (domain === 'light' && (service === 'turn_on' || service === 'toggle')) {
            if (this.hasValue(params?.brightness)) {
                const brightness = Number(params.brightness)
                if (!Number.isInteger(brightness) || brightness < 0 || brightness > 255) {
                    throw new Error('El brillo (brightness) debe ser un entero entre 0 y 255')
                }
                serviceData.brightness = brightness
            }
            if (this.hasValue(params?.color)) {
                const rgb = hexToRgb(params.color)
                if (!rgb) {
                    throw new Error('El color debe ser un hexadecimal válido tipo #ff8800')
                }
                serviceData.rgb_color = rgb
            }
            if (this.hasValue(params?.colorTemp)) {
                const colorTemp = Number(params.colorTemp)
                if (!Number.isInteger(colorTemp) || colorTemp < 1000 || colorTemp > 10000) {
                    throw new Error('La temperatura de color (colorTemp) debe ser un entero en kelvin (1000-10000)')
                }
                serviceData.color_temp_kelvin = colorTemp
            }
        }
        if (domain === 'light' && (service === 'turn_on' || service === 'turn_off' || service === 'toggle')) {
            if (this.hasValue(params?.transition)) {
                const transition = Number(params.transition)
                if (!Number.isFinite(transition) || transition < 0 || transition > 300) {
                    throw new Error('La transición (transition) debe estar entre 0 y 300 segundos')
                }
                serviceData.transition = transition
            }
        }

        this.context.log('info', `Home Assistant: ${domain} ${action} ${entityId} en ${baseUrl}`, { token: maskToken(token) })
        // Pre-lectura para `toggle`: sirve de referencia para detectar el
        // cambio (la lectura posterior debe diferir de esta).
        const preToggle = action === 'toggle' ? await this.readState(baseUrl, token, entityId) : null
        const preRaw = preToggle ? String(preToggle?.state ?? '') : null
        await this.callService(baseUrl, token, domain, service, entityId, serviceData)
        this.context.log('info', `Home Assistant: ${entityId} -> ${service} OK`)
        // Lectura asentada: HA aplica la orden de forma asíncrona y la
        // lectura inmediata suele traer el estado PREVIO, que se publicaba
        // como definitivo y dejaba el icono invertido hasta la próxima
        // pulsación. Se espera hasta ~1s a ver el estado esperado.
        let state: any | null
        if (action === 'toggle') {
            state = await this.readSettled(baseUrl, token, entityId, preRaw != null ? { notRaw: preRaw } : {})
        } else {
            state = await this.readSettled(baseUrl, token, entityId, { want: action === 'on' ? 'on' : 'off' })
        }
        const discreteState = state?.state === 'on' ? 'on' : state?.state === 'off' ? 'off' : action
        return { success: true, entityId, domain, action, state, discreteState, service: `${domain}.${service}` }
    }

    /**
     * Cada parámetro extra solo vale para su dominio/acción. Sin esta guarda,
     * la UI podía enviar (o un botón antiguo conservar) p. ej. `brightness`
     * a un `button.*`, y HA devolvía un 400 críptico. Aquí el error dice
     * dónde sí vale el campo.
     */
    private assertParamScope(domain: string, action: string, params: any, entityId: string): void {
        const has = (v: unknown) => this.hasValue(v)
        const lightAction = ['on', 'toggle'].includes(action)
        const lightTransitionAction = ['on', 'off', 'toggle'].includes(action)
        if ((has(params?.brightness) || has(params?.color) || has(params?.colorTemp)) && !(domain === 'light' && lightAction)) {
            throw new Error(`Brillo, color y temperatura de color solo aplican a light.* al encender: quítalos para "${entityId}"`)
        }
        if (has(params?.transition) && !(domain === 'light' && lightTransitionAction)) {
            throw new Error(`La transición solo aplica a light.*: quítala para "${entityId}"`)
        }
        if (has(params?.position) && !(domain === 'cover' && action === 'set-position')) {
            throw new Error(`La posición solo aplica a cover.* con «Ir a posición»: quítala para "${entityId}"`)
        }
        if (has(params?.tilt) && !(domain === 'cover' && action === 'set-tilt')) {
            throw new Error(`La inclinación solo aplica a cover.* con «Inclinar»: quítala para "${entityId}"`)
        }
        if ((has(params?.hvacMode) || has(params?.temperature)) && !(domain === 'climate' && action === 'set-climate')) {
            throw new Error(`Modo y temperatura solo aplican a climate.* con «Ajustar clima»: quítalos para "${entityId}"`)
        }
        if (has(params?.humidity) && !(domain === 'humidifier' && action === 'set-humidity')) {
            throw new Error(`La humedad solo aplica a humidifier.* con «Fijar humedad»: quítala para "${entityId}"`)
        }
        if ((has(params?.percentage) || has(params?.presetMode)) && !(domain === 'fan' && action === 'set-fan')) {
            throw new Error(`Velocidad y preset solo aplican a fan.* con «Ajustar ventilador»: quítalos para "${entityId}"`)
        }
        if (has(params?.volume) && !(domain === 'media_player' && action === 'media-volume')) {
            throw new Error(`El volumen solo aplica a media_player.* con «Fijar volumen»: quítalo para "${entityId}"`)
        }
        if (has(params?.option) && !((domain === 'input_select' || domain === 'select') && action === 'select-option')) {
            throw new Error(`La opción solo aplica a input_select/select con «Elegir opción»: quítala para "${entityId}"`)
        }
        if (has(params?.value) && !((domain === 'input_number' || domain === 'number') && action === 'set-value')) {
            throw new Error(`El valor solo aplica a input_number/number con «Fijar valor»: quítalo para "${entityId}"`)
        }
        if (has(params?.textValue) && !((domain === 'input_text' || domain === 'text') && action === 'set-text')) {
            throw new Error(`El texto solo aplica a input_text/text con «Fijar texto»: quítalo para "${entityId}"`)
        }
        if (has(params?.datetime) && !(domain === 'input_datetime' && action === 'set-datetime')) {
            throw new Error(`La fecha y hora solo aplica a input_datetime.* con «Fijar fecha y hora»: quítala para "${entityId}"`)
        }
        if (has(params?.code) && domain !== 'lock' && domain !== 'alarm_control_panel') {
            throw new Error(`El código solo aplica a lock.* y alarm_control_panel.*: quítalo para "${entityId}"`)
        }
    }

    private async applyCover(baseUrl: string, token: string, entityId: string, action: string, params: any): Promise<any> {
        // on/off como alias heredados de abrir/cerrar (los botones antiguos
        // siguen funcionando aunque la UI ya no los ofrezca).
        const normalized = action === 'on' ? 'open' : action === 'off' ? 'close' : action
        const serviceMap: Record<string, string> = { open: 'open_cover', close: 'close_cover', stop: 'stop_cover', toggle: 'toggle', 'set-position': 'set_cover_position', 'set-tilt': 'set_cover_tilt_position' }
        const service = serviceMap[normalized]
        if (!service) {
            throw new Error(`Acción de persiana no válida: "${action}". Usa open, close, stop, set-position, set-tilt o toggle.`)
        }
        const extraData: Record<string, unknown> = {}
        if (normalized === 'set-position') {
            const position = Number(params?.position)
            if (!Number.isInteger(position) || position < 0 || position > 100) {
                throw new Error('La posición (position) debe ser un entero entre 0 y 100 para set-position')
            }
            extraData.position = position
        }
        if (normalized === 'set-tilt') {
            const tilt = Number(params?.tilt)
            if (!Number.isInteger(tilt) || tilt < 0 || tilt > 100) {
                throw new Error('La inclinación (tilt) debe ser un entero entre 0 y 100 para set-tilt')
            }
            extraData.tilt_position = tilt
        }
        this.context.log('info', `Home Assistant: persiana ${normalized} ${entityId} en ${baseUrl}`, { token: maskToken(token) })
        await this.callService(baseUrl, token, 'cover', service, entityId, extraData)
        this.context.log('info', `Home Assistant: persiana ${entityId} -> ${service} OK`)
        // Lectura asentada: el estado tarda en reflejar la orden; sin esperar,
        // el icono publicado era el previo (invertido persistente).
        let state: any | null
        if (normalized === 'open') {
            state = await this.readSettled(baseUrl, token, entityId, { want: 'on' })
        } else if (normalized === 'close') {
            state = await this.readSettled(baseUrl, token, entityId, { want: 'off' })
        } else if (normalized === 'set-position') {
            const p = Number(params?.position)
            state = await this.readSettled(baseUrl, token, entityId, Number.isFinite(p) ? { want: p > 0 ? 'on' : 'off' } : {})
        } else if (normalized === 'toggle') {
            const pre = await this.readState(baseUrl, token, entityId)
            const preRaw = pre ? String(pre?.state ?? '') : null
            state = await this.readSettled(baseUrl, token, entityId, preRaw != null ? { notRaw: preRaw } : {})
        } else {
            state = await this.readState(baseUrl, token, entityId)
        }
        return { success: true, entityId, domain: 'cover', action: normalized, service: `cover.${service}`, state, discreteState: coverDiscreteState(state?.state, normalized, params?.position) }
    }

    private async applyClimate(baseUrl: string, token: string, entityId: string, params: any): Promise<any> {
        const hvacMode = params?.hvacMode
        const temperature = params?.temperature
        if (!this.hasValue(hvacMode) && !this.hasValue(temperature)) {
            throw new Error('Indica al menos hvacMode o temperature para climatización')
        }
        const applied: string[] = []
        if (this.hasValue(hvacMode)) {
            if (!['off', 'heat', 'cool', 'auto', 'fan_only', 'dry'].includes(hvacMode)) {
                throw new Error(`Modo HVAC no válido: "${hvacMode}". Usa off, heat, cool, auto, fan_only o dry.`)
            }
            this.context.log('info', `Home Assistant: clima ${entityId} modo ${hvacMode}`, { token: maskToken(token) })
            await this.callService(baseUrl, token, 'climate', 'set_hvac_mode', entityId, { hvac_mode: hvacMode })
            applied.push(`climate.set_hvac_mode(${hvacMode})`)
        }
        if (this.hasValue(temperature)) {
            const temp = Number(temperature)
            if (!Number.isFinite(temp) || temp < 5 || temp > 35) {
                throw new Error('La temperatura (temperature) debe estar entre 5 y 35 °C')
            }
            await this.callService(baseUrl, token, 'climate', 'set_temperature', entityId, { temperature: temp })
            applied.push(`climate.set_temperature(${temp})`)
        }
        this.context.log('info', `Home Assistant: clima ${entityId} actualizado: ${applied.join(', ')}`)
        // Lectura asentada: el modo tarda en reflejarse; sin esperar, el
        // icono publicado era el previo (invertido persistente).
        const wantClimate = this.hasValue(hvacMode) ? (hvacMode === 'off' ? 'off' as const : 'on' as const) : null
        const state = await this.readSettled(baseUrl, token, entityId, wantClimate != null ? { want: wantClimate } : {})
        return { success: true, entityId, domain: 'climate', action: 'set-climate', applied, state, discreteState: climateDiscreteState(state?.state) }
    }

    private codeData(params: any): Record<string, unknown> {
        if (this.hasValue(params?.code)) {
            const code = String(params.code)
            if (code.length > 64) throw new Error('El código no puede superar 64 caracteres')
            return { code }
        }
        return {}
    }

    private async applyLock(baseUrl: string, token: string, entityId: string, action: string, params: any): Promise<any> {
        const serviceMap: Record<string, string> = { lock: 'lock', unlock: 'unlock', 'open-lock': 'open' }
        const service = serviceMap[action]
        if (!service) {
            throw new Error(`Acción de cerradura no válida: "${action}". Usa lock, unlock u open-lock.`)
        }
        const extra = this.codeData(params)
        this.context.log('info', `Home Assistant: cerradura ${action} ${entityId} en ${baseUrl}`, { token: maskToken(token) })
        await this.callService(baseUrl, token, 'lock', service, entityId, extra)
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'lock', action, service: `lock.${service}`, state }
    }

    private async applyMedia(baseUrl: string, token: string, entityId: string, action: string, params: any): Promise<any> {
        const serviceMap: Record<string, string> = {
            on: 'turn_on',
            off: 'turn_off',
            toggle: 'toggle',
            'media-play': 'media_play',
            'media-pause': 'media_pause',
            'media-stop': 'media_stop',
            'media-next': 'media_next_track',
            'media-prev': 'media_previous_track',
            'media-volume': 'volume_set',
            'media-mute': 'volume_mute',
            'media-unmute': 'volume_mute'
        }
        const service = serviceMap[action]
        if (!service) {
            throw new Error(`Acción multimedia no válida: "${action}".`)
        }
        const extra: Record<string, unknown> = {}
        if (action === 'media-volume') {
            const volume = Number(params?.volume)
            if (!Number.isInteger(volume) || volume < 0 || volume > 100) {
                throw new Error('El volumen (volume) debe ser un entero entre 0 y 100')
            }
            extra.volume_level = volume / 100
        }
        if (action === 'media-mute') extra.is_volume_muted = true
        if (action === 'media-unmute') extra.is_volume_muted = false
        this.context.log('info', `Home Assistant: multimedia ${action} ${entityId} en ${baseUrl}`, { token: maskToken(token) })
        await this.callService(baseUrl, token, 'media_player', service, entityId, extra)
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'media_player', action, service: `media_player.${service}`, state }
    }

    private async applyVacuum(baseUrl: string, token: string, entityId: string, action: string, params: any): Promise<any> {
        void params
        const serviceMap: Record<string, string> = {
            'vacuum-start': 'start',
            'vacuum-pause': 'pause',
            'vacuum-stop': 'stop',
            'vacuum-home': 'return_to_base',
            'vacuum-locate': 'locate',
            'vacuum-spot': 'clean_spot'
        }
        const service = serviceMap[action]
        if (!service) {
            throw new Error(`Acción de aspiradora no válida: "${action}".`)
        }
        this.context.log('info', `Home Assistant: aspiradora ${action} ${entityId} en ${baseUrl}`, { token: maskToken(token) })
        await this.callService(baseUrl, token, 'vacuum', service, entityId)
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'vacuum', action, service: `vacuum.${service}`, state }
    }

    private async applyFan(baseUrl: string, token: string, entityId: string, params: any): Promise<any> {
        const percentage = params?.percentage
        const presetMode = params?.presetMode
        if (!this.hasValue(percentage) && !this.hasValue(presetMode)) {
            throw new Error('Indica al menos percentage o presetMode para el ventilador')
        }
        const applied: string[] = []
        if (this.hasValue(percentage)) {
            const p = Number(percentage)
            if (!Number.isInteger(p) || p < 0 || p > 100) {
                throw new Error('La velocidad (percentage) debe ser un entero entre 0 y 100')
            }
            await this.callService(baseUrl, token, 'fan', 'set_percentage', entityId, { percentage: p })
            applied.push(`fan.set_percentage(${p})`)
        }
        if (this.hasValue(presetMode)) {
            const preset = String(presetMode)
            if (!preset) throw new Error('El modo preset (presetMode) no puede estar vacío')
            await this.callService(baseUrl, token, 'fan', 'set_preset_mode', entityId, { preset_mode: preset })
            applied.push(`fan.set_preset_mode(${preset})`)
        }
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'fan', action: 'set-fan', applied, service: applied[applied.length - 1] ?? 'fan.set_percentage', state }
    }

    private async applyHumidifier(baseUrl: string, token: string, entityId: string, params: any): Promise<any> {
        const humidity = Number(params?.humidity)
        if (!Number.isInteger(humidity) || humidity < 0 || humidity > 100) {
            throw new Error('La humedad (humidity) debe ser un entero entre 0 y 100')
        }
        await this.callService(baseUrl, token, 'humidifier', 'set_humidity', entityId, { humidity })
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'humidifier', action: 'set-humidity', service: 'humidifier.set_humidity', state }
    }

    private async applyNumberLike(baseUrl: string, token: string, entityId: string, domain: string, action: string, params: any): Promise<any> {
        if (action === 'set-value') {
            if (domain === 'counter') {
                throw new Error(`«Fijar valor» no vale para counter.*: usa incrementar, decrementar o restablecer`)
            }
            const value = Number(params?.value)
            if (!Number.isFinite(value)) {
                throw new Error('El valor (value) debe ser un número')
            }
            await this.callService(baseUrl, token, domain, 'set_value', entityId, { value })
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action, service: `${domain}.set_value`, state }
        }
        if (action === 'increment' || action === 'decrement') {
            if (domain !== 'input_number' && domain !== 'counter') {
                throw new Error(`«${action}» no vale para ${domain}.*: usa «Fijar valor»`)
            }
            await this.callService(baseUrl, token, domain, action, entityId)
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action, service: `${domain}.${action}`, state }
        }
        if (action === 'reset-counter') {
            if (domain !== 'counter') {
                throw new Error(`«Restablecer» solo vale para counter.*: "${entityId}" es del dominio ${domain}`)
            }
            await this.callService(baseUrl, token, 'counter', 'reset', entityId)
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action, service: 'counter.reset', state }
        }
        throw new Error(`Acción no válida para "${entityId}" (dominio ${domain}).`)
    }

    private async applySelect(baseUrl: string, token: string, entityId: string, domain: string, action: string, params: any): Promise<any> {
        if (action === 'select-option') {
            const option = String(params?.option ?? '').trim()
            if (!option) throw new Error('Indica la opción (option) a elegir')
            await this.callService(baseUrl, token, domain, 'select_option', entityId, { option })
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action, service: `${domain}.select_option`, state }
        }
        if (action === 'select-next' || action === 'select-prev') {
            const service = action === 'select-next' ? 'select_next' : 'select_previous'
            await this.callService(baseUrl, token, domain, service, entityId)
            const state = await this.readState(baseUrl, token, entityId)
            return { success: true, entityId, domain, action, service: `${domain}.${service}`, state }
        }
        throw new Error(`Acción no válida para "${entityId}" (dominio ${domain}).`)
    }

    private async applyTextEntity(baseUrl: string, token: string, entityId: string, domain: string, _action: string, params: any): Promise<any> {
        const value = String(params?.textValue ?? '')
        if (!value) throw new Error('Indica el texto (textValue) a fijar')
        await this.callService(baseUrl, token, domain, 'set_value', entityId, { value })
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain, action: 'set-text', service: `${domain}.set_value`, state }
    }

    private async applyDatetime(baseUrl: string, token: string, entityId: string, params: any): Promise<any> {
        const datetime = String(params?.datetime ?? '').trim()
        if (!datetime) throw new Error('Indica la fecha y hora (datetime), formato «AAAA-MM-DD HH:MM:SS»')
        await this.callService(baseUrl, token, 'input_datetime', 'set_datetime', entityId, { datetime })
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'input_datetime', action: 'set-datetime', service: 'input_datetime.set_datetime', state }
    }

    private async applyTimer(baseUrl: string, token: string, entityId: string, action: string, params: any): Promise<any> {
        void params
        const serviceMap: Record<string, string> = {
            'timer-start': 'start',
            'timer-pause': 'pause',
            'timer-cancel': 'cancel',
            'timer-finish': 'finish'
        }
        const service = serviceMap[action]
        if (!service) throw new Error(`Acción de temporizador no válida: "${action}".`)
        await this.callService(baseUrl, token, 'timer', service, entityId)
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'timer', action, service: `timer.${service}`, state }
    }

    private async applyAlarm(baseUrl: string, token: string, entityId: string, action: string, params: any): Promise<any> {
        const serviceMap: Record<string, string> = {
            'alarm-home': 'alarm_arm_home',
            'alarm-away': 'alarm_arm_away',
            'alarm-night': 'alarm_arm_night',
            'alarm-disarm': 'alarm_disarm',
            'alarm-trigger': 'alarm_trigger'
        }
        const service = serviceMap[action]
        if (!service) throw new Error(`Acción de alarma no válida: "${action}".`)
        await this.callService(baseUrl, token, 'alarm_control_panel', service, entityId, this.codeData(params))
        const state = await this.readState(baseUrl, token, entityId)
        return { success: true, entityId, domain: 'alarm_control_panel', action, service: `alarm_control_panel.${service}`, state }
    }

    public dispose(): void {
        // Sin recursos que liberar (fetch con timeout por petición)
    }
}
