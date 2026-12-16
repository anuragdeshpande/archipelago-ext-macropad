/**
 * Native VLC Pro Plugin
 * Precise control of VLC media player through its HTTP interface
 * (requests/status.json) — real playback, playlist, fullscreen and
 * snapshot commands instead of generic media keys.
 *
 * Enable it in VLC: Tools -> Preferences -> Show settings "All" ->
 * Interface -> Main interfaces -> check "Web", then
 * Interface -> Main interfaces -> Lua -> set the HTTP password
 * (or start VLC with --http-password). Default port is 8080.
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { getAssetsDir } from '../paths'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const VLC_DEFAULT_HOST = 'localhost'
const VLC_DEFAULT_PORT = 8080
const VLC_DEFAULT_TIMEOUT_MS = 10000
const VLC_MAX_TIMEOUT_MS = 60000
const REQUEST_TIMEOUT_MS = 10000

/** VLC volume scale: 0-512, 256 is 100%. */
export const VLC_VOLUME_MAX = 512
export const VLC_VOLUME_FULL = 256

export interface VlcConnection {
    host: string
    port: number
    password?: string
    timeoutMs: number
    baseUrl: string
}

/** Base URL of the VLC HTTP interface. Pure. */
export function vlcBaseUrl(host: string, port: number): string {
    const h = typeof host === 'string' && host.trim() ? host.trim() : VLC_DEFAULT_HOST
    const p = typeof port === 'number' && Number.isFinite(port) && port > 0 ? Math.floor(port) : VLC_DEFAULT_PORT
    return `http://${h}:${p}`
}

/** Basic auth header for the VLC HTTP interface (empty user). Pure. */
export function vlcAuthHeader(password?: string): Record<string, string> {
    if (typeof password !== 'string' || password.length === 0) return {}
    return { Authorization: `Basic ${Buffer.from(`:${password}`).toString('base64')}` }
}

/**
 * Validate a volume level for `?command=volume&val=`.
 * Accepts an absolute integer (0-512), a percent ("50%") or a
 * relative adjustment ("+10", "-16"). Pure (throws on invalid input).
 */
export function normalizeVlcVolume(level: unknown): string {
    const raw = typeof level === 'number' ? String(level) : typeof level === 'string' ? level.trim() : ''
    if (!/^[+-]?\d+%?$/.test(raw)) {
        throw new Error(`Invalid volume level "${level}": use an absolute value 0-${VLC_VOLUME_MAX} (${VLC_VOLUME_FULL} = 100%), a percent like "50%" or a relative adjustment like "+10" / "-16".`)
    }
    const unsigned = raw.replace(/^[+-]/, '')
    if (unsigned.endsWith('%')) {
        const pct = Number(unsigned.slice(0, -1))
        if (!Number.isFinite(pct) || pct < 0 || pct > 400) {
            throw new Error(`Invalid volume percent "${raw}": use 0% to 400%.`)
        }
        return raw
    }
    const absolute = Number(unsigned)
    if (!Number.isFinite(absolute) || absolute < 0 || absolute > VLC_VOLUME_MAX) {
        throw new Error(`Invalid volume value "${raw}": use 0-${VLC_VOLUME_MAX} (${VLC_VOLUME_FULL} = 100%), a percent or a relative adjustment.`)
    }
    return raw
}

/** Summarize a VLC status.json payload. Pure (null-safe). */
export function parseVlcStatus(json: any): { state: string; volume: number | null; fullscreen: boolean; title: string | null } {
    const state = typeof json?.state === 'string' ? json.state : 'unknown'
    const volume = typeof json?.volume === 'number' ? json.volume : null
    const rawFs = json?.fullscreen
    const fullscreen = rawFs === true || rawFs === 1 || rawFs === 'true'
    const meta = json?.information?.category?.meta as Record<string, unknown> | undefined
    const title = meta && typeof meta.filename === 'string' && meta.filename
        ? meta.filename
        : (typeof json?.information?.category?.meta?.title === 'string' ? json.information.category.meta.title : null)
    return { state, volume, fullscreen, title }
}

