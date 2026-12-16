/**
 * Native OBS Studio Plugin
 * Control OBS Studio through obs-websocket v5 (WebSocket, default port 4455).
 * Cross-platform: only the global WebSocket (Bun) and node:crypto are used,
 * no external binaries, no PowerShell, no new dependencies.
 */

import { createHash } from 'node:crypto'
import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const OBS_DEFAULT_HOST = 'localhost'
const OBS_DEFAULT_PORT = 4455
const OBS_DEFAULT_TIMEOUT_MS = 10000
const OBS_MAX_TIMEOUT_MS = 60000
const OBS_RPC_VERSION = 1

const OBS_OP_HELLO = 0
const OBS_OP_IDENTIFY = 1
const OBS_OP_IDENTIFIED = 2
const OBS_OP_REQUEST = 6
const OBS_OP_REQUEST_RESPONSE = 7

/** Close code sent by obs-websocket v5 when authentication fails. */
const OBS_CLOSE_AUTH_FAILED = 4009

type ObsSend = (requestType: string, requestData?: Record<string, any>) => Promise<any>

interface ObsConnection {
    host: string
    port: number
    password?: string
    timeoutMs: number
    url: string
}

/**
 * Connection properties shared by every action schema.
 */
function obsConnectionProps(): Record<string, any> {
    return {
        host: {
            type: 'string',
            title: 'Servidor OBS',
            description: 'Dirección del equipo con OBS Studio (normalmente localhost)',
            default: 'localhost',
            ui: {
                component: 'input',
                type: 'text',
                placeholder: 'localhost'
            }
        ,
            i18n: { es: { 'title': 'Servidor OBS', 'description': 'Dirección del equipo con OBS Studio (normalmente localhost)', 'placeholder': 'localhost' }, en: { 'title': 'OBS server', 'description': 'Address of the machine running OBS Studio (normally localhost)', 'placeholder': 'localhost' } },},
        port: {
            type: 'number',
            title: 'Puerto WebSocket',
            description: 'Puerto del servidor WebSocket de OBS (por defecto 4455)',
            default: 4455,
            minimum: 1,
            maximum: 65535,
            ui: {
                component: 'input',
                type: 'number',
                min: 1,
                max: 65535,
                placeholder: '4455'
            }
        ,
            i18n: { es: { 'title': 'Puerto WebSocket', 'description': 'Puerto del servidor WebSocket de OBS (por defecto 4455)', 'placeholder': '4455' }, en: { 'title': 'WebSocket port', 'description': 'OBS WebSocket server port (4455 by default)', 'placeholder': '4455' } },},
        password: {
            type: 'string',
            title: 'Contraseña',
            description: 'Contraseña del servidor WebSocket (OBS → Herramientas → Ajustes del servidor WebSocket). Déjala vacía si no tiene.',
            ui: {
                component: 'input',
                type: 'password',
                placeholder: '(opcional)'
            }
        ,
            i18n: { es: { 'title': 'Contraseña', 'description': 'Contraseña del servidor WebSocket (OBS → Herramientas → Ajustes del servidor WebSocket). Déjala vacía si no tiene.', 'placeholder': '(opcional)' }, en: { 'title': 'Password', 'description': 'OBS WebSocket server password (OBS → Tools → WebSocket Server Settings). Leave empty if none.', 'placeholder': '(optional)' } },},
        timeoutMs: {
            type: 'number',
            title: 'Tiempo límite (ms)',
            description: 'Tiempo máximo de espera de la conexión y la respuesta de OBS en milisegundos',
            default: 10000,
            minimum: 500,
            maximum: 60000,
            ui: {
                component: 'hidden'
            }
        ,
            i18n: { es: { 'title': 'Tiempo límite (ms)', 'description': 'Tiempo máximo de espera de la conexión y la respuesta de OBS en milisegundos' }, en: { 'title': 'Timeout (ms)', 'description': 'Max wait time for the OBS connection and response in milliseconds' } },}
    }
}

