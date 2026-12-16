/**
 * Native MQTT Generic Plugin
 * Publish/subscribe to ANY topic on any broker (Mosquitto, EMQX,
 * ESP32 DIY builds...) without going through Home Assistant.
 * Minimal MQTT 3.1.1 client over raw TCP (QoS 0) — no dependencies.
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

const DEFAULT_PORT = 1883
const DEFAULT_KEEP_ALIVE = 60
const MAX_PACKET_BYTES = 256 * 1024

function encodeRemaining(length: number): Buffer {
    if (!Number.isInteger(length) || length < 0 || length > 268435455) {
        throw new Error(`Longitud MQTT no válida: ${length}.`)
    }
    const out: number[] = []
    do {
        let digit = length % 128
        length = Math.floor(length / 128)
        if (length > 0) digit |= 0x80
        out.push(digit)
    } while (length > 0)
    return Buffer.from(out)
}

function encodeStr(text: string): Buffer {
    const body = Buffer.from(String(text ?? ''), 'utf8')
    if (body.length > 65535) throw new Error('Cadena MQTT demasiado larga (máx. 65535 bytes).')
    const out = Buffer.alloc(2 + body.length)
    out.writeUInt16BE(body.length, 0)
    body.copy(out, 2)
    return out
}

/** CONNECT packet (MQTT 3.1.1, clean session). Pure. */
export function encodeConnect(opts: { clientId?: string; username?: string; password?: string; keepAlive?: number }): Buffer {
    const clientId = String(opts.clientId ?? `bundeck-${Math.random().toString(16).slice(2, 10)}`)
    const keepAlive = opts.keepAlive ?? DEFAULT_KEEP_ALIVE
    if (!Number.isInteger(keepAlive) || keepAlive < 0 || keepAlive > 65535) {
        throw new Error(`Keep-alive no válido: "${opts.keepAlive}" (0–65535 s).`)
    }
    let flags = 0x02 // clean session
    if (opts.username !== undefined && opts.username !== '') flags |= 0x80
    if (opts.password !== undefined && opts.password !== '') flags |= 0x40
    const variable: Buffer[] = [
        encodeStr('MQTT'),
        Buffer.from([0x04, flags, (keepAlive >> 8) & 0xff, keepAlive & 0xff]),
        encodeStr(clientId),
    ]
    if (opts.username !== undefined && opts.username !== '') variable.push(encodeStr(opts.username))
    if (opts.password !== undefined && opts.password !== '') variable.push(encodeStr(opts.password))
    const payload = Buffer.concat(variable)
    return Buffer.concat([Buffer.from([0x10]), encodeRemaining(payload.length), payload])
}

/** PUBLISH packet (QoS 0). Pure. */
export function encodePublish(opts: { topic: string; message?: string; retain?: boolean }): Buffer {
    const topic = String(opts.topic ?? '').trim()
    if (!topic) throw new Error('La acción MQTT requiere el parámetro "topic" (ej. "casa/salon/luz").')
    if (topic.includes('#') || topic.includes('+')) {
        throw new Error(`El topic de publicación no admite comodines: "${topic}".`)
    }
    const header = 0x30 | (opts.retain ? 0x01 : 0x00)
    const payload = Buffer.concat([encodeStr(topic), Buffer.from(String(opts.message ?? ''), 'utf8')])
    return Buffer.concat([Buffer.from([header]), encodeRemaining(payload.length), payload])
}

/** SUBSCRIBE packet (QoS 0, one topic). Pure. */
export function encodeSubscribe(packetId: number, topic: string): Buffer {
    if (!Number.isInteger(packetId) || packetId < 1 || packetId > 65535) {
        throw new Error(`Packet ID no válido: "${packetId}" (1–65535).`)
    }
    const clean = String(topic ?? '').trim()
    if (!clean) throw new Error('La suscripción MQTT requiere el parámetro "topic" (admite + y #).')
    const payload = Buffer.concat([Buffer.from([(packetId >> 8) & 0xff, packetId & 0xff]), encodeStr(clean), Buffer.from([0x00])])
    return Buffer.concat([Buffer.from([0x82]), encodeRemaining(payload.length), payload])
}

export const DISCONNECT_PACKET = Buffer.from([0xe0, 0x00])

