/**
 * Native Docker & Dev Plugin
 * Container start/stop/restart (docker CLI), compose up/down/ps,
 * GitHub Actions workflow_dispatch triggers and remote SSH commands.
 * Natural fit next to `shell` + `http`: no new dependencies.
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { runCommand } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const REQUEST_TIMEOUT_MS = 15000
const GITHUB_API_BASE = 'https://api.github.com'

export const CONTAINER_ACTIONS = ['start', 'stop', 'restart', 'status'] as const
export const COMPOSE_ACTIONS = ['up', 'down', 'ps', 'pull'] as const

/** docker <action> <name> (status -> inspect). Pure. */
export function buildDockerArgs(action: string, name: string): string[] {
    const clean = String(name ?? '').trim()
    if (!clean) throw new Error('La acción de Docker requiere el parámetro "name" (nombre o ID del contenedor).')
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(clean)) {
        throw new Error(`Nombre de contenedor no válido: "${name}".`)
    }
    const a = String(action ?? '').toLowerCase()
    if (a === 'status') return ['docker', 'inspect', '--format={{.State.Status}}', clean]
    if (a === 'start' || a === 'stop' || a === 'restart') return ['docker', a, clean]
    throw new Error(`Acción no válida: "${action}". Usa una de: ${CONTAINER_ACTIONS.join(', ')}.`)
}

/** docker compose <action> [...]. Pure. */
export function buildComposeArgs(action: string, services?: unknown): string[] {
    const a = String(action ?? '').toLowerCase()
    if (!(COMPOSE_ACTIONS as readonly string[]).includes(a)) {
        throw new Error(`Acción de compose no válida: "${action}". Usa una de: ${COMPOSE_ACTIONS.join(', ')}.`)
    }
    const args = ['docker', 'compose', a]
    if (a === 'up') args.push('-d')
    const list = Array.isArray(services) ? services : (services !== undefined ? [services] : [])
    for (const s of list) {
        const clean = String(s ?? '').trim()
        if (!clean) continue
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(clean)) throw new Error(`Servicio de compose no válido: "${s}".`)
        args.push(clean)
    }
    return args
}

/** GitHub workflow_dispatch request (path + body). Pure. */
export function buildDispatchRequest(params: any, refFallback = 'main'): { path: string; body: Record<string, unknown> } {
    const owner = String(params?.owner ?? '').trim()
    const repo = String(params?.repo ?? '').trim()
    const workflow = String(params?.workflow ?? '').trim()
    if (!owner || !repo || !workflow) {
        throw new Error('El disparo de GitHub Actions requiere "owner", "repo" y "workflow" (nombre de archivo o ID).')
    }
    const ref = String(params?.ref ?? refFallback).trim() || refFallback
    const body: Record<string, unknown> = { ref }
    if (params?.inputs !== undefined) {
        if (typeof params.inputs !== 'object' || params.inputs === null || Array.isArray(params.inputs)) {
            throw new Error('Los "inputs" del workflow deben ser un objeto { nombre: valor }.')
        }
        body.inputs = params.inputs
    }
    return { path: `/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`, body }
}