export class ObsPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const connection = obsConnectionProps()
        return {
            id: 'obs',
            name: 'OBS Studio',
            version: '1.3.0',
            description: 'Controla OBS Studio (escenas, fuentes, directo, grabación y audio) vía obs-websocket v5',
            i18n: { es: { name: 'OBS Studio', description: 'Controla OBS Studio (escenas, fuentes, directo, grabación y audio) vía obs-websocket v5', instructions: 'Para conectar con OBS Studio:\n\n1. En OBS ve a Herramientas → Ajustes del servidor WebSocket y actívalo (puerto 4455 por defecto, obs-websocket v5).\n2. Si el servidor tiene contraseña, ponla aquí o en cada acción.\n3. Guarda estos ajustes y luego usa las acciones (Cambiar de escena, Grabar, etc.). Los parámetros de cada botón tienen prioridad sobre estos valores.' }, en: { name: 'OBS Studio', description: 'Control OBS Studio (scenes, sources, streaming, recording and audio) via obs-websocket v5', instructions: 'To connect to OBS Studio:\n\n1. In OBS go to Tools → WebSocket Server Settings and enable it (port 4455 by default, obs-websocket v5).\n2. If the server has a password, set it here or on each action.\n3. Save these settings and then use the actions (Change scene, Record, etc.). Each button parameters take priority over these values.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['network'],
            widgets: [
                { id: 'scene', kind: 'text', title: 'Escena actual', description: 'Escena en programa y vista previa', sourceAction: 'scene-list', refreshMs: 5000 },
                { id: 'transition', kind: 'text', title: 'Transición activa', description: 'Transición actual y su duración', sourceAction: 'transition-list', refreshMs: 30000 }
            ],
            settingsSchema: {
                type: 'object',
                properties: {
                    host: {
                        type: 'string',
                        title: 'Servidor OBS',
                        description: 'Dirección del equipo con OBS Studio. Los parámetros de cada acción tienen prioridad sobre estos valores.',
                        default: 'localhost',
                        ui: { component: 'input', type: 'text', placeholder: 'localhost' }
                    ,
                        i18n: { es: { 'title': 'Servidor OBS', 'description': 'Dirección del equipo con OBS Studio. Los parámetros de cada acción tienen prioridad sobre estos valores.', 'placeholder': 'localhost' }, en: { 'title': 'OBS server', 'description': 'Address of the machine running OBS Studio. Each action parameters take priority over these values.', 'placeholder': 'localhost' } },},
                    port: {
                        type: 'number',
                        title: 'Puerto WebSocket',
                        description: 'Puerto del servidor WebSocket de OBS',
                        default: 4455,
                        minimum: 1,
                        maximum: 65535,
                        ui: { component: 'input', type: 'number', placeholder: '4455' }
                    ,
                        i18n: { es: { 'title': 'Puerto WebSocket', 'description': 'Puerto del servidor WebSocket de OBS', 'placeholder': '4455' }, en: { 'title': 'WebSocket port', 'description': 'OBS WebSocket server port', 'placeholder': '4455' } },},
                    password: {
                        type: 'string',
                        title: 'Contraseña',
                        description: 'Contraseña del servidor WebSocket de OBS (déjala vacía si no tiene)',
                        ui: { component: 'input', type: 'password', placeholder: '(opcional)' }
                    ,
                        i18n: { es: { 'title': 'Contraseña', 'description': 'Contraseña del servidor WebSocket de OBS (déjala vacía si no tiene)', 'placeholder': '(opcional)' }, en: { 'title': 'Password', 'description': 'OBS WebSocket server password (leave empty if none)', 'placeholder': '(optional)' } },}
                }
            },
            instructions: 'Para conectar con OBS Studio:\n\n1. En OBS ve a Herramientas → Ajustes del servidor WebSocket y actívalo (puerto 4455 por defecto, obs-websocket v5).\n2. Si el servidor tiene contraseña, ponla aquí o en cada acción.\n3. Guarda estos ajustes y luego usa las acciones (Cambiar de escena, Grabar, etc.). Los parámetros de cada botón tienen prioridad sobre estos valores.',
            actions: [
                {
                    id: 'scene',
                    name: 'Cambiar de escena',
                    description: 'Cambia la escena actual del programa en OBS',
                    i18n: { es: { name: 'Cambiar de escena', description: 'Cambia la escena actual del programa en OBS' }, en: { name: 'Switch scene', description: 'Switch the current OBS program scene' } },
                    icon: 'Layers',
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    optionsFrom: { field: 'scene', sourceAction: 'scene-list', cacheMs: 30000 },
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            scene: {
                                type: 'string',
                                title: 'Escena',
                                description: 'Nombre exacto de la escena a la que cambiar (lista dinámica de OBS)',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'Escena principal'
                                }
                            ,
                                i18n: { es: { 'title': 'Escena', 'description': 'Nombre exacto de la escena a la que cambiar', 'placeholder': 'Escena principal' }, en: { 'title': 'Scene', 'description': 'Exact name of the scene to switch to', 'placeholder': 'Main scene' } },}
                        },
                        required: ['scene']
                    }
                },
                {
                    id: 'source',
                    name: 'Alternar fuente',
                    description: 'Muestra, oculta o alterna la visibilidad de una fuente en una escena',
                    i18n: { es: { name: 'Alternar fuente', description: 'Muestra, oculta o alterna la visibilidad de una fuente en una escena' }, en: { name: 'Toggle source', description: 'Show, hide or toggle the visibility of a source in a scene' } },
                    icon: 'Eye',
                    optionsFrom: { field: 'source', sourceAction: 'input-list', cacheMs: 30000 },
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            scene: {
                                type: 'string',
                                title: 'Escena',
                                description: 'Escena que contiene la fuente. Si se omite se usa la escena actual del programa.',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: '(escena actual)'
                                }
                            ,
                                i18n: { es: { 'title': 'Escena', 'description': 'Escena que contiene la fuente. Si se omite se usa la escena actual del programa.', 'placeholder': '(escena actual)' }, en: { 'title': 'Scene', 'description': 'Scene containing the source. If omitted the current program scene is used.', 'placeholder': '(current scene)' } },},
                            source: {
                                type: 'string',
                                title: 'Fuente',
                                description: 'Nombre exacto de la fuente (ej. la cámara o una imagen)',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'Cámara'
                                }
                            ,
                                i18n: { es: { 'title': 'Fuente', 'description': 'Nombre exacto de la fuente (ej. la cámara o una imagen)', 'placeholder': 'Cámara' }, en: { 'title': 'Source', 'description': 'Exact source name (e.g. the camera or an image)', 'placeholder': 'Camera' } },},
                            visible: {
                                type: 'boolean',
                                title: 'Visible',
                                description: 'Estado deseado. Si se omite, se alterna el estado actual.',
                                ui: {
                                    component: 'switch'
                                }
                            ,
                                i18n: { es: { 'title': 'Visible', 'description': 'Estado deseado. Si se omite, se alterna el estado actual.' }, en: { 'title': 'Visible', 'description': 'Desired state. If omitted, the current state is toggled.' } },}
                        },
                        required: ['source']
                    }
                },
                {
                    id: 'stream',
                    name: 'Iniciar / detener directo',
                    description: 'Inicia, detiene o alterna la emisión en directo',
                    i18n: { es: { name: 'Iniciar / detener directo', description: 'Inicia, detiene o alterna la emisión en directo' }, en: { name: 'Start / stop stream', description: 'Start, stop or toggle the live stream' } },
                    icon: 'Radio',
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    variables: [{ name: 'obsStreaming', type: 'bool', label: 'En directo', i18n: { es: { label: 'En directo' }, en: { label: 'Live' } } }],
                    states: [
                        { value: 'live', label: 'En directo', icon: 'Radio', i18n: { es: { label: 'En directo' }, en: { label: 'Live' } } },
                        { value: 'offline', label: 'Fuera de línea', icon: 'RadioTower', i18n: { es: { label: 'Fuera de línea' }, en: { label: 'Offline' } } }
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            action: {
                                type: 'string',
                                title: 'Acción del directo',
                                description: 'Qué hacer con la emisión en directo',
                                enum: ['start', 'stop', 'toggle'],
                                default: 'toggle',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'start', label: 'Iniciar directo' },
                                        { value: 'stop', label: 'Detener directo' },
                                        { value: 'toggle', label: 'Alternar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Acción del directo', 'description': 'Qué hacer con la emisión en directo', 'options': { 'start': 'Iniciar directo', 'stop': 'Detener directo', 'toggle': 'Alternar' } }, en: { 'title': 'Stream action', 'description': 'What to do with the live stream', 'options': { 'start': 'Start stream', 'stop': 'Stop stream', 'toggle': 'Toggle' } } },}
                        },
                        required: ['action']
                    }
                },
                {
                    id: 'record',
                    name: 'Grabar',
                    description: 'Inicia, detiene o alterna la grabación',
                    i18n: { es: { name: 'Grabar', description: 'Inicia, detiene o alterna la grabación' }, en: { name: 'Record', description: 'Start, stop or toggle recording' } },
                    icon: 'Video',
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    variables: [{ name: 'obsRecording', type: 'bool', label: 'Grabando', i18n: { es: { label: 'Grabando' }, en: { label: 'Recording' } } }],
                    states: [
                        { value: 'recording', label: 'Grabando', icon: 'Disc', i18n: { es: { label: 'Grabando' }, en: { label: 'Recording' } } },
                        { value: 'stopped', label: 'Detenido', icon: 'Video', i18n: { es: { label: 'Detenido' }, en: { label: 'Stopped' } } }
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            action: {
                                type: 'string',
                                title: 'Acción de grabación',
                                description: 'Qué hacer con la grabación',
                                enum: ['start', 'stop', 'toggle'],
                                default: 'toggle',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'start', label: 'Iniciar grabación' },
                                        { value: 'stop', label: 'Detener grabación' },
                                        { value: 'toggle', label: 'Alternar' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Acción de grabación', 'description': 'Qué hacer con la grabación', 'options': { 'start': 'Iniciar grabación', 'stop': 'Detener grabación', 'toggle': 'Alternar' } }, en: { 'title': 'Recording action', 'description': 'What to do with the recording', 'options': { 'start': 'Start recording', 'stop': 'Stop recording', 'toggle': 'Toggle' } } },}
                        },
                        required: ['action']
                    }
                },
                {
                    id: 'replay',
                    name: 'Guardar repetición',
                    description: 'Guarda el búfer de repetición (replay buffer) en disco',
                    i18n: { es: { name: 'Guardar repetición', description: 'Guarda el búfer de repetición (replay buffer) en disco' }, en: { name: 'Save replay', description: 'Save the replay buffer to disk' } },
                    icon: 'History',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection
                        },
                        required: []
                    }
                },
                {
                    id: 'mute',
                    name: 'Micrófono (mutear)',
                    description: 'Silencia, reactiva o alterna el audio de una fuente de entrada',
                    i18n: { es: { name: 'Micrófono (mutear)', description: 'Silencia, reactiva o alterna el audio de una fuente de entrada' }, en: { name: 'Microphone (mute)', description: 'Mute, unmute or toggle the audio of an input source' } },
                    icon: 'MicOff',
                    variables: [{ name: 'obsMuted', type: 'bool', label: 'Fuente silenciada', i18n: { es: { label: 'Fuente silenciada' }, en: { label: 'Muted source' } } }],
                    optionsFrom: { field: 'source', sourceAction: 'input-list', cacheMs: 30000 },
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            source: {
                                type: 'string',
                                title: 'Fuente de audio',
                                description: 'Nombre exacto de la fuente de entrada (ej. el micrófono)',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'Micrófono'
                                }
                            ,
                                i18n: { es: { 'title': 'Fuente de audio', 'description': 'Nombre exacto de la fuente de entrada (ej. el micrófono)', 'placeholder': 'Micrófono' }, en: { 'title': 'Audio source', 'description': 'Exact input source name (e.g. the microphone)', 'placeholder': 'Microphone' } },},
                            muted: {
                                type: 'boolean',
                                title: 'Silenciado',
                                description: 'Estado deseado. Si se omite, se alterna el estado actual.',
                                ui: {
                                    component: 'switch'
                                }
                            ,
                                i18n: { es: { 'title': 'Silenciado', 'description': 'Estado deseado. Si se omite, se alterna el estado actual.' }, en: { 'title': 'Muted', 'description': 'Desired state. If omitted, the current state is toggled.' } },}
                        },
                        required: ['source']
                    }
                },
                {
                    id: 'studio-mode',
                    name: 'Modo estudio',
                    description: 'Activa, desactiva o alterna el modo estudio (preview + programa)',
                    i18n: { es: { name: 'Modo estudio', description: 'Activa, desactiva o alterna el modo estudio (preview + programa)' }, en: { name: 'Studio mode', description: 'Enable, disable or toggle studio mode (preview + program)' } },
                    icon: 'Columns2',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            enabled: {
                                type: 'boolean',
                                title: 'Activado',
                                description: 'Estado deseado. Si se omite, se alterna el estado actual.',
                                ui: {
                                    component: 'switch'
                                }
                            ,
                                i18n: { es: { 'title': 'Activado', 'description': 'Estado deseado. Si se omite, se alterna el estado actual.' }, en: { 'title': 'Enabled', 'description': 'Desired state. If omitted, the current state is toggled.' } },},
                            previewScene: {
                                type: 'string',
                                title: 'Escena de vista previa',
                                description: 'Al activar, pone esta escena en la vista previa (opcional)',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: '(mantener)'
                                }
                            ,
                                i18n: { es: { 'title': 'Escena de vista previa', 'description': 'Al activar, pone esta escena en la vista previa (opcional)', 'placeholder': '(mantener)' }, en: { 'title': 'Preview scene', 'description': 'When enabling, put this scene in preview (optional)', 'placeholder': '(keep)' } },}
                        },
                        required: []
                    }
                },
                {
                    id: 'filter-toggle',
                    name: 'Alternar filtro de fuente',
                    description: 'Activa, desactiva o alterna un filtro de una fuente',
                    i18n: { es: { name: 'Alternar filtro de fuente', description: 'Activa, desactiva o alterna un filtro de una fuente' }, en: { name: 'Toggle source filter', description: 'Enable, disable or toggle a source filter' } },
                    icon: 'SlidersHorizontal',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            source: {
                                type: 'string',
                                title: 'Fuente',
                                description: 'Nombre exacto de la fuente que tiene el filtro',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'Micrófono'
                                }
                            ,
                                i18n: { es: { 'title': 'Fuente', 'description': 'Nombre exacto de la fuente que tiene el filtro', 'placeholder': 'Micrófono' }, en: { 'title': 'Source', 'description': 'Exact name of the source owning the filter', 'placeholder': 'Microphone' } },},
                            filter: {
                                type: 'string',
                                title: 'Filtro',
                                description: 'Nombre exacto del filtro (ej. Supresión de ruido)',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'Supresión de ruido'
                                }
                            ,
                                i18n: { es: { 'title': 'Filtro', 'description': 'Nombre exacto del filtro (ej. Supresión de ruido)', 'placeholder': 'Supresión de ruido' }, en: { 'title': 'Filter', 'description': 'Exact filter name (e.g. Noise suppression)', 'placeholder': 'Noise suppression' } },},
                            enabled: {
                                type: 'boolean',
                                title: 'Activado',
                                description: 'Estado deseado. Si se omite, se alterna el estado actual.',
                                ui: {
                                    component: 'switch'
                                }
                            ,
                                i18n: { es: { 'title': 'Activado', 'description': 'Estado deseado. Si se omite, se alterna el estado actual.' }, en: { 'title': 'Enabled', 'description': 'Desired state. If omitted, the current state is toggled.' } },}
                        },
                        required: ['source', 'filter']
                    }
                },
                {
                    id: 'transition',
                    name: 'Transición',
                    description: 'Cambia la transición activa y/o su duración',
                    i18n: { es: { name: 'Transición', description: 'Cambia la transición activa y/o su duración' }, en: { name: 'Transition', description: 'Change the active transition and/or its duration' } },
                    icon: 'ArrowRightLeft',
                    optionsFrom: { field: 'transitionName', sourceAction: 'transition-list', cacheMs: 30000 },
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            transitionName: {
                                type: 'string',
                                title: 'Transición',
                                description: 'Nombre exacto de la transición (ej. Fundido, Corte). Si se omite solo se ajusta la duración.',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'Fundido'
                                }
                            ,
                                i18n: { es: { 'title': 'Transición', 'description': 'Nombre exacto de la transición (ej. Fundido, Corte). Si se omite solo se ajusta la duración.', 'placeholder': 'Fundido' }, en: { 'title': 'Transition', 'description': 'Exact transition name (e.g. Fade, Cut). If omitted only the duration is set.', 'placeholder': 'Fade' } },},
                            durationMs: {
                                type: 'number',
                                title: 'Duración (ms)',
                                description: 'Duración de la transición en milisegundos (opcional)',
                                minimum: 0,
                                maximum: 10000,
                                ui: {
                                    component: 'input',
                                    type: 'number',
                                    placeholder: '300'
                                }
                            ,
                                i18n: { es: { 'title': 'Duración (ms)', 'description': 'Duración de la transición en milisegundos (opcional)', 'placeholder': '300' }, en: { 'title': 'Duration (ms)', 'description': 'Transition duration in milliseconds (optional)', 'placeholder': '300' } },}
                        },
                        required: []
                    }
                },
                {
                    id: 'screenshot',
                    name: 'Foto de fuente/escena',
                    description: 'Captura una imagen de una fuente o escena (GetSourceScreenshot)',
                    i18n: { es: { name: 'Foto de fuente/escena', description: 'Captura una imagen de una fuente o escena (GetSourceScreenshot)' }, en: { name: 'Source/scene snapshot', description: 'Capture an image of a source or scene (GetSourceScreenshot)' } },
                    icon: 'Camera',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            source: {
                                type: 'string',
                                title: 'Fuente o escena',
                                description: 'Nombre exacto. Si se omite se usa la escena actual del programa.',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: '(escena actual)'
                                }
                            ,
                                i18n: { es: { 'title': 'Fuente o escena', 'description': 'Nombre exacto. Si se omite se usa la escena actual del programa.', 'placeholder': '(escena actual)' }, en: { 'title': 'Source or scene', 'description': 'Exact name. If omitted the current program scene is used.', 'placeholder': '(current scene)' } },},
                            imageFormat: {
                                type: 'string',
                                title: 'Formato',
                                description: 'Formato de la imagen',
                                enum: ['png', 'jpg', 'jpeg'],
                                default: 'png',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'png', label: 'PNG' },
                                        { value: 'jpg', label: 'JPG' },
                                        { value: 'jpeg', label: 'JPEG' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Formato', 'description': 'Formato de la imagen', 'options': { 'png': 'PNG', 'jpg': 'JPG', 'jpeg': 'JPEG' } }, en: { 'title': 'Format', 'description': 'Image format', 'options': { 'png': 'PNG', 'jpg': 'JPG', 'jpeg': 'JPEG' } } },}
                        },
                        required: []
                    }
                },
                {
                    id: 'scene-preview',
                    name: 'Vista previa de escena',
                    description: 'Captura la escena actual (o la indicada) para verla en el botón sin pulsar',
                    i18n: { es: { name: 'Vista previa de escena', description: 'Captura la escena actual (o la indicada) para verla en el botón sin pulsar' }, en: { name: 'Scene preview', description: 'Capture the current (or given) scene to show it on the key without pressing' } },
                    icon: 'Image',
                    dynamic: true,
                    pollMs: 10000,
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            scene: {
                                type: 'string',
                                title: 'Escena',
                                description: 'Escena a previsualizar. Si se omite se usa la escena actual del programa.',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: '(escena actual)'
                                }
                            ,
                                i18n: { es: { 'title': 'Escena', 'description': 'Escena a previsualizar. Si se omite se usa la escena actual del programa.', 'placeholder': '(escena actual)' }, en: { 'title': 'Scene', 'description': 'Scene to preview. If omitted the current program scene is used.', 'placeholder': '(current scene)' } },},
                            imageFormat: {
                                type: 'string',
                                title: 'Formato',
                                description: 'Formato de la imagen',
                                enum: ['png', 'jpg', 'jpeg'],
                                default: 'png',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'png', label: 'PNG' },
                                        { value: 'jpg', label: 'JPG' },
                                        { value: 'jpeg', label: 'JPEG' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Formato', 'description': 'Formato de la imagen', 'options': { 'png': 'PNG', 'jpg': 'JPG', 'jpeg': 'JPEG' } }, en: { 'title': 'Format', 'description': 'Image format', 'options': { 'png': 'PNG', 'jpg': 'JPG', 'jpeg': 'JPEG' } } },}
                        },
                        required: []
                    }
                },
                {
                    id: 'transition-list',
                    name: 'Listar transiciones',
                    description: 'Devuelve las transiciones disponibles y cuál está activa (opciones dinámicas)',
                    i18n: { es: { name: 'Listar transiciones', description: 'Devuelve las transiciones disponibles y cuál está activa (opciones dinámicas)' }, en: { name: 'List transitions', description: 'Return the available transitions and which one is active (dynamic options)' } },
                    icon: 'List',
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection
                        },
                        required: []
                    }
                },
                {
                    id: 'input-list',
                    name: 'Listar fuentes de audio',
                    description: 'Devuelve las entradas de audio disponibles (opciones dinámicas para mutear)',
                    i18n: { es: { name: 'Listar fuentes de audio', description: 'Devuelve las entradas de audio disponibles (opciones dinámicas para mutear)' }, en: { name: 'List audio inputs', description: 'Return the available audio inputs (dynamic options for muting)' } },
                    icon: 'List',
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection
                        },
                        required: []
                    }
                },
                {
                    id: 'scene-list',
                    name: 'Listar escenas',
                    description: 'Devuelve las escenas disponibles y cuál está en programa',
                    i18n: { es: { name: 'Listar escenas', description: 'Devuelve las escenas disponibles y cuál está en programa' }, en: { name: 'List scenes', description: 'Return the available scenes and which one is on program' } },
                    icon: 'List',
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection
                        },
                        required: []
                    }
                },
                {
                    id: 'status',
                    name: 'Estado de OBS',
                    description: 'Directo/grabación actuales para iconos dinámicos (states: live/offline, recording/stopped)',
                    i18n: { es: { name: 'Estado de OBS', description: 'Directo/grabación actuales para iconos dinámicos (states: live/offline, recording/stopped)' }, en: { name: 'OBS status', description: 'Current live/recording state for dynamic icons (states: live/offline, recording/stopped)' } },
                    icon: 'Activity',
                    dynamic: true,
                    surface: 'control',
                    component: 'stream-studio',
                    pollMs: 5000,
                    timeoutMs: OBS_DEFAULT_TIMEOUT_MS,
                    states: [
                        { value: 'live', label: 'En directo', icon: 'Radio', i18n: { es: { label: 'En directo' }, en: { label: 'Live' } } },
                        { value: 'offline', label: 'Fuera de línea', icon: 'RadioTower', i18n: { es: { label: 'Fuera de línea' }, en: { label: 'Offline' } } }
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            carouselMs: {
                                type: 'number',
                                title: 'Rotación (ms)',
                                description: 'Cada cuánto rota el dato (directo/grabación) en teclas pequeñas. 0 = sin rotación. Vacío = 4000 ms.',
                                default: 4000,
                                minimum: 0,
                                ui: { component: 'input', type: 'number', min: 0, placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuánto rota el dato (directo/grabación) en teclas pequeñas. 0 = sin rotación. Vacío = 4000 ms.', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'How often the datum rotates (live/recording) on small keys. 0 = no rotation. Empty = 4000 ms.', 'placeholder': '4000' } },}
                        },
                        required: []
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('scene', this.executeSceneAction.bind(this))
        handlers.set('source', this.executeSourceAction.bind(this))
        handlers.set('stream', this.executeStreamAction.bind(this))
        handlers.set('record', this.executeRecordAction.bind(this))
        handlers.set('replay', this.executeReplayAction.bind(this))
        handlers.set('mute', this.executeMuteAction.bind(this))
        handlers.set('studio-mode', this.executeStudioModeAction.bind(this))
        handlers.set('filter-toggle', this.executeFilterToggleAction.bind(this))
        handlers.set('transition', this.executeTransitionAction.bind(this))
        handlers.set('screenshot', this.executeScreenshotAction.bind(this))
        handlers.set('scene-preview', this.executeScenePreviewAction.bind(this))
        handlers.set('transition-list', this.executeTransitionListAction.bind(this))
        handlers.set('input-list', this.executeInputListAction.bind(this))
        handlers.set('scene-list', this.executeSceneListAction.bind(this))
        handlers.set('status', this.executeStatusAction.bind(this))
        return handlers
    }

    /**
     * Cambiar de escena (SetCurrentProgramScene).
     */
    private async executeSceneAction(params: any, _context: any): Promise<any> {
        const { scene } = params ?? {}
        if (typeof scene !== 'string' || scene.length === 0) {
            throw new Error('La acción "Cambiar de escena" requiere el parámetro "scene" (nombre de la escena).')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', `OBS: cambiando a la escena "${scene}"`, { host, port })
        try {
            await this.withObsSession(params, (send) => send('SetCurrentProgramScene', { sceneName: scene }))
            this.context.log('info', `OBS: escena cambiada a "${scene}"`)
            return { action: 'scene', scene, changed: true, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo cambiar a la escena "${scene}": ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Alternar fuente/visibilidad. Sin "visible" lee el estado con
     * GetSceneItemEnabled y lo invierte.
     */
    private async executeSourceAction(params: any, _context: any): Promise<any> {
        const { scene, source, visible } = params ?? {}
        if (typeof source !== 'string' || source.length === 0) {
            throw new Error('La acción "Alternar fuente" requiere el parámetro "source" (nombre de la fuente).')
        }
        if (visible !== undefined && typeof visible !== 'boolean') {
            throw new Error('La acción "Alternar fuente" espera "visible" de tipo boolean (o omitirlo para alternar).')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', `OBS: cambiando visibilidad de la fuente "${source}"`, { scene, visible, host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                let sceneName: string | undefined = typeof scene === 'string' && scene.length > 0 ? scene : undefined
                if (!sceneName) {
                    const current = await send('GetCurrentProgramScene')
                    sceneName = current?.currentProgramSceneName
                    if (typeof sceneName !== 'string' || sceneName.length === 0) {
                        throw new Error('No se pudo determinar la escena actual del programa en OBS.')
                    }
                }
                let sceneItemId: unknown
                try {
                    const item = await send('GetSceneItemId', { sceneName, sourceName: source })
                    sceneItemId = item?.sceneItemId
                } catch (error) {
                    throw new Error(`No se encontró la fuente "${source}" en la escena "${sceneName}". Comprueba el nombre exacto en OBS. Detalle: ${this.messageOf(error)}`)
                }
                if (typeof sceneItemId !== 'number') {
                    throw new Error(`No se encontró la fuente "${source}" en la escena "${sceneName}". Comprueba el nombre exacto en OBS.`)
                }
                let target: boolean
                if (typeof visible === 'boolean') {
                    target = visible
                } else {
                    const state = await send('GetSceneItemEnabled', { sceneName, sceneItemId })
                    target = !state?.sceneItemEnabled
                }
                await send('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: target })
                return { scene: sceneName, source, visible: target }
            })
            this.context.log('info', `OBS: fuente "${source}" ahora visible=${result.visible}`, { scene: result.scene })
            return { action: 'source', ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo cambiar la fuente "${source}": ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Iniciar/detener directo (StartStream/StopStream/ToggleStream).
     */
    private async executeStreamAction(params: any, _context: any): Promise<any> {
        const { action = 'toggle' } = params ?? {}
        if (action !== 'start' && action !== 'stop' && action !== 'toggle') {
            throw new Error('La acción de directo requiere "action" con uno de estos valores: start, stop, toggle.')
        }
        const { host, port } = this.resolveConnection(params)
        const requestType = action === 'start' ? 'StartStream' : action === 'stop' ? 'StopStream' : 'ToggleStream'
        this.context.log('info', `OBS: directo -> ${action}`, { host, port })
        try {
            const response = await this.withObsSession(params, (send) => send(requestType))
            this.context.log('info', `OBS: directo ${action} ejecutado`, { outputActive: response?.outputActive })
            return { action: 'stream', requested: action, requestType, outputActive: response?.outputActive ?? null, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo ejecutar el directo (${action}): ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Grabar (StartRecord/StopRecord/ToggleRecord).
     */
    private async executeRecordAction(params: any, _context: any): Promise<any> {
        const { action = 'toggle' } = params ?? {}
        if (action !== 'start' && action !== 'stop' && action !== 'toggle') {
            throw new Error('La acción de grabación requiere "action" con uno de estos valores: start, stop, toggle.')
        }
        const { host, port } = this.resolveConnection(params)
        const requestType = action === 'start' ? 'StartRecord' : action === 'stop' ? 'StopRecord' : 'ToggleRecord'
        this.context.log('info', `OBS: grabación -> ${action}`, { host, port })
        try {
            const response = await this.withObsSession(params, (send) => send(requestType))
            this.context.log('info', `OBS: grabación ${action} ejecutada`, { outputActive: response?.outputActive })
            return {
                action: 'record',
                requested: action,
                requestType,
                outputActive: response?.outputActive ?? null,
                outputPath: response?.outputPath ?? null,
                host,
                port
            }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo ejecutar la grabación (${action}): ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Guardar repetición (SaveReplayBuffer).
     */
    private async executeReplayAction(params: any, _context: any): Promise<any> {
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: guardando repetición (replay buffer)', { host, port })
        try {
            await this.withObsSession(params, (send) => send('SaveReplayBuffer'))
            this.context.log('info', 'OBS: repetición guardada')
            return { action: 'replay', saved: true, host, port }
        } catch (error) {
            const message = this.messageOf(error)
            if (message.startsWith('OBS rechazó la petición')) {
                const friendly = new Error(`No se pudo guardar la repetición: el búfer de repetición no está activo. Actívalo en OBS (Ajustes → Salida → Búfer de repetición) e inicia la salida de repetición. Detalle: ${message}`)
                this.context.log('error', `OBS: ${friendly.message}`, { host, port })
                throw friendly
            }
            this.context.log('error', `OBS: no se pudo guardar la repetición: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Micrófono (mutear). Sin "muted" alterna con ToggleInputMute.
     */
    private async executeMuteAction(params: any, _context: any): Promise<any> {
        const { source, muted } = params ?? {}
        if (typeof source !== 'string' || source.length === 0) {
            throw new Error('La acción "Micrófono" requiere el parámetro "source" (nombre de la fuente de audio).')
        }
        if (muted !== undefined && typeof muted !== 'boolean') {
            throw new Error('La acción "Micrófono" espera "muted" de tipo boolean (o omitirlo para alternar).')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', `OBS: cambiando silencio de "${source}"`, { muted, host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                if (typeof muted === 'boolean') {
                    try {
                        await send('SetInputMute', { inputName: source, inputMuted: muted })
                    } catch (error) {
                        throw new Error(`No se encontró la fuente de audio "${source}" en OBS. Comprueba el nombre exacto. Detalle: ${this.messageOf(error)}`)
                    }
                    return { source, muted }
                }
                try {
                    const response = await send('ToggleInputMute', { inputName: source })
                    return { source, muted: response?.inputMuted ?? null, toggled: true }
                } catch (error) {
                    throw new Error(`No se encontró la fuente de audio "${source}" en OBS. Comprueba el nombre exacto. Detalle: ${this.messageOf(error)}`)
                }
            })
            this.context.log('info', `OBS: "${source}" ahora silenciado=${result.muted}`)
            return { action: 'mute', ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo cambiar el silencio de "${source}": ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Modo estudio. Sin "enabled" alterna con Get/SetStudioModeEnabled.
     * Con "previewScene" pone esa escena en la vista previa al activar.
     */
    private async executeStudioModeAction(params: any, _context: any): Promise<any> {
        const { enabled, previewScene } = params ?? {}
        if (enabled !== undefined && typeof enabled !== 'boolean') {
            throw new Error('La acción "Modo estudio" espera "enabled" de tipo boolean (o omitirlo para alternar).')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: cambiando modo estudio', { enabled, previewScene, host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                let target = enabled
                if (typeof target !== 'boolean') {
                    const state = await send('GetStudioModeEnabled')
                    target = !state?.studioModeEnabled
                }
                await send('SetStudioModeEnabled', { studioModeEnabled: target })
                let preview: string | null = null
                if (target && typeof previewScene === 'string' && previewScene.length > 0) {
                    try {
                        await send('SetCurrentPreviewScene', { sceneName: previewScene })
                        preview = previewScene
                    } catch (error) {
                        throw new Error(`No se encontró la escena "${previewScene}" para la vista previa. Comprueba el nombre exacto en OBS. Detalle: ${this.messageOf(error)}`)
                    }
                }
                return { enabled: target, previewScene: preview }
            })
            this.context.log('info', `OBS: modo estudio ahora ${result.enabled ? 'activado' : 'desactivado'}`)
            return { action: 'studio-mode', ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo cambiar el modo estudio: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Alternar filtro de fuente. Sin "enabled" lee con GetSourceFilter
     * y lo invierte con SetSourceFilterEnabled.
     */
    private async executeFilterToggleAction(params: any, _context: any): Promise<any> {
        const { source, filter, enabled } = params ?? {}
        if (typeof source !== 'string' || source.length === 0) {
            throw new Error('La acción "Alternar filtro" requiere el parámetro "source" (nombre de la fuente).')
        }
        if (typeof filter !== 'string' || filter.length === 0) {
            throw new Error('La acción "Alternar filtro" requiere el parámetro "filter" (nombre del filtro).')
        }
        if (enabled !== undefined && typeof enabled !== 'boolean') {
            throw new Error('La acción "Alternar filtro" espera "enabled" de tipo boolean (o omitirlo para alternar).')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', `OBS: cambiando filtro "${filter}" de "${source}"`, { enabled, host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                let target: boolean
                if (typeof enabled === 'boolean') {
                    target = enabled
                } else {
                    let current: unknown
                    try {
                        const info = await send('GetSourceFilter', { sourceName: source, filterName: filter })
                        current = info?.filterEnabled
                    } catch (error) {
                        throw new Error(`No se encontró el filtro "${filter}" en la fuente "${source}". Comprueba los nombres exactos en OBS. Detalle: ${this.messageOf(error)}`)
                    }
                    target = !current
                }
                try {
                    await send('SetSourceFilterEnabled', { sourceName: source, filterName: filter, filterEnabled: target })
                } catch (error) {
                    throw new Error(`No se pudo cambiar el filtro "${filter}" en la fuente "${source}". Comprueba los nombres exactos en OBS. Detalle: ${this.messageOf(error)}`)
                }
                return { source, filter, enabled: target }
            })
            this.context.log('info', `OBS: filtro "${filter}" ahora activado=${result.enabled}`)
            return { action: 'filter-toggle', ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo cambiar el filtro "${filter}": ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Transición: cambia la transición activa y/o su duración.
     */
    private async executeTransitionAction(params: any, _context: any): Promise<any> {
        const { transitionName, durationMs } = params ?? {}
        if (transitionName !== undefined && (typeof transitionName !== 'string' || transitionName.length === 0)) {
            throw new Error('El parámetro "transitionName" debe ser el nombre exacto de la transición (ej. "Fundido").')
        }
        if (durationMs !== undefined && (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0)) {
            throw new Error('El parámetro "durationMs" debe ser un número de milisegundos mayor o igual a 0.')
        }
        if (transitionName === undefined && durationMs === undefined) {
            throw new Error('La acción "Transición" requiere al menos uno de: "transitionName" o "durationMs".')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: cambiando transición', { transitionName, durationMs, host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                if (transitionName !== undefined) {
                    try {
                        await send('SetCurrentSceneTransition', { transitionName })
                    } catch (error) {
                        throw new Error(`No se encontró la transición "${transitionName}" en OBS. Comprueba el nombre exacto. Detalle: ${this.messageOf(error)}`)
                    }
                }
                if (durationMs !== undefined) {
                    await send('SetCurrentSceneTransitionDuration', { transitionDuration: Math.floor(durationMs) })
                }
                const current = await send('GetCurrentSceneTransition').catch(() => null)
                return {
                    transitionName: transitionName ?? current?.transitionName ?? null,
                    durationMs: durationMs ?? current?.transitionDuration ?? null,
                }
            })
            this.context.log('info', 'OBS: transición actualizada', result)
            return { action: 'transition', ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo cambiar la transición: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Foto de fuente/escena (GetSourceScreenshot). Sin "source" usa la
     * escena actual del programa. Devuelve la imagen como data URI.
     */
    private async executeScreenshotAction(params: any, _context: any): Promise<any> {
        const { source, imageFormat = 'png' } = params ?? {}
        if (imageFormat !== 'png' && imageFormat !== 'jpg' && imageFormat !== 'jpeg') {
            throw new Error('El parámetro "imageFormat" debe ser uno de: png, jpg, jpeg.')
        }
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: capturando imagen', { source, imageFormat, host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                let sourceName: string | undefined = typeof source === 'string' && source.length > 0 ? source : undefined
                if (!sourceName) {
                    const current = await send('GetCurrentProgramScene')
                    sourceName = current?.currentProgramSceneName
                    if (typeof sourceName !== 'string' || sourceName.length === 0) {
                        throw new Error('No se pudo determinar la escena actual del programa en OBS.')
                    }
                }
                try {
                    const shot = await send('GetSourceScreenshot', { sourceName, imageFormat })
                    if (typeof shot?.imageData !== 'string' || shot.imageData.length === 0) {
                        throw new Error('OBS no devolvió imagen.')
                    }
                    return { source: sourceName, imageFormat, imageData: shot.imageData }
                } catch (error) {
                    throw new Error(`No se pudo capturar "${sourceName}". Comprueba el nombre exacto de la fuente/escena. Detalle: ${this.messageOf(error)}`)
                }
            })
            this.context.log('info', `OBS: imagen capturada de "${result.source}" (${result.imageData.length} caracteres)`)
            return { action: 'screenshot', ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo capturar la imagen: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Vista previa de escena: captura la escena indicada (o la actual) y
     * devuelve la imagen como data URI para mostrarla en el botón.
     */
    private async executeScenePreviewAction(params: any, _context: any): Promise<any> {
        const { scene, imageFormat = 'png' } = params ?? {}
        if (imageFormat !== 'png' && imageFormat !== 'jpg' && imageFormat !== 'jpeg') {
            throw new Error('El parámetro "imageFormat" debe ser uno de: png, jpg, jpeg.')
        }
        const { host, port } = this.resolveConnection(params)
        try {
            const result = await this.withObsSession(params, async (send) => {
                let sceneName: string | undefined = typeof scene === 'string' && scene.length > 0 ? scene : undefined
                if (!sceneName) {
                    const current = await send('GetCurrentProgramScene')
                    sceneName = current?.currentProgramSceneName
                    if (typeof sceneName !== 'string' || sceneName.length === 0) {
                        throw new Error('No se pudo determinar la escena actual del programa en OBS.')
                    }
                }
                const shot = await send('GetSourceScreenshot', { sourceName: sceneName, imageFormat })
                if (typeof shot?.imageData !== 'string' || shot.imageData.length === 0) {
                    throw new Error('OBS no devolvió imagen.')
                }
                return { scene: sceneName, imageFormat, imageData: shot.imageData }
            })
            return { action: 'scene-preview', preview: true, coverArt: result.imageData, ...result, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo previsualizar la escena: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Listar transiciones (GetSceneTransitionList + GetCurrentSceneTransition).
     * Devuelve `options` para el campo `transitionName` y la duración actual.
     */
    private async executeTransitionListAction(params: any, _context: any): Promise<any> {
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: listando transiciones', { host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                const list = await send('GetSceneTransitionList')
                const names: string[] = Array.isArray(list?.transitions)
                    ? list.transitions.map((t: any) => t?.transitionName).filter((n: any) => typeof n === 'string')
                    : []
                const current = await send('GetCurrentSceneTransition').catch(() => null)
                return {
                    transitions: names,
                    currentTransitionName: current?.transitionName ?? list?.currentSceneTransitionName ?? null,
                    currentDurationMs: current?.transitionDuration ?? list?.currentSceneTransitionDuration ?? null,
                }
            })
            return {
                action: 'transition-list',
                ...result,
                options: result.transitions.map((s: string) => ({ value: s, label: s })),
                host, port,
            }
        } catch (error) {
            this.context.log('error', `OBS: no se pudieron listar las transiciones: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Listar entradas (GetInputList): fuentes disponibles, con las de audio
     * marcadas para el campo `source` de mutear.
     */
    private async executeInputListAction(params: any, _context: any): Promise<any> {
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: listando entradas', { host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                const res = await send('GetInputList')
                const inputs: Array<{ name: string; kind: string }> = Array.isArray(res?.inputs)
                    ? res.inputs
                        .filter((i: any) => typeof i?.inputName === 'string')
                        .map((i: any) => ({ name: i.inputName, kind: typeof i?.inputKind === 'string' ? i.inputKind : 'unknown' }))
                    : []
                const audioKinds = new Set(['wasapi_input_capture', 'wasapi_output_capture', 'pulse_input_capture', 'pulse_output_capture', 'coreaudio_input_capture', 'coreaudio_output_capture', 'alsa_input_capture', 'jack_output_capture'])
                const audio = inputs.filter((i) => audioKinds.has(i.kind)).map((i) => i.name)
                return { inputs, audioInputs: audio }
            })
            const options = (result.audioInputs.length > 0 ? result.audioInputs : result.inputs.map((i) => i.name))
                .map((s: string) => ({ value: s, label: s }))
            return { action: 'input-list', ...result, options, host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudieron listar las entradas: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Listar escenas (GetSceneList + vista previa de estudio).
     */
    private async executeSceneListAction(params: any, _context: any): Promise<any> {
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: listando escenas', { host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                const res = await send('GetSceneList')
                const scenes = Array.isArray(res?.scenes) ? res.scenes.map((s: any) => s?.sceneName).filter((n: any) => typeof n === 'string') : []
                const studio = await send('GetStudioModeEnabled').catch(() => null)
                const preview = studio?.studioModeEnabled === true
                    ? await send('GetCurrentPreviewScene').catch(() => null)
                    : null
                return {
                    scenes,
                    currentProgramSceneName: res?.currentProgramSceneName ?? null,
                    studioMode: studio?.studioModeEnabled === true,
                    currentPreviewSceneName: preview?.currentPreviewSceneName ?? null,
                }
            })
            this.context.log('info', `OBS: ${result.scenes.length} escenas`, { current: result.currentProgramSceneName })
            return { action: 'scene-list', ...result, options: result.scenes.map((s: string) => ({ value: s, label: s })), host, port }
        } catch (error) {
            this.context.log('error', `OBS: no se pudieron listar las escenas: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Estado de OBS (GetStreamStatus + GetRecordStatus) para iconos dinámicos.
     * Devuelve `state: 'live' | 'offline'`, `recordState` y `options` de
     * escenas (para `optionsFrom` de la acción scene).
     */
    private async executeStatusAction(params: any, _context: any): Promise<any> {
        const { host, port } = this.resolveConnection(params)
        this.context.log('info', 'OBS: consultando estado', { host, port })
        try {
            const result = await this.withObsSession(params, async (send) => {
                const stream = await send('GetStreamStatus').catch(() => null)
                const record = await send('GetRecordStatus').catch(() => null)
                const scenes = await send('GetSceneList').catch(() => null)
                const transition = await send('GetCurrentSceneTransition').catch(() => null)
                const streaming = stream?.outputActive === true
                const recording = record?.outputActive === true
                const names: string[] = Array.isArray(scenes?.scenes)
                    ? scenes.scenes.map((s: any) => s?.sceneName).filter((n: any) => typeof n === 'string')
                    : []
                return {
                    streaming, recording, scenes: names,
                    currentProgramSceneName: scenes?.currentProgramSceneName ?? null,
                    transitionName: transition?.transitionName ?? null,
                    transitionDurationMs: transition?.transitionDuration ?? null,
                }
            })
            const state = result.streaming ? 'live' : 'offline'
            const recordState = result.recording ? 'recording' : 'stopped'
            this.context.log('info', `OBS: estado ${state}/${recordState}`)
            return {
                action: 'status',
                state,
                recordState,
                streaming: result.streaming,
                recording: result.recording,
                currentScene: result.currentProgramSceneName,
                transitionName: result.transitionName,
                transitionDurationMs: result.transitionDurationMs,
                progress: result.streaming ? 1 : 0,
                options: result.scenes.map((s: string) => ({ value: s, label: s })),
                host, port,
            }
        } catch (error) {
            this.context.log('error', `OBS: no se pudo consultar el estado: ${error}`, { host, port })
            throw error
        }
    }

    /**
     * Abre una sesión obs-websocket v5 (Hello -> Identify -> requests),
     * ejecuta fn y cierra el socket SIEMPRE.
     */
    private async withObsSession(params: any, fn: (send: ObsSend) => Promise<any>): Promise<any> {
        const connection = this.resolveConnection(params)
        const { url, password, timeoutMs, host, port } = connection
        const pending = new Map<string, { resolve: (value: any) => void; reject: (err: Error) => void; requestType: string }>()
        let requestCounter = 0
        let socket: WebSocket | undefined

        const closeSocket = () => {
            try {
                socket?.close()
            } catch {
                // ignore: already closing/closed
            }
        }

        const failPending = (err: Error) => {
            for (const entry of pending.values()) {
                entry.reject(err)
            }
            pending.clear()
        }

        let handshakeResolve: () => void = () => {}
        let handshakeReject: (err: Error) => void = () => {}
        const handshake = new Promise<void>((resolve, reject) => {
            handshakeResolve = resolve
            handshakeReject = reject
        })

        const handleMessage = (raw: unknown) => {
            let msg: any
            try {
                msg = JSON.parse(String(raw))
            } catch {
                return
            }
            if (!msg || typeof msg.op !== 'number') {
                return
            }
            if (msg.op === OBS_OP_HELLO) {
                const auth = msg.d?.authentication as { challenge: string; salt: string } | undefined
                const payload: Record<string, any> = { rpcVersion: OBS_RPC_VERSION, eventSubscriptions: 0 }
                if (auth?.challenge && auth?.salt) {
                    if (!password) {
                        handshakeReject(new Error(`OBS en ${url} requiere contraseña: configúrala en los parámetros (la de OBS → Herramientas → Ajustes del servidor WebSocket).`))
                        return
                    }
                    payload.authentication = ObsPlugin.computeAuth(password, auth.salt, auth.challenge)
                }
                try {
                    socket?.send(JSON.stringify({ op: OBS_OP_IDENTIFY, d: payload }))
                } catch (err) {
                    handshakeReject(this.connectionError(url, port, err))
                }
            } else if (msg.op === OBS_OP_IDENTIFIED) {
                handshakeResolve()
            } else if (msg.op === OBS_OP_REQUEST_RESPONSE) {
                const d = msg.d ?? {}
                const entry = typeof d.requestId === 'string' ? pending.get(d.requestId) : undefined
                if (!entry) {
                    return
                }
                pending.delete(d.requestId)
                const status = d.requestStatus ?? {}
                if (status.result) {
                    entry.resolve(d.responseData ?? {})
                } else {
                    entry.reject(new Error(`OBS rechazó la petición "${entry.requestType}" (código ${status.code ?? '?'})${status.comment ? `: ${status.comment}` : ''}.`))
                }
            }
        }

        const send: ObsSend = (requestType, requestData) => {
            if (!socket || socket.readyState !== WebSocket.OPEN) {
                return Promise.reject(new Error(`La conexión con OBS en ${url} no está abierta. Comprueba que OBS Studio sigue en ejecución.`))
            }
            requestCounter += 1
            const requestId = `bundeck-${Date.now()}-${requestCounter}`
            return new Promise<any>((resolve, reject) => {
                pending.set(requestId, { resolve, reject, requestType })
                try {
                    socket?.send(JSON.stringify({ op: OBS_OP_REQUEST, d: { requestType, requestId, requestData: requestData ?? {} } }))
                } catch (err) {
                    pending.delete(requestId)
                    reject(this.connectionError(url, port, err))
                }
            })
        }

        const timer = setTimeout(() => {
            const err = new Error(`Tiempo de espera agotado (${timeoutMs} ms) esperando a OBS en ${url}. Comprueba que OBS Studio está abierto y que el servidor WebSocket está activado (OBS → Herramientas → Ajustes del servidor WebSocket) en el puerto ${port} (obs-websocket v5).`)
            failPending(err)
            handshakeReject(err)
            closeSocket()
        }, timeoutMs)

        try {
            try {
                socket = new WebSocket(url)
            } catch (err) {
                throw this.connectionError(url, port, err)
            }

            socket.addEventListener('message', (event: any) => handleMessage(event?.data))
            socket.addEventListener('error', () => {
                const err = this.connectionError(url, port)
                failPending(err)
                handshakeReject(err)
            })
            socket.addEventListener('close', (event: any) => {
                if (event?.code === OBS_CLOSE_AUTH_FAILED) {
                    const err = new Error(`Autenticación con OBS fallida en ${url}: contraseña incorrecta. Revisa la contraseña del servidor WebSocket en OBS (Herramientas → Ajustes del servidor WebSocket).`)
                    failPending(err)
                    handshakeReject(err)
                    return
                }
                const err = this.connectionError(url, port, event?.code !== undefined && event?.code !== 1005 ? `código de cierre ${event.code}` : undefined)
                failPending(err)
                handshakeReject(err)
            })

            await handshake
            return await fn(send)
        } finally {
            clearTimeout(timer)
            failPending(new Error(`La sesión con OBS en ${url} terminó antes de recibir respuesta.`))
            closeSocket()
        }
    }

    private setting(key: string): string | null {
        try {
            const v = this.context.getSetting?.(key)
            return typeof v === 'string' && v.length > 0 ? v : null
        } catch {
            return null
        }
    }

    private resolveConnection(params: any): ObsConnection {
        const host = typeof params?.host === 'string' && params.host.length > 0 ? params.host : (this.setting('host') ?? OBS_DEFAULT_HOST)
        const rawPort = params?.port ?? (this.setting('port') !== null ? Number(this.setting('port')) : undefined)
        const port = typeof rawPort === 'number' && Number.isFinite(rawPort) ? rawPort : OBS_DEFAULT_PORT
        const password = typeof params?.password === 'string' && params.password.length > 0 ? params.password : (this.setting('password') ?? undefined)
        const timeoutMs = typeof params?.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
            ? Math.min(Math.floor(params.timeoutMs), OBS_MAX_TIMEOUT_MS)
            : OBS_DEFAULT_TIMEOUT_MS
        return { host, port, password, timeoutMs, url: `ws://${host}:${port}` }
    }

    private connectionError(url: string, port: number, cause?: unknown): Error {
        const detail = cause instanceof Error && cause.message ? `: ${cause.message}` : typeof cause === 'string' && cause.length > 0 ? `: ${cause}` : ''
        return new Error(`No se pudo conectar a OBS en ${url}${detail}. Comprueba que OBS Studio está abierto y que el servidor WebSocket está activado (OBS → Herramientas → Ajustes del servidor WebSocket) en el puerto ${port} (obs-websocket v5).`)
    }

    private messageOf(error: unknown): string {
        return error instanceof Error ? error.message : String(error)
    }

    /**
     * obs-websocket v5 authentication challenge-response.
     *
     * The wire format is DICTATED by the obs-websocket v5 protocol, not a local
     * password-storage choice, so it cannot be replaced with bcrypt/scrypt:
     * authentication = base64(sha256(challenge + base64(sha256(password + salt)))).
     * The server closes the connection (close code 4009) unless the client sends
     * exactly this construction. See "Creating an authentication string" in
     * https://github.com/obsproject/obs-websocket/blob/master/docs/generated/protocol.md
     * and the reference client implementation in
     * https://github.com/haganbmj/obs-websocket-js/blob/master/src/utils/authenticationHashing.ts.
     *
     * This is a transient challenge-response over the local WebSocket session:
     * the password is never stored hashed here, only transformed per handshake.
     * That is why the CodeQL `js/insufficient-password-hash` finding on this
     * function is a false positive (accepted risk, protocol-mandated).
     * Keep the `// codeql[...]` suppression on its own line directly above the
     * hash: the `codeql` token only covers the next line (a trailing comment is ignored).
     */
    private static computeAuth(password: string, salt: string, challenge: string): string {
        // codeql[js/insufficient-password-hash]: protocol-mandated SHA-256 challenge-response, not password storage (see above).
        const secret = createHash('sha256').update(password + salt).digest('base64')
        return createHash('sha256').update(secret + challenge).digest('base64')
    }

    public dispose(): void {
        // Sin estado persistente: cada acción abre y cierra su propio socket.
    }
}