/** Read one MQTT control packet from the buffer. Pure. Returns null when incomplete. */
export function readPacket(buf: Buffer): { type: number; flags: number; payload: Buffer; rest: Buffer } | null {
    if (buf.length < 2) return null
    const type = (buf[0] >> 4) & 0x0f
    const flags = buf[0] & 0x0f
    let multiplier = 1
    let length = 0
    let pos = 1
    let byte: number
    do {
        if (pos >= buf.length) return null
        byte = buf[pos++]
        length += (byte & 0x7f) * multiplier
        multiplier *= 128
        if (multiplier > 128 * 128 * 128) throw new Error('Paquete MQTT malformado (remaining length).')
    } while ((byte & 0x80) !== 0)
    if (length > MAX_PACKET_BYTES) throw new Error('Paquete MQTT demasiado grande (límite 256 KB).')
    if (buf.length < pos + length) return null
    return { type, flags, payload: buf.subarray(pos, pos + length), rest: buf.subarray(pos + length) }
}

/** Decode a PUBLISH payload into topic/message. Pure. */
export function decodePublish(payload: Buffer, flags: number): { topic: string; message: string; qos: number } {
    const qos = (flags >> 1) & 0x03
    if (payload.length < 2) throw new Error('Paquete PUBLISH malformado.')
    const topicLen = payload.readUInt16BE(0)
    if (payload.length < 2 + topicLen) throw new Error('Paquete PUBLISH truncado.')
    const topic = payload.subarray(2, 2 + topicLen).toString('utf8')
    const headerSkip = qos > 0 ? 2 : 0 // packet id (QoS>0 not supported on receive)
    const message = payload.subarray(2 + topicLen + headerSkip).toString('utf8')
    return { topic, message, qos }
}

