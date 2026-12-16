/**
 * Native Extra Launchers Plugin
 * Beyond Steam/Minecraft: Epic Games (protocol URI), GOG Galaxy
 * (runGame command) and Xbox (shell:AppsFolder package launch).
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'
import { runCommand, openUrl } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

export type ExtraLauncher = 'epic' | 'gog' | 'xbox'

const LAUNCHERS: ExtraLauncher[] = ['epic', 'gog', 'xbox']

export const GOG_DEFAULT_EXE = 'C:\\Program Files (x86)\\GOG Galaxy\\GalaxyClient.exe'

export function resolveLauncher(value: unknown): ExtraLauncher {
    const l = String(value ?? '').toLowerCase()
    if (!(LAUNCHERS as string[]).includes(l)) {
        throw new Error(`Launcher no válido: "${value}". Usa uno de: ${LAUNCHERS.join(', ')}.`)
    }
    return l as ExtraLauncher
}

function requireGame(game: unknown): string {
    const clean = String(game ?? '').trim()
    if (!clean) throw new Error('Indica el juego ("game"): slug de Epic, gameId de GOG o PackageFamilyName de Xbox.')
    return clean
}

/** Epic launch URI. Pure. */
export function buildEpicUri(game: unknown): string {
    const slug = requireGame(game)
    if (/[\s"'<>]/.test(slug)) throw new Error(`Slug de Epic no válido: "${game}".`)
    return `com.epicgames.launcher://apps/${slug}?action=launch&silent=true`
}

/** GOG Galaxy runGame command. Pure. */
export function buildGogArgs(game: unknown, exePath: string): string[] {
    const id = requireGame(game)
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`gameId de GOG no válido: "${game}" (solo letras, dígitos, _ . -).`)
    const exe = String(exePath ?? '').trim()
    if (!exe) throw new Error('Falta la ruta de GalaxyClient.exe: configúrala en los ajustes del plugin.')
    return [exe, '/command=runGame', `/gameId=${id}`]
}

/** Xbox shell:AppsFolder target (Windows only). Pure. */
export function buildXboxTarget(game: unknown): string {
    const family = requireGame(game)
    if (!/^[A-Za-z0-9.]+_[A-Za-z0-9]+$/.test(family)) {
        throw new Error(`PackageFamilyName de Xbox no válido: "${game}". Cópialo de shell:AppsFolder (ej. Microsoft.XboxApp_8wekyb3d8bbwe). Sin él, usa "Abrir Xbox".`)
    }
    return `shell:AppsFolder\\${family}!App`
}

/** Launcher home targets. Pure. */
export function buildLauncherHome(launcher: ExtraLauncher): string {
    switch (launcher) {
        case 'epic': return 'com.epicgames.launcher://store'
        case 'gog': return 'goggalaxy://openLibrary'
        case 'xbox': return 'xbox:'
    }
}

export class LaunchersExtraPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Injection point for tests (real URI open). */
    protected async open(target: string): Promise<void> {
        return openUrl(target)
    }

    /** Injection point for tests (real process spawn). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, opts)
    }

    public getManifest() {
        const gameProp = {
            type: 'string', title: 'Juego',
            description: 'Epic: slug de catálogo · GOG: gameId · Xbox: PackageFamilyName (ver instrucciones)',
            ui: { component: 'input', type: 'text', placeholder: 'frostpunk-2' },
            i18n: { es: { title: 'Juego', description: 'Epic: slug de catálogo · GOG: gameId · Xbox: PackageFamilyName (ver instrucciones)', placeholder: 'frostpunk-2' }, en: { title: 'Game', description: 'Epic: catalog slug · GOG: gameId · Xbox: PackageFamilyName (see instructions)', placeholder: 'frostpunk-2' } },
        }
        const launcherProp = {
            type: 'string', title: 'Lanzador', enum: ['epic', 'gog', 'xbox'], default: 'epic',
            description: 'Qué launcher abrir',
            ui: {
                component: 'select',
                options: [
                    { value: 'epic', label: 'Epic Games' },
                    { value: 'gog', label: 'GOG Galaxy' },
                    { value: 'xbox', label: 'Xbox' },
                ],
            },
            i18n: {
                es: { title: 'Lanzador', description: 'Qué launcher abrir', options: { epic: 'Epic Games', gog: 'GOG Galaxy', xbox: 'Xbox' } },
                en: { title: 'Launcher', description: 'Which launcher to open', options: { epic: 'Epic Games', gog: 'GOG Galaxy', xbox: 'Xbox' } },
            },
        }
        return {
            id: 'launchers-extra',
            name: 'Extra Launchers',
            version: '1.0.0',
            description: 'Launch Epic, GOG and Xbox games (beyond Steam/Minecraft)',
            i18n: {
                es: {
                    name: 'Launchers extra',
                    description: 'Lanza juegos de Epic, GOG y Xbox (más allá de Steam/Minecraft)',
                    instructions: 'Tus otros launchers en una tecla.\n\n· Epic: el "game" es el slug de catálogo (el final de la URL de la tienda, ej. alan-wake-2).\n· GOG: el "game" es el gameId (cámbialo en Galaxy → juego → Ajustes → gameId, ej. 1895282427).\n· Xbox: el "game" es el PackageFamilyName (abre shell:AppsFolder en Ejecutar, clic derecho en el juego → Crear acceso directo para verlo). "Abrir Xbox" abre la app sin juego.',
                },
                en: {
                    name: 'Extra Launchers',
                    description: 'Launch Epic, GOG and Xbox games (beyond Steam/Minecraft)',
                    instructions: 'Your other launchers on one key.\n\n· Epic: "game" is the catalog slug (the end of the store URL, e.g. alan-wake-2).\n· GOG: "game" is the gameId (Galaxy → game → Settings → gameId, e.g. 1895282427).\n· Xbox: "game" is the PackageFamilyName (open shell:AppsFolder in Run, right-click the game → Create shortcut to see it). "Open Xbox" opens the app with no game.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'utility',
            permissions: ['process', 'system'],
            settingsSchema: {
                type: 'object',
                properties: {
                    gogExe: {
                        type: 'string', title: 'GalaxyClient.exe',
                        description: 'Ruta del ejecutable de GOG Galaxy',
                        default: GOG_DEFAULT_EXE,
                        ui: { component: 'input', type: 'text', placeholder: 'C:/Juegos/GOG/GalaxyClient.exe' },
                        i18n: { es: { title: 'GalaxyClient.exe', description: 'Ruta del ejecutable de GOG Galaxy', placeholder: 'C:/Juegos/GOG/GalaxyClient.exe' }, en: { title: 'GalaxyClient.exe', description: 'GOG Galaxy executable path', placeholder: 'C:/Program Files (x86)/GOG Galaxy/GalaxyClient.exe' } },
                    },
                },
            },
            instructions: 'Your other launchers on one key.\n\n· Epic: "game" is the catalog slug (the end of the store URL, e.g. alan-wake-2).\n· GOG: "game" is the gameId (Galaxy → game → Settings → gameId, e.g. 1895282427).\n· Xbox: "game" is the PackageFamilyName (open shell:AppsFolder in Run, right-click the game → Create shortcut to see it). "Open Xbox" opens the app with no game.',
            actions: [
                {
                    id: 'launch', name: 'Lanzar juego', icon: 'Gamepad2',
                    description: 'Abre un juego en Epic, GOG o Xbox',
                    i18n: { es: { name: 'Lanzar juego', description: 'Abre un juego en Epic, GOG o Xbox' }, en: { name: 'Launch game', description: 'Open a game on Epic, GOG or Xbox' } },
                    schema: {
                        type: 'object',
                        properties: {
                            launcher: launcherProp,
                            game: gameProp,
                        },
                        required: ['launcher', 'game'],
                    },
                },
                {
                    id: 'open-app', name: 'Abrir launcher', icon: 'Library',
                    description: 'Abre la tienda/biblioteca del launcher',
                    i18n: { es: { name: 'Abrir launcher', description: 'Abre la tienda/biblioteca del launcher' }, en: { name: 'Open launcher', description: 'Open the launcher store/library' } },
                    schema: {
                        type: 'object',
                        properties: { launcher: launcherProp },
                        required: ['launcher'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('launch', this.executeLaunch.bind(this))
        handlers.set('open-app', this.executeOpenApp.bind(this))
        return handlers
    }

    private gogExe(): string {
        try {
            const v = this.context.getSetting?.('gogExe')
            if (typeof v === 'string' && v.trim()) return v.trim()
        } catch { /* ruta por defecto */ }
        return GOG_DEFAULT_EXE
    }

    private async spawnDetached(cmd: string[]): Promise<{ launched: boolean; method: string; note?: string }> {
        try {
            const proc = Bun.spawn(cmd as any, { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
            // Desacoplado: no se espera a la salida (el launcher sigue vivo).
            void proc
            return { launched: true, method: cmd[0] }
        } catch (error) {
            return { launched: false, method: cmd[0], note: `No se pudo abrir (¿launcher instalado?): ${error instanceof Error ? error.message : String(error)}` }
        }
    }

    private async executeLaunch(params: any, _context: any): Promise<any> {
        const launcher = resolveLauncher(params?.launcher)
        this.context.log('info', `Launchers Extra: ${launcher} -> ${params?.game}`)
        if (launcher === 'epic') {
            const uri = buildEpicUri(params?.game)
            await this.open(uri)
            return { action: 'launch', launcher, game: params.game, uri, launched: true }
        }
        if (launcher === 'gog') {
            const args = buildGogArgs(params?.game, this.gogExe())
            const res = await this.spawnDetached(args)
            return { action: 'launch', launcher, game: params.game, ...res }
        }
        // xbox
        if (process.platform !== 'win32') {
            throw new Error('El lanzamiento por PackageFamilyName solo funciona en Windows: usa "Abrir Xbox" en otras plataformas.')
        }
        const target = buildXboxTarget(params?.game)
        const res = await this.run(['explorer.exe', target])
        return { action: 'launch', launcher, game: params.game, target, ...res }
    }

    private async executeOpenApp(params: any, _context: any): Promise<any> {
        const launcher = resolveLauncher(params?.launcher)
        this.context.log('info', `Launchers Extra: abrir ${launcher}`)
        if (launcher === 'gog') {
            const res = await this.spawnDetached([this.gogExe()])
            return { action: 'open-app', launcher, ...res }
        }
        if (launcher === 'xbox' && process.platform !== 'win32') {
            await this.open('https://www.xbox.com/play')
            return { action: 'open-app', launcher, uri: 'https://www.xbox.com/play', opened: true }
        }
        const uri = buildLauncherHome(launcher)
        await this.open(uri)
        return { action: 'open-app', launcher, uri, opened: true }
    }

    public dispose(): void {
        // Sin estado persistente.
    }
}