function vlcConnectionProps(): Record<string, any> {
    return {
        host: {
            type: 'string',
            title: 'VLC host',
            description: 'Machine running VLC (normally localhost)',
            default: 'localhost',
            ui: { component: 'input', type: 'text', placeholder: 'localhost' },
            i18n: { es: { 'title': 'Servidor de VLC', 'description': 'Equipo donde se ejecuta VLC (normalmente localhost)', 'placeholder': 'localhost' }, en: { 'title': 'VLC host', 'description': 'Machine running VLC (normally localhost)', 'placeholder': 'localhost' } },
        },
        port: {
            type: 'number',
            title: 'HTTP port',
            description: 'VLC web interface port (8080 by default)',
            default: 8080,
            minimum: 1,
            maximum: 65535,
            ui: { component: 'input', type: 'number', min: 1, max: 65535, placeholder: '8080' },
            i18n: { es: { 'title': 'Puerto HTTP', 'description': 'Puerto de la interfaz web de VLC (8080 por defecto)', 'placeholder': '8080' }, en: { 'title': 'HTTP port', 'description': 'VLC web interface port (8080 by default)', 'placeholder': '8080' } },
        },
        password: {
            type: 'string',
            title: 'HTTP password',
            description: 'Lua HTTP password from the VLC preferences (empty when VLC has none)',
            secret: true,
            ui: { component: 'input', type: 'password', placeholder: '(optional)' },
            i18n: { es: { 'title': 'Contraseña HTTP', 'description': 'Contraseña HTTP de Lua en las preferencias de VLC (vacía si VLC no tiene)', 'placeholder': '(opcional)' }, en: { 'title': 'HTTP password', 'description': 'Lua HTTP password from the VLC preferences (empty when VLC has none)', 'placeholder': '(optional)' } },
        },
        timeoutMs: {
            type: 'number',
            title: 'Timeout (ms)',
            description: 'Maximum wait for the VLC response in milliseconds',
            default: 10000,
            minimum: 500,
            maximum: 60000,
            ui: { component: 'hidden' },
            i18n: { es: { 'title': 'Tiempo límite (ms)', 'description': 'Espera máxima de la respuesta de VLC en milisegundos' }, en: { 'title': 'Timeout (ms)', 'description': 'Maximum wait for the VLC response in milliseconds' } },
        },
    }
}