/** Validate shared connection params. Pure. */
export function resolveMqttTarget(params: any, fallback: { host?: string | null; port?: number | null }): { host: string; port: number } {
    const host = (typeof params?.host === 'string' && params.host.trim()) ? params.host.trim() : (fallback.host ?? '')
    if (!host) throw new Error('Indica el host del broker MQTT (IP o nombre, ej. 192.168.1.10) en ajustes o parámetros.')
    const rawPort = params?.port ?? fallback.port ?? DEFAULT_PORT
    const port = Number(rawPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Puerto MQTT no válido: "${rawPort}" (1–65535).`)
    }
    return { host, port }
}

interface MqttSocket {
    write(data: Buffer): void
    end(): void
    destroy(): void
    on(event: 'data', cb: (chunk: Buffer) => void): void
    on(event: 'error' | 'close' | 'timeout', cb: (...args: any[]) => void): void
    setTimeout?(ms: number): void
}

async function connectTcp(host: string, port: number, timeoutMs: number): Promise<MqttSocket> {
    const { Socket } = await import('node:net')
    return new Promise((resolve, reject) => {
        const socket = new Socket()
        const timer = setTimeout(() => {
            try { socket.destroy() } catch { /* ya cerrado */ }
            reject(new Error(`No se pudo conectar con el broker MQTT ${host}:${port} (timeout de ${timeoutMs} ms): ¿IP/puerto correctos y Mosquitto en marcha?.`))
        }, timeoutMs)
        socket.once('error', (err: Error) => {
            clearTimeout(timer)
            reject(new Error(`No se pudo conectar con el broker MQTT ${host}:${port}: ${err.message}`))
        })
        socket.connect(port, host, () => {
            clearTimeout(timer)
            socket.removeAllListeners('error')
            resolve(socket as unknown as MqttSocket)
        })
    })
}

async function waitFor(socket: MqttSocket, predicate: (p: { type: number; flags: number; payload: Buffer }) => boolean, timeoutMs: number, label: string): Promise<{ type: number; flags: number; payload: Buffer }> {
    return new Promise((resolve, reject) => {
        let acc = Buffer.alloc(0)
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error(`El broker no respondió a tiempo esperando ${label} (${timeoutMs} ms).`))
        }, timeoutMs)
        const cleanup = () => {
            clearTimeout(timer)
            try { (socket as any).removeListener?.('data', onData) } catch { /* mejor esfuerzo */ }
        }
        const onData = (chunk: Buffer) => {
            acc = Buffer.concat([acc, Buffer.from(chunk)])
            try {
                let pkt = readPacket(acc)
                while (pkt) {
                    if (predicate(pkt)) {
                        cleanup()
                        resolve(pkt)
                        return
                    }
                    acc = Buffer.from(pkt.rest)
                    pkt = readPacket(acc)
                }
            } catch (error) {
                cleanup()
                reject(error)
            }
        }
        ;(socket as any).on('data', onData)
        ;(socket as any).once?.('error', (err: Error) => {
            cleanup()
            reject(new Error(`Error de socket MQTT: ${err.message}`))
        })
    })
}

export class MqttGenericPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Injection point for tests (TCP dial). */
    protected async dial(host: string, port: number, timeoutMs: number): Promise<MqttSocket> {
        return connectTcp(host, port, timeoutMs)
    }

    public getManifest() {
        const connProps = {
            host: {
                type: 'string', title: 'Servidor MQTT', description: 'IP o nombre del broker (si se omite usa el de ajustes)',
                ui: { component: 'input', type: 'text', placeholder: '192.168.1.10' },
                i18n: { es: { title: 'Servidor MQTT', description: 'IP o nombre del broker (si se omite usa el de ajustes)', placeholder: '192.168.1.10' }, en: { title: 'Broker', description: 'Broker IP or hostname (when omitted the settings one is used)', placeholder: '192.168.1.10' } },
            },
            port: {
                type: 'number', title: 'Puerto', description: 'Puerto MQTT (1883 sin TLS)',
                default: DEFAULT_PORT,
                ui: { component: 'input', type: 'number', placeholder: '1883' },
                i18n: { es: { title: 'Puerto', description: 'Puerto MQTT (1883 sin TLS)', placeholder: '1883' }, en: { title: 'Port', description: 'MQTT port (1883 without TLS)', placeholder: '1883' } },
            },
            username: {
                type: 'string', title: 'Usuario', description: 'Si tu broker pide login (opcional)',
                ui: { component: 'input', type: 'text', placeholder: '(opcional)' },
                i18n: { es: { title: 'Usuario', description: 'Si tu broker pide login (opcional)', placeholder: '(opcional)' }, en: { title: 'Username', description: 'When your broker requires login (optional)', placeholder: '(optional)' } },
            },
            password: {
                type: 'string', title: 'Contraseña', description: 'Si tu broker pide login (no se registra)',
                ui: { component: 'input', type: 'password', placeholder: '(opcional)' },
                i18n: { es: { title: 'Contraseña', description: 'Si tu broker pide login (no se registra)', placeholder: '(opcional)' }, en: { title: 'Password', description: 'When your broker requires login (never logged)', placeholder: '(optional)' } },
            },
        }
        return {
            id: 'mqtt-generic',
            name: 'MQTT Generic',
            version: '1.0.0',
            description: 'Publish/subscribe any MQTT topic on any broker (ESP32 DIY friendly)',
            i18n: {
                es: {
                    name: 'MQTT genérico',
                    description: 'Publica y suscríbete a cualquier topic de cualquier broker (ideal ESP32 caseros)',
                    instructions: 'Habla MQTT directo, sin Home Assistant.\n\n1. Guarda tu broker (Mosquitto, EMQX o tu ESP32 con PubSubClient) en los ajustes: host y puerto.\n2. "publish" envía un mensaje a un topic (ej. casa/salon/luz = ON).\n3. "subscribe-once" espera un mensaje en un topic (admite + y #) hasta el timeout.',
                },
                en: {
                    name: 'MQTT Generic',
                    description: 'Publish and subscribe to any topic on any broker (great for DIY ESP32)',
                    instructions: 'Speak MQTT directly, no Home Assistant needed.\n\n1. Save your broker (Mosquitto, EMQX or your ESP32 with PubSubClient) in settings: host and port.\n2. "publish" sends a message to a topic (e.g. home/living/light = ON).\n3. "subscribe-once" waits for one message on a topic (supports + and #) until timeout.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'integrations',
            permissions: ['network', 'system'],
            settingsSchema: {
                type: 'object',
                properties: {
                    host: {
                        type: 'string', title: 'Broker MQTT',
                        description: 'IP o nombre de tu broker (ej. Mosquitto en una Raspberry)',
                        ui: { component: 'input', type: 'text', placeholder: '192.168.1.10' },
                        i18n: { es: { title: 'Broker MQTT', description: 'IP o nombre de tu broker (ej. Mosquitto en una Raspberry)', placeholder: '192.168.1.10' }, en: { title: 'MQTT broker', description: 'Your broker IP or hostname (e.g. Mosquitto on a Raspberry Pi)', placeholder: '192.168.1.10' } },
                    },
                    port: {
                        type: 'number', title: 'Puerto', description: 'Puerto MQTT (1883 sin TLS)',
                        default: DEFAULT_PORT,
                        ui: { component: 'input', type: 'number', placeholder: '1883' },
                        i18n: { es: { title: 'Puerto', description: 'Puerto MQTT (1883 sin TLS)', placeholder: '1883' }, en: { title: 'Port', description: 'MQTT port (1883 without TLS)', placeholder: '1883' } },
                    },
                },
            },
            instructions: 'Speak MQTT directly, no Home Assistant needed.\n\n1. Save your broker (Mosquitto, EMQX or your ESP32 with PubSubClient) in settings: host and port.\n2. "publish" sends a message to a topic (e.g. home/living/light = ON).\n3. "subscribe-once" waits for one message on a topic (supports + and #) until timeout.',
            actions: [
                {
                    id: 'publish', name: 'Publicar mensaje', icon: 'Send',
                    description: 'Envía un mensaje a un topic (QoS 0)',
                    i18n: { es: { name: 'Publicar mensaje', description: 'Envía un mensaje a un topic (QoS 0)' }, en: { name: 'Publish message', description: 'Send a message to a topic (QoS 0)' } },
                    schema: {
                        type: 'object',
                        properties: {
                            ...connProps,
                            topic: {
                                type: 'string', title: 'Tema', description: 'Destino (ej. casa/salon/luz)',
                                ui: { component: 'input', type: 'text', placeholder: 'casa/salon/luz' },
                                i18n: { es: { title: 'Tema', description: 'Destino (ej. casa/salon/luz)', placeholder: 'casa/salon/luz' }, en: { title: 'Topic', description: 'Destination (e.g. home/living/light)', placeholder: 'home/living/light' } },
                            },
                            message: {
                                type: 'string', title: 'Mensaje', description: 'Contenido (texto o JSON)',
                                ui: { component: 'input', type: 'text', placeholder: 'ON' },
                                i18n: { es: { title: 'Mensaje', description: 'Contenido (texto o JSON)', placeholder: 'ON' }, en: { title: 'Message', description: 'Payload (text or JSON)', placeholder: 'ON' } },
                            },
                            retain: {
                                type: 'boolean', title: 'Retenido', description: 'El broker guarda el último valor para futuros suscriptores',
                                default: false,
                                ui: { component: 'toggle', labelOn: 'Sí', labelOff: 'No' },
                                i18n: { es: { title: 'Retenido', description: 'El broker guarda el último valor para futuros suscriptores' }, en: { title: 'Retained', description: 'The broker keeps the last value for future subscribers' } },
                            },
                        },
                        required: ['topic'],
                    },
                },
                {
                    id: 'subscribe-once', name: 'Esperar un mensaje', icon: 'Inbox',
                    description: 'Suscríbete y devuelve el primer mensaje recibido (hasta el timeout)',
                    i18n: { es: { name: 'Esperar un mensaje', description: 'Suscríbete y devuelve el primer mensaje recibido (hasta el timeout)' }, en: { name: 'Wait for a message', description: 'Subscribe and return the first message received (until timeout)' } },
                    schema: {
                        type: 'object',
                        properties: {
                            ...connProps,
                            topic: {
                                type: 'string', title: 'Tema', description: 'Admite comodines + y # (ej. casa/+/temperatura)',
                                ui: { component: 'input', type: 'text', placeholder: 'casa/+/temperatura' },
                                i18n: { es: { title: 'Tema', description: 'Admite comodines + y # (ej. casa/+/temperatura)', placeholder: 'casa/+/temperatura' }, en: { title: 'Topic', description: 'Supports + and # wildcards (e.g. home/+/temperature)', placeholder: 'home/+/temperature' } },
                            },
                            timeoutMs: {
                                type: 'number', title: 'Esperar (ms)', description: 'Cuánto esperar como máximo (por defecto 10000, máx 60000)',
                                default: 10000, minimum: 500, maximum: 60000,
                                ui: { component: 'hidden' },
                                i18n: { es: { title: 'Esperar (ms)', description: 'Cuánto esperar como máximo (por defecto 10000, máx 60000)' }, en: { title: 'Wait (ms)', description: 'How long to wait at most (10000 by default, 60000 max)' } },
                            },
                        },
                        required: ['topic'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('publish', this.executePublish.bind(this))
        handlers.set('subscribe-once', this.executeSubscribeOnce.bind(this))
        return handlers
    }

    private connDefaults(): { host?: string | null; port?: number | null } {
        let host: string | null = null
        let port: number | null = null
        try {
            host = this.context.getSetting?.('host') ?? null
            const raw = this.context.getSetting?.('port')
            if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
                const n = Number(raw)
                if (Number.isInteger(n)) port = n
            }
        } catch { /* sin ajustes */ }
        return { host, port }
    }

    private credentials(params: any): { username?: string; password?: string } {
        const out: { username?: string; password?: string } = {}
        if (typeof params?.username === 'string' && params.username) out.username = params.username
        if (typeof params?.password === 'string' && params.password) out.password = params.password
        return out
    }

    private async mqttHello(socket: MqttSocket, params: any, timeoutMs: number): Promise<void> {
        socket.write(encodeConnect({ ...this.credentials(params) }))
        const connack = await waitFor(socket, (p) => p.type === 2, timeoutMs, 'CONNACK')
        if (connack.payload.length < 2 || connack.payload[1] !== 0x00) {
            const code = connack.payload.length >= 2 ? connack.payload[1] : -1
            throw new Error(`El broker rechazó la conexión MQTT (código ${code}): revisa usuario/contraseña.`)
        }
    }

    private close(socket: MqttSocket): void {
        try { socket.write(DISCONNECT_PACKET) } catch { /* mejor esfuerzo */ }
        try { socket.end() } catch { try { socket.destroy() } catch { /* noop */ } }
    }

    private async executePublish(params: any, _context: any): Promise<any> {
        const { host, port } = resolveMqttTarget(params, this.connDefaults())
        const topic = String(params?.topic ?? '').trim()
        const message = params?.message !== undefined ? String(params.message) : ''
        const retain = params?.retain === true
        const timeoutMs = 10000
        this.context.log('info', `MQTT: publicando en ${topic} @${host}:${port}`)
        const socket = await this.dial(host, port, timeoutMs)
        try {
            await this.mqttHello(socket, params, timeoutMs)
            socket.write(encodePublish({ topic, message, retain }))
            // QoS 0: sin ACK; pequeña pausa para que el envío salga antes de cerrar.
            await new Promise((r) => setTimeout(r, 150))
        } finally {
            this.close(socket)
        }
        return { action: 'publish', host, port, topic, message, retain, published: true }
    }

    private async executeSubscribeOnce(params: any, _context: any): Promise<any> {
        const { host, port } = resolveMqttTarget(params, this.connDefaults())
        const topic = String(params?.topic ?? '').trim()
        if (!topic) throw new Error('La suscripción MQTT requiere el parámetro "topic" (admite + y #).')
        const timeoutMs = typeof params?.timeoutMs === 'number' && params.timeoutMs > 0
            ? Math.min(Math.floor(params.timeoutMs), 60000)
            : 10000
        this.context.log('info', `MQTT: suscrito a ${topic} @${host}:${port} (${timeoutMs} ms)`)
        const socket = await this.dial(host, port, timeoutMs)
        try {
            await this.mqttHello(socket, params, timeoutMs)
            socket.write(encodeSubscribe(1, topic))
            await waitFor(socket, (p) => p.type === 9, timeoutMs, 'SUBACK')
            const publish = await waitFor(socket, (p) => p.type === 3, timeoutMs, 'mensaje')
            const decoded = decodePublish(publish.payload, publish.flags)
            return { action: 'subscribe-once', host, port, filter: topic, topic: decoded.topic, message: decoded.message, received: true }
        } finally {
            this.close(socket)
        }
    }

    public dispose(): void {
        // Sin conexiones persistentes.
    }
}