/** ssh -o BatchMode=yes ... <host> <command>. Pure. */
export function buildSshArgs(params: any): string[] {
    const host = String(params?.host ?? '').trim()
    const command = String(params?.command ?? '').trim()
    if (!host) throw new Error('El comando SSH requiere el parámetro "host".')
    if (!command) throw new Error('El comando SSH requiere el parámetro "command".')
    const args = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']
    const port = params?.port !== undefined ? Number(params.port) : 22
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Puerto SSH no válido: "${params?.port}" (1–65535).`)
    }
    if (port !== 22) args.push('-p', String(port))
    if (typeof params?.keyPath === 'string' && params.keyPath.trim()) args.push('-i', params.keyPath.trim())
    if (params?.strictHostKeyChecking === false) args.push('-o', 'StrictHostKeyChecking=no')
    const user = typeof params?.user === 'string' && params.user.trim() ? `${params.user.trim()}@` : ''
    args.push(`${user}${host}`, command)
    return args
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        return await fetch(url, { ...init, signal: controller.signal })
    } finally {
        clearTimeout(timer)
    }
}

export class DockerDevPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Injection point for tests (real command run). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, opts)
    }

    public getManifest() {
        return {
            id: 'docker-dev',
            name: 'Docker & Dev',
            version: '1.0.0',
            description: 'Containers, compose, GitHub Actions dispatch and remote SSH commands',
            i18n: {
                es: {
                    name: 'Docker y Dev',
                    description: 'Contenedores, compose, disparos de GitHub Actions y SSH remoto',
                    instructions: 'Tu homelab en una tecla.\n\n1. "Contenedor" arranca/para/reinicia un contenedor o lee su estado (necesita el CLI docker en el PATH).\n2. "Compose" hace up/down/ps en una carpeta con docker-compose.yml.\n3. "Disparar workflow" lanza un workflow_dispatch de GitHub (token con permiso actions:write en ajustes).\n4. "SSH" ejecuta un comando remoto sin contraseña interactiva (usa clave con ssh-agent o keyPath).',
                },
                en: {
                    name: 'Docker & Dev',
                    description: 'Containers, compose, GitHub Actions dispatch and remote SSH',
                    instructions: 'Your homelab on one key.\n\n1. "Container" starts/stops/restarts a container or reads its status (needs the docker CLI in PATH).\n2. "Compose" runs up/down/ps in a folder with docker-compose.yml.\n3. "Dispatch workflow" fires a GitHub workflow_dispatch (token with actions:write in settings).\n4. "SSH" runs a remote command with no interactive password (use a key via ssh-agent or keyPath).',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'system',
            permissions: ['shell', 'system', 'http', 'network'],
            settingsSchema: {
                type: 'object',
                properties: {
                    githubToken: {
                        type: 'string', title: 'Token de GitHub',
                        description: 'Classic o fine-grained con permiso Actions:write en el repo',
                        ui: { component: 'input', type: 'password', placeholder: 'ghp_…' },
                        i18n: { es: { title: 'Token de GitHub', description: 'Classic o fine-grained con permiso Actions:write en el repo', placeholder: 'ghp_…' }, en: { title: 'GitHub token', description: 'Classic or fine-grained with Actions:write on the repo', placeholder: 'ghp_…' } },
                    },
                    sshUser: {
                        type: 'string', title: 'Usuario SSH',
                        description: 'Usuario por defecto si el botón no lo indica',
                        ui: { component: 'input', type: 'text', placeholder: 'pi' },
                        i18n: { es: { title: 'Usuario SSH', description: 'Usuario por defecto si el botón no lo indica', placeholder: 'pi' }, en: { title: 'SSH user', description: 'Default user when the button omits it', placeholder: 'ubuntu' } },
                    },
                },
            },
            instructions: 'Your homelab on one key.\n\n1. "Container" starts/stops/restarts a container or reads its status (needs the docker CLI in PATH).\n2. "Compose" runs up/down/ps in a folder with docker-compose.yml.\n3. "Dispatch workflow" fires a GitHub workflow_dispatch (token with actions:write in settings).\n4. "SSH" runs a remote command with no interactive password (use a key via ssh-agent or keyPath).',
            actions: [
                {
                    id: 'container', name: 'Contenedor', icon: 'Container',
                    description: 'Arranca, para, reinicia o consulta un contenedor',
                    i18n: { es: { name: 'Contenedor', description: 'Arranca, para, reinicia o consulta un contenedor' }, en: { name: 'Container', description: 'Start, stop, restart or inspect a container' } },
                    schema: {
                        type: 'object',
                        properties: {
                            action: {
                                type: 'string', title: 'Acción', enum: [...CONTAINER_ACTIONS], default: 'start',
                                description: 'Qué hacer con el contenedor',
                                ui: { component: 'select', options: [{ value: 'start', label: 'Arrancar' }, { value: 'stop', label: 'Parar' }, { value: 'restart', label: 'Reiniciar' }, { value: 'status', label: 'Estado' }] },
                                i18n: { es: { title: 'Acción', description: 'Qué hacer con el contenedor', options: { start: 'Arrancar', stop: 'Parar', restart: 'Reiniciar', status: 'Estado' } }, en: { title: 'Action', description: 'What to do with the container', options: { start: 'Start', stop: 'Stop', restart: 'Restart', status: 'Status' } } },
                            },
                            name: {
                                type: 'string', title: 'Contenedor', description: 'Nombre o ID (ej. pihole)',
                                ui: { component: 'input', type: 'text', placeholder: 'pihole' },
                                i18n: { es: { title: 'Contenedor', description: 'Nombre o ID (ej. pihole)', placeholder: 'pihole' }, en: { title: 'Container', description: 'Name or ID (e.g. pihole)', placeholder: 'pihole' } },
                            },
                        },
                        required: ['action', 'name'],
                    },
                },
                {
                    id: 'compose', name: 'Servicios compose', icon: 'Layers',
                    description: 'up/down/ps/pull en una carpeta con docker-compose.yml',
                    i18n: { es: { name: 'Servicios compose', description: 'up/down/ps/pull en una carpeta con docker-compose.yml' }, en: { name: 'Compose services', description: 'up/down/ps/pull in a folder with docker-compose.yml' } },
                    schema: {
                        type: 'object',
                        properties: {
                            action: {
                                type: 'string', title: 'Acción', enum: [...COMPOSE_ACTIONS], default: 'up',
                                description: 'Comando de compose',
                                ui: { component: 'select', options: [{ value: 'up', label: 'Levantar' }, { value: 'down', label: 'Bajar' }, { value: 'ps', label: 'Listar' }, { value: 'pull', label: 'Actualizar imágenes' }] },
                                i18n: { es: { title: 'Acción', description: 'Comando de compose', options: { up: 'Levantar', down: 'Bajar', ps: 'Listar', pull: 'Actualizar imágenes' } }, en: { title: 'Action', description: 'Compose command', options: { up: 'Up', down: 'Down', ps: 'List', pull: 'Pull images' } } },
                            },
                            dir: {
                                type: 'string', title: 'Carpeta', description: 'Donde está el docker-compose.yml',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/homelab/pihole' },
                                i18n: { es: { title: 'Carpeta', description: 'Donde está el docker-compose.yml', placeholder: 'C:/homelab/pihole' }, en: { title: 'Folder', description: 'Where the docker-compose.yml lives', placeholder: 'C:/homelab/pihole' } },
                            },
                            services: {
                                type: 'string', title: 'Servicios', description: 'Opcional: separados por comas',
                                ui: { component: 'input', type: 'text', placeholder: '(todos)' },
                                i18n: { es: { title: 'Servicios', description: 'Opcional: separados por comas', placeholder: '(todos)' }, en: { title: 'Services', description: 'Optional: comma separated', placeholder: '(all)' } },
                            },
                        },
                        required: ['action', 'dir'],
                    },
                },
                {
                    id: 'github-dispatch', name: 'Disparar workflow', icon: 'Github',
                    description: 'Lanza un workflow_dispatch en GitHub Actions',
                    i18n: { es: { name: 'Disparar workflow', description: 'Lanza un workflow_dispatch en GitHub Actions' }, en: { name: 'Dispatch workflow', description: 'Fire a workflow_dispatch on GitHub Actions' } },
                    schema: {
                        type: 'object',
                        properties: {
                            owner: {
                                type: 'string', title: 'Propietario', description: 'Usuario u organización',
                                ui: { component: 'input', type: 'text', placeholder: 'tu-usuario' },
                                i18n: { es: { title: 'Propietario', description: 'Usuario u organización', placeholder: 'tu-usuario' }, en: { title: 'Owner', description: 'User or organization', placeholder: 'your-username' } },
                            },
                            repo: {
                                type: 'string', title: 'Repositorio', description: 'Nombre del repo',
                                ui: { component: 'input', type: 'text', placeholder: 'BunDeck' },
                                i18n: { es: { title: 'Repositorio', description: 'Nombre del repo', placeholder: 'BunDeck' }, en: { title: 'Repository', description: 'Repo name', placeholder: 'BunDeck' } },
                            },
                            workflow: {
                                type: 'string', title: 'Flujo', description: 'Archivo (deploy.yml) o ID numérico',
                                ui: { component: 'input', type: 'text', placeholder: 'deploy.yml' },
                                i18n: { es: { title: 'Flujo', description: 'Archivo (deploy.yml) o ID numérico', placeholder: 'deploy.yml' }, en: { title: 'Workflow', description: 'File (deploy.yml) or numeric ID', placeholder: 'deploy.yml' } },
                            },
                            ref: {
                                type: 'string', title: 'Rama', description: 'Rama o tag (por defecto main)',
                                default: 'main',
                                ui: { component: 'input', type: 'text', placeholder: 'develop' },
                                i18n: { es: { title: 'Rama', description: 'Rama o tag (por defecto main)', placeholder: 'develop' }, en: { title: 'Branch', description: 'Branch or tag (main by default)', placeholder: 'main' } },
                            },
                        },
                        required: ['owner', 'repo', 'workflow'],
                    },
                },
                {
                    id: 'ssh-run', name: 'Comando SSH', icon: 'TerminalSquare',
                    description: 'Ejecuta un comando en un equipo remoto por SSH',
                    i18n: { es: { name: 'Comando SSH', description: 'Ejecuta un comando en un equipo remoto por SSH' }, en: { name: 'SSH command', description: 'Run a command on a remote machine over SSH' } },
                    schema: {
                        type: 'object',
                        properties: {
                            host: {
                                type: 'string', title: 'Equipo', description: 'IP o nombre (ej. raspberrypi.local)',
                                ui: { component: 'input', type: 'text', placeholder: '192.168.1.20' },
                                i18n: { es: { title: 'Equipo', description: 'IP o nombre (ej. raspberrypi.local)', placeholder: '192.168.1.20' }, en: { title: 'Host', description: 'IP or hostname (e.g. raspberrypi.local)', placeholder: '192.168.1.20' } },
                            },
                            command: {
                                type: 'string', title: 'Comando', description: 'Lo que se ejecuta en remoto',
                                ui: { component: 'input', type: 'text', placeholder: 'sudo systemctl reboot' },
                                i18n: { es: { title: 'Comando', description: 'Lo que se ejecuta en remoto', placeholder: 'sudo systemctl reboot' }, en: { title: 'Command', description: 'What runs remotely', placeholder: 'sudo reboot' } },
                            },
                            user: {
                                type: 'string', title: 'Usuario', description: 'Si se omite usa el de ajustes',
                                ui: { component: 'input', type: 'text', placeholder: 'pi' },
                                i18n: { es: { title: 'Usuario', description: 'Si se omite usa el de ajustes', placeholder: 'pi' }, en: { title: 'User', description: 'When omitted the settings user is used', placeholder: 'ubuntu' } },
                            },
                            keyPath: {
                                type: 'string', title: 'Clave privada', description: 'Ruta a la clave (opcional si usas ssh-agent)',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/claves/servidor.pem' },
                                i18n: { es: { title: 'Clave privada', description: 'Ruta a la clave (opcional si usas ssh-agent)', placeholder: 'C:/claves/servidor.pem' }, en: { title: 'Private key', description: 'Key path (optional when using ssh-agent)', placeholder: 'C:/keys/server.pem' } },
                            },
                        },
                        required: ['host', 'command'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('container', this.executeContainer.bind(this))
        handlers.set('compose', this.executeCompose.bind(this))
        handlers.set('github-dispatch', this.executeGithubDispatch.bind(this))
        handlers.set('ssh-run', this.executeSshRun.bind(this))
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

    private async executeContainer(params: any, _context: any): Promise<any> {
        const args = buildDockerArgs(params?.action, params?.name)
        this.context.log('info', `Docker: ${args.join(' ')}`)
        let result: { stdout: string; stderr: string; exitCode: number }
        try {
            result = await this.run(args, { timeoutMs: 60000 })
        } catch (error) {
            throw new Error(`No se encontró "docker" en este equipo. Instálalo (docs.docker.com) y comprueba el PATH. Detalle: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (result.exitCode !== 0) {
            throw new Error(`Docker falló (código ${result.exitCode}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`)
        }
        const output = result.stdout.trim()
        return { action: 'container', cmd: args.join(' '), output, status: params?.action === 'status' ? output : undefined }
    }

    private async executeCompose(params: any, _context: any): Promise<any> {
        const dir = String(params?.dir ?? '').trim()
        if (!dir) throw new Error('La acción "Compose" requiere el parámetro "dir".')
        const services = typeof params?.services === 'string' && params.services.trim()
            ? params.services.split(',').map((s: string) => s.trim()).filter(Boolean)
            : undefined
        const args = buildComposeArgs(params?.action, services)
        this.context.log('info', `Compose: ${args.join(' ')} (en ${dir})`)
        let result: { stdout: string; stderr: string; exitCode: number }
        try {
            result = await this.run(args, { timeoutMs: 120000, cwd: dir })
        } catch (error) {
            throw new Error(`No se encontró "docker" en este equipo. Instálalo (docs.docker.com) y comprueba el PATH. Detalle: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (result.exitCode !== 0) {
            throw new Error(`Compose falló (código ${result.exitCode}): ${(result.stderr || result.stdout).trim().slice(0, 300)}`)
        }
        return { action: 'compose', cmd: args.join(' '), dir, output: result.stdout.trim().slice(0, 2000) }
    }

    private async executeGithubDispatch(params: any, _context: any): Promise<any> {
        const token = (typeof params?.token === 'string' && params.token.trim()) ? params.token.trim() : this.setting('githubToken')
        if (!token) {
            throw new Error('Falta el token de GitHub: pégalo en los ajustes del plugin (permiso Actions:write).')
        }
        const { path, body } = buildDispatchRequest(params)
        this.context.log('info', `GitHub: dispatch ${path}`)
        let response: Response
        try {
            response = await fetchWithTimeout(`${GITHUB_API_BASE}${path}`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            })
        } catch (error: any) {
            if (error?.name === 'AbortError') throw new Error('GitHub tardó demasiado en responder (timeout de 15s).')
            throw error
        }
        if (response.status === 401 || response.status === 403) {
            throw new Error('GitHub rechazó el token (¿permiso Actions:write y repo correctos?).')
        }
        if (response.status !== 204 && !response.ok) {
            const text = await response.text().catch(() => '')
            throw new Error(`GitHub devolvió el error ${response.status}: ${text.slice(0, 200) || response.statusText}`)
        }
        return { action: 'github-dispatch', path, ref: (body as any).ref, dispatched: true }
    }

    private async executeSshRun(params: any, _context: any): Promise<any> {
        const user = (typeof params?.user === 'string' && params.user.trim()) ? params.user.trim() : (this.setting('sshUser') ?? undefined)
        const args = buildSshArgs({ ...params, user })
        this.context.log('info', `SSH: ${args.slice(0, -1).join(' ')} <comando>`)
        let result: { stdout: string; stderr: string; exitCode: number }
        try {
            result = await this.run(args, { timeoutMs: 60000 })
        } catch (error) {
            throw new Error(`No se encontró "ssh" en este equipo. Detalle: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (result.exitCode !== 0) {
            throw new Error(`SSH falló (código ${result.exitCode}): ${(result.stderr || result.stdout).trim().slice(0, 300)}. Pista: usa login por clave (sin contraseña).`)
        }
        return { action: 'ssh-run', host: params.host, output: result.stdout.trim().slice(0, 2000) }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