export class VlcProPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        const connection = vlcConnectionProps()
        return {
            id: 'vlc-pro',
            name: 'VLC Pro',
            version: '1.0.0',
            description: 'Control VLC playback, playlist, fullscreen, snapshots and volume over its HTTP interface',
            i18n: {
                es: {
                    name: 'VLC Pro',
                    description: 'Controla la reproducción, lista, pantalla completa, capturas y volumen de VLC vía su interfaz HTTP',
                    instructions: 'Para conectar con VLC:\n\n1. En VLC ve a Herramientas → Preferencias → "Mostrar ajustes: Todos" → Interfaz → Interfaces principales y activa "Web" (puerto 8080 por defecto).\n2. En Interfaz → Interfaces principales → Lua pon una contraseña HTTP (o arranca VLC con --http-password) y reinicia VLC.\n3. Guarda el servidor, puerto y contraseña aquí o en cada acción. Cada botón tiene prioridad sobre estos valores.\n\nLas capturas ("snapshot") se guardan en la carpeta de capturas del equipo con VLC (Preferencias → Vídeo → Directorio de capturas); si VLC corre en este mismo equipo, la acción copia el PNG más reciente a los assets de BunDeck.',
                },
                en: {
                    name: 'VLC Pro',
                    description: 'Control VLC playback, playlist, fullscreen, snapshots and volume over its HTTP interface',
                    instructions: 'To connect to VLC:\n\n1. In VLC go to Tools → Preferences → "Show settings: All" → Interface → Main interfaces and enable "Web" (port 8080 by default).\n2. Under Interface → Main interfaces → Lua set an HTTP password (or start VLC with --http-password) and restart VLC.\n3. Save the host, port and password here or on each action. Each button takes priority over these values.\n\nSnapshots are stored in the snapshot folder of the machine running VLC (Preferences → Video → Snapshot directory); when VLC runs on this same machine, the action copies the newest PNG into the BunDeck assets.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'media',
            permissions: ['http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    host: {
                        type: 'string',
                        title: 'VLC host',
                        description: 'Machine running VLC. Each action parameters take priority over these values.',
                        default: 'localhost',
                        ui: { component: 'input', type: 'text', placeholder: 'localhost' },
                        i18n: { es: { 'title': 'Servidor de VLC', 'description': 'Equipo donde se ejecuta VLC. Los parámetros de cada acción tienen prioridad sobre estos valores.', 'placeholder': 'localhost' }, en: { 'title': 'VLC host', 'description': 'Machine running VLC. Each action parameters take priority over these values.', 'placeholder': 'localhost' } },
                    },
                    port: {
                        type: 'number',
                        title: 'HTTP port',
                        description: 'VLC web interface port',
                        default: 8080,
                        minimum: 1,
                        maximum: 65535,
                        ui: { component: 'input', type: 'number', placeholder: '8080' },
                        i18n: { es: { 'title': 'Puerto HTTP', 'description': 'Puerto de la interfaz web de VLC', 'placeholder': '8080' }, en: { 'title': 'HTTP port', 'description': 'VLC web interface port', 'placeholder': '8080' } },
                    },
                    password: {
                        type: 'string',
                        title: 'HTTP password',
                        description: 'Lua HTTP password from the VLC preferences (leave empty when VLC has none)',
                        secret: true,
                        ui: { component: 'input', type: 'password', placeholder: '(optional)' },
                        i18n: { es: { 'title': 'Contraseña HTTP', 'description': 'Contraseña HTTP de Lua en las preferencias de VLC (vacía si VLC no tiene)', 'placeholder': '(opcional)' }, en: { 'title': 'HTTP password', 'description': 'Lua HTTP password from the VLC preferences (leave empty when VLC has none)', 'placeholder': '(optional)' } },
                    },
                },
            },
            instructions: 'To connect to VLC:\n\n1. In VLC go to Tools → Preferences → "Show settings: All" → Interface → Main interfaces and enable "Web" (port 8080 by default).\n2. Under Interface → Main interfaces → Lua set an HTTP password (or start VLC with --http-password) and restart VLC.\n3. Save the host, port and password here or on each action. Each button takes priority over these values.\n\nSnapshots are stored in the snapshot folder of the machine running VLC (Preferences → Video → Snapshot directory); when VLC runs on this same machine, the action copies the newest PNG into the BunDeck assets.',
            actions: [
                {
                    id: 'play-pause',
                    name: 'Play / pause',
                    description: 'Toggle VLC playback (plays the current item when stopped)',
                    i18n: { es: { name: 'Reproducir / pausar', description: 'Alterna la reproducción de VLC (reproduce el elemento actual si está detenido)' }, en: { name: 'Play / pause', description: 'Toggle VLC playback (plays the current item when stopped)' } },
                    icon: 'Play',
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'next',
                    name: 'Next item',
                    description: 'Jump to the next playlist item',
                    i18n: { es: { name: 'Siguiente elemento', description: 'Salta al siguiente elemento de la lista' }, en: { name: 'Next item', description: 'Jump to the next playlist item' } },
                    icon: 'SkipForward',
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'prev',
                    name: 'Previous item',
                    description: 'Jump back to the previous playlist item',
                    i18n: { es: { name: 'Elemento anterior', description: 'Vuelve al elemento anterior de la lista' }, en: { name: 'Previous item', description: 'Jump back to the previous playlist item' } },
                    icon: 'SkipBack',
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'fullscreen-toggle',
                    name: 'Toggle fullscreen',
                    description: 'Toggle the VLC fullscreen mode',
                    i18n: { es: { name: 'Alternar pantalla completa', description: 'Alterna el modo de pantalla completa de VLC' }, en: { name: 'Toggle fullscreen', description: 'Toggle the VLC fullscreen mode' } },
                    icon: 'Maximize',
                    schema: { type: 'object', properties: { ...connection }, required: [] },
                },
                {
                    id: 'snapshot',
                    name: 'Take snapshot',
                    description: 'Save a snapshot of the current frame (copied to assets when VLC runs locally)',
                    i18n: { es: { name: 'Guardar captura', description: 'Guarda una captura del fotograma actual (copiada a los assets si VLC corre en local)' }, en: { name: 'Take snapshot', description: 'Save a snapshot of the current frame (copied to assets when VLC runs locally)' } },
                    icon: 'Camera',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            snapshotDir: {
                                type: 'string',
                                title: 'VLC snapshot folder',
                                description: 'Folder where VLC stores snapshots (defaults to the OS pictures folder)',
                                ui: { component: 'input', type: 'text', placeholder: '(pictures folder)' },
                                i18n: { es: { 'title': 'Carpeta de capturas de VLC', 'description': 'Carpeta donde VLC guarda las capturas (por defecto la de imágenes del sistema)', 'placeholder': '(carpeta de imágenes)' }, en: { 'title': 'VLC snapshot folder', 'description': 'Folder where VLC stores snapshots (defaults to the OS pictures folder)', 'placeholder': '(pictures folder)' } },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'volume',
                    name: 'Set volume',
                    description: 'Set the VLC volume (0-512, percent or relative)',
                    i18n: { es: { name: 'Ajustar volumen', description: 'Ajusta el volumen de VLC (0-512, porcentaje o relativo)' }, en: { name: 'Set volume', description: 'Set the VLC volume (0-512, percent or relative)' } },
                    icon: 'Volume2',
                    schema: {
                        type: 'object',
                        properties: {
                            ...connection,
                            level: {
                                type: 'string',
                                title: 'Volume level',
                                description: 'Absolute 0-512 (256 = 100%), percent like "50%" or relative like "+10"',
                                ui: { component: 'input', type: 'text', placeholder: '256, 50% or +10' },
                                i18n: { es: { 'title': 'Nivel de volumen', 'description': 'Absoluto 0-512 (256 = 100%), porcentaje como "50%" o relativo como "+10"', 'placeholder': '256, 50% o +10' }, en: { 'title': 'Volume level', 'description': 'Absolute 0-512 (256 = 100%), percent like "50%" or relative like "+10"', 'placeholder': '256, 50% or +10' } },
                            },
                        },
                        required: ['level'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('play-pause', (p, c) => this.executeCommand(p, c, 'pl_pause', 'play-pause'))
        handlers.set('next', (p, c) => this.executeCommand(p, c, 'pl_next', 'next'))
        handlers.set('prev', (p, c) => this.executeCommand(p, c, 'pl_previous', 'prev'))
        handlers.set('fullscreen-toggle', (p, c) => this.executeCommand(p, c, 'fullscreen', 'fullscreen-toggle'))
        handlers.set('volume', this.executeVolume.bind(this))
        handlers.set('snapshot', this.executeSnapshot.bind(this))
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

    private resolveConnection(params: any): VlcConnection {
        const host = typeof params?.host === 'string' && params.host.trim().length > 0 ? params.host.trim() : (this.setting('host') ?? VLC_DEFAULT_HOST)
        const rawPort = params?.port ?? (this.setting('port') !== null ? Number(this.setting('port')) : undefined)
        const port = typeof rawPort === 'number' && Number.isFinite(rawPort) && rawPort > 0 ? Math.floor(rawPort) : VLC_DEFAULT_PORT
        const password = typeof params?.password === 'string' && params.password.length > 0 ? params.password : (this.setting('password') ?? undefined)
        const timeoutMs = typeof params?.timeoutMs === 'number' && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
            ? Math.min(Math.floor(params.timeoutMs), VLC_MAX_TIMEOUT_MS)
            : VLC_DEFAULT_TIMEOUT_MS
        return { host, port, password, timeoutMs, baseUrl: vlcBaseUrl(host, port) }
    }

    private unreachableError(connection: VlcConnection, cause?: unknown): Error {
        const detail = cause instanceof Error && cause.message ? `: ${cause.message}` : ''
        return new Error(
            `VLC is not reachable at ${connection.baseUrl}${detail}. ` +
            `Check that VLC is running and its web interface is enabled ` +
            `(Tools -> Preferences -> Show settings "All" -> Interface -> Main interfaces -> Web, ` +
            `port ${connection.port}), then retry.`
        )
    }

    private async vlcRequest(connection: VlcConnection, query: string): Promise<any> {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), connection.timeoutMs)
        let res: Response
        try {
            res = await fetch(`${connection.baseUrl}/requests/status.json${query}`, {
                headers: { ...vlcAuthHeader(connection.password) },
                signal: controller.signal,
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') {
                throw new Error(`VLC at ${connection.baseUrl} took too long (timeout of ${connection.timeoutMs} ms). Check that VLC is running and reachable.`)
            }
            throw this.unreachableError(connection, error)
        } finally {
            clearTimeout(timer)
        }
        if (res.status === 401) {
            throw new Error(
                `VLC rejected the credentials (HTTP 401): wrong HTTP password. ` +
                `Set it in VLC under Preferences -> Interface -> Main interfaces -> Lua ` +
                `(or start VLC with --http-password) and copy it here.`
            )
        }
        if (!res.ok) {
            throw new Error(`VLC returned HTTP ${res.status} for "${query || '(status)'}": ${res.statusText || 'request failed'}.`)
        }
        try {
            return await res.json()
        } catch {
            throw new Error(`VLC at ${connection.baseUrl} returned an unexpected response (not JSON). Is the web interface enabled?`)
        }
    }

    private async executeCommand(params: any, _context: any, command: string, action: string): Promise<any> {
        const connection = this.resolveConnection(params)
        this.context.log('info', `VLC: sending command "${command}"`, { host: connection.host, port: connection.port })
        try {
            const status = await this.vlcRequest(connection, `?command=${command}`)
            const parsed = parseVlcStatus(status)
            this.context.log('info', `VLC: command "${command}" done (state=${parsed.state})`, { host: connection.host, port: connection.port })
            return { action, command, ...parsed, host: connection.host, port: connection.port }
        } catch (error) {
            // Never include the password in logs: only host/port travel in meta.
            this.context.log('error', `VLC: command "${command}" failed: ${error}`, { host: connection.host, port: connection.port })
            throw error
        }
    }

    private async executeVolume(params: any, _context: any): Promise<any> {
        const level = normalizeVlcVolume(params?.level)
        const connection = this.resolveConnection(params)
        this.context.log('info', `VLC: setting volume to "${level}"`, { host: connection.host, port: connection.port })
        try {
            const status = await this.vlcRequest(connection, `?command=volume&val=${encodeURIComponent(level)}`)
            const parsed = parseVlcStatus(status)
            return { action: 'volume', level, ...parsed, host: connection.host, port: connection.port }
        } catch (error) {
            this.context.log('error', `VLC: could not set volume: ${error}`, { host: connection.host, port: connection.port })
            throw error
        }
    }

    private defaultSnapshotDir(): string | null {
        try {
            const home = process.env.HOME ?? process.env.USERPROFILE ?? null
            if (!home) return null
            const { join } = require('node:path') as typeof import('node:path')
            return join(home, 'Pictures')
        } catch {
            return null
        }
    }

    private async executeSnapshot(params: any, _context: any): Promise<any> {
        const connection = this.resolveConnection(params)
        this.context.log('info', 'VLC: taking snapshot', { host: connection.host, port: connection.port })
        const before = Date.now()
        let status: any
        try {
            status = await this.vlcRequest(connection, '?command=snapshot')
        } catch (error) {
            this.context.log('error', `VLC: snapshot failed: ${error}`, { host: connection.host, port: connection.port })
            throw error
        }
        const parsed = parseVlcStatus(status)
        // The HTTP API stores the file in the VLC snapshot folder on the
        // machine running VLC. When that machine is this one, copy the
        // newest snapshot into data/assets so the deck can show it.
        const snapshotDir = typeof params?.snapshotDir === 'string' && params.snapshotDir.trim()
            ? params.snapshotDir.trim()
            : this.defaultSnapshotDir()
        const copied = snapshotDir ? await this.copyNewestSnapshot(snapshotDir, before) : null
        if (copied) {
            this.context.log('info', `VLC: snapshot saved to ${copied.asset}`, { host: connection.host, port: connection.port })
            return { action: 'snapshot', sent: true, ...parsed, asset: copied.asset, file: copied.file, host: connection.host, port: connection.port }
        }
        return {
            action: 'snapshot',
            sent: true,
            ...parsed,
            host: connection.host,
            port: connection.port,
            note: 'Snapshot stored in the VLC snapshot folder on the machine running VLC (Preferences -> Video -> Snapshot directory). Set "snapshotDir" to copy it into BunDeck assets when VLC runs on this machine.',
        }
    }

    /** Copy the newest vlcsnap-* file created after `sinceMs` into data/assets. */
    private async copyNewestSnapshot(snapshotDir: string, sinceMs: number): Promise<{ asset: string; file: string } | null> {
        try {
            const { readdir, stat, copyFile, mkdir } = await import('node:fs/promises')
            const { join, extname } = await import('node:path')
            const entries = await readdir(snapshotDir)
            const graceMs = 4000
            let newest: { path: string; mtimeMs: number } | null = null
            for (const entry of entries) {
                if (!/^vlcsnap-.+\.(png|jpe?g)$/i.test(entry)) continue
                const full = join(snapshotDir, entry)
                let mtimeMs = 0
                try {
                    mtimeMs = (await stat(full)).mtimeMs
                } catch {
                    continue
                }
                if (mtimeMs + graceMs < sinceMs) continue
                if (!newest || mtimeMs > newest.mtimeMs) newest = { path: full, mtimeMs }
            }
            if (!newest) return null
            const assetsDir = getAssetsDir()
            await mkdir(assetsDir, { recursive: true })
            const stamp = new Date().toISOString().replace(/[:.]/g, '-')
            const fileName = `vlc-${stamp}${extname(newest.path).toLowerCase() || '.png'}`
            const dest = join(assetsDir, fileName)
            await copyFile(newest.path, dest)
            return { asset: `/assets/${fileName}`, file: dest }
        } catch {
            return null
        }
    }

    public dispose(): void {
        // No persistent state: every action opens and closes its own request.
    }
}
