/**
 * Native Git Deck Plugin
 * Guided git flow from the deck: status widget plus commit, push, pull,
 * branch switch and stash actions. This is a curated flow with widgets,
 * not a freeform shell and not a docker-dev container helper.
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

export interface StatusFile {
    path: string
    staged: boolean
    unstaged: boolean
}

export interface ParsedStatus {
    staged: number
    unstaged: number
    untracked: number
    dirty: boolean
    files: StatusFile[]
}

export interface DiffSummary {
    filesChanged: number
    insertions: number
    deletions: number
    summary: string
}

const STATUS_TIMEOUT_MS = 15000
const NETWORK_TIMEOUT_MS = 60000
const MAX_FILES = 20

/** Resolve the repository path from params or plugin settings. Pure. */
export function requireRepoPath(params: any, fallback?: string | null): string {
    const raw = typeof params?.repoPath === 'string' && params.repoPath.trim().length > 0
        ? params.repoPath.trim()
        : (typeof fallback === 'string' && fallback.trim().length > 0 ? fallback.trim() : '')
    if (!raw) {
        throw new Error('The "status" action requires "repoPath" (folder with a git repository).')
    }
    return raw
}

/** Validate a branch name against a safe subset of git check-ref-format. Pure. */
export function validateBranchName(branch: unknown): string {
    const name = typeof branch === 'string' ? branch.trim() : ''
    if (!name) {
        throw new Error('The "switch-branch" action requires "branch" (target branch name).')
    }
    if (name.length > 250) {
        throw new Error(`Invalid branch name: "${name}" (max 250 characters).`)
    }
    if (name.includes('..') || name.includes('~') || name.includes('^') || name.includes(':')
        || name.includes('?') || name.includes('*') || name.includes('[') || name.includes('\\')
        || name.includes('@{') || /\s/.test(name)) {
        throw new Error(`Invalid branch name: "${name}".`)
    }
    if (/^[/.\-]/.test(name) || /\/$/.test(name) || /\.lock$/i.test(name) || name.includes('//')) {
        throw new Error(`Invalid branch name: "${name}".`)
    }
    return name
}

/** Validate a commit message. Pure. */
export function validateCommitMessage(message: unknown): string {
    const text = typeof message === 'string' ? message.trim() : ''
    if (!text) {
        throw new Error('The "commit" action requires "message" (commit message).')
    }
    if (text.length > 2000) {
        throw new Error('Commit message too long (max 2000 characters).')
    }
    return text
}

/** Parse `git status --porcelain=v1` output. Pure. */
export function parseStatusPorcelain(output: string): ParsedStatus {
    const files: StatusFile[] = []
    let staged = 0
    let unstaged = 0
    let untracked = 0
    for (const line of String(output ?? '').split('\n')) {
        if (!line || line.length < 3) continue
        const x = line[0]
        const y = line[1]
        const path = line.slice(3).trim()
        if (!path) continue
        if (x === '?' && y === '?') {
            untracked += 1
            if (files.length < MAX_FILES) files.push({ path, staged: false, unstaged: true })
            continue
        }
        const isStaged = x !== ' ' && x !== '?'
        const isUnstaged = y !== ' ' && y !== '?'
        if (isStaged) staged += 1
        if (isUnstaged) unstaged += 1
        if (files.length < MAX_FILES) files.push({ path, staged: isStaged, unstaged: isUnstaged })
    }
    return { staged, unstaged, untracked, dirty: staged + unstaged + untracked > 0, files }
}

/** Parse `git diff --shortstat` output. Pure. */
export function parseShortstat(output: string): DiffSummary {
    const text = String(output ?? '').trim()
    if (!text) return { filesChanged: 0, insertions: 0, deletions: 0, summary: 'clean' }
    const files = /(\d+)\s+files? changed/.exec(text)
    const ins = /(\d+)\s+insertions?\(\+\)/.exec(text)
    const del = /(\d+)\s+deletions?\(-\)/.exec(text)
    const filesChanged = files ? Number(files[1]) : 0
    const insertions = ins ? Number(ins[1]) : 0
    const deletions = del ? Number(del[1]) : 0
    const parts: string[] = []
    if (filesChanged > 0) parts.push(`${filesChanged} file${filesChanged === 1 ? '' : 's'}`)
    if (insertions > 0) parts.push(`+${insertions}`)
    if (deletions > 0) parts.push(`-${deletions}`)
    return { filesChanged, insertions, deletions, summary: parts.length > 0 ? parts.join(' ') : text.slice(0, 120) }
}

/** Parse ahead/behind from `git rev-list --left-right --count`. Pure. */
export function parseAheadBehind(output: string): { ahead: number; behind: number } {
    const m = String(output ?? '').trim().match(/^(\d+)\s+(\d+)$/)
    if (!m) return { ahead: 0, behind: 0 }
    return { ahead: Number(m[1]), behind: Number(m[2]) }
}

export class GitDeckPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Injection point for tests (real command run). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, opts)
    }

    private setting(key: string): string | null {
        try {
            const v = this.context.getSetting?.(key)
            return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
        } catch {
            return null
        }
    }

    private repoOf(params: any): string {
        return requireRepoPath(params, this.setting('defaultRepoPath'))
    }

    private async git(repo: string, args: string[], timeoutMs: number): Promise<string> {
        let result: { stdout: string; stderr: string; exitCode: number }
        try {
            result = await this.run(['git', '-C', repo, ...args], { timeoutMs })
        } catch (error) {
            throw new Error(`Git is not available on this machine. Install git (git-scm.com) and check the PATH. Detail: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (result.exitCode !== 0) {
            const detail = (result.stderr || result.stdout).trim().slice(0, 300)
            throw new Error(`Git failed (${args.join(' ')}): ${detail || `exit code ${result.exitCode}`}`)
        }
        return result.stdout
    }

    public getManifest() {
        return {
            id: 'git-deck',
            name: 'Git Deck',
            version: '1.0.0',
            description: 'Guided git flow: status, commit, push, pull, branch switch and stash',
            i18n: {
                es: {
                    name: 'Tablero Git',
                    description: 'Flujo git guiado: estado, commit, push, pull, cambio de rama y stash',
                    instructions: 'Tu repo en una tecla.\n\n1. "Estado" muestra rama y cambios (widget). Configura repoPath en cada boton.\n2. "Commit" guarda todo (add -A) con tu mensaje.\n3. "Push"/"Pull" sincronizan con el remoto.\n4. "Cambiar rama" salta a otra rama existente.\n5. "Guardar stash" aparca los cambios con un mensaje opcional.',
                },
                en: {
                    name: 'Git Deck',
                    description: 'Guided git flow: status, commit, push, pull, branch switch and stash',
                    instructions: 'Your repo on one key.\n\n1. "Status" shows branch and changes (widget). Set repoPath on each button.\n2. "Commit" saves everything (add -A) with your message.\n3. "Push"/"Pull" sync with the remote.\n4. "Switch branch" jumps to another existing branch.\n5. "Stash" parks the changes with an optional message.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'utility',
            permissions: ['shell', 'filesystem'],
            widgets: [
                { id: 'branch-status', kind: 'text', title: 'Branch status', description: 'Branch plus dirty state', sourceAction: 'status', refreshMs: 15000 }
            ],
            settingsSchema: {
                type: 'object',
                properties: {
                    defaultRepoPath: {
                        type: 'string', title: 'Default repository',
                        description: 'Used when a button omits repoPath',
                        ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                        i18n: { es: { title: 'Repositorio por defecto', description: 'Se usa cuando un boton omite repoPath', placeholder: 'C:/repos/mi-app' }, en: { title: 'Default repository', description: 'Used when a button omits repoPath', placeholder: 'C:/repos/my-app' } },
                    },
                },
            },
            instructions: 'Your repo on one key.\n\n1. "Status" shows branch and changes (widget). Set repoPath on each button.\n2. "Commit" saves everything (add -A) with your message.\n3. "Push"/"Pull" sync with the remote.\n4. "Switch branch" jumps to another existing branch.\n5. "Stash" parks the changes with an optional message.',
            actions: [
                {
                    id: 'status', name: 'Repository status', icon: 'GitBranch',
                    description: 'Show branch, dirty state and diff summary (widget)',
                    i18n: { es: { name: 'Estado del repo', description: 'Muestra rama, cambios y resumen del diff (widget)' }, en: { name: 'Repository status', description: 'Show branch, dirty state and diff summary (widget)' } },
                    dynamic: true,
                    surface: 'control',
                    component: 'git-deck',
                    pollMs: 15000,
                    timeoutMs: STATUS_TIMEOUT_MS,
                    states: [
                        { value: 'clean', label: 'Clean', i18n: { es: { label: 'Limpio' }, en: { label: 'Clean' } } },
                        { value: 'dirty', label: 'Dirty', i18n: { es: { label: 'Con cambios' }, en: { label: 'Dirty' } } },
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            repoPath: {
                                type: 'string', title: 'Repository', description: 'Folder with the git repository',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                                i18n: { es: { title: 'Repositorio', description: 'Carpeta con el repositorio git', placeholder: 'C:/repos/mi-app' }, en: { title: 'Repository', description: 'Folder with the git repository', placeholder: 'C:/repos/my-app' } },
                            },
                        },
                        required: ['repoPath'],
                    },
                },
                {
                    id: 'commit', name: 'Commit', icon: 'GitCommit',
                    description: 'Stage everything and commit with a message',
                    i18n: { es: { name: 'Hacer commit', description: 'Guarda todo (add -A) con un mensaje' }, en: { name: 'Commit', description: 'Stage everything and commit with a message' } },
                    timeoutMs: STATUS_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            repoPath: {
                                type: 'string', title: 'Repository', description: 'Folder with the git repository',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                                i18n: { es: { title: 'Repositorio', description: 'Carpeta con el repositorio git', placeholder: 'C:/repos/mi-app' }, en: { title: 'Repository', description: 'Folder with the git repository', placeholder: 'C:/repos/my-app' } },
                            },
                            message: {
                                type: 'string', title: 'Message', description: 'Commit message (max 2000 characters)',
                                ui: { component: 'input', type: 'text', placeholder: 'feat: add search' },
                                i18n: { es: { title: 'Mensaje', description: 'Mensaje del commit (max 2000 caracteres)', placeholder: 'feat: anadir busqueda' }, en: { title: 'Message', description: 'Commit message (max 2000 characters)', placeholder: 'feat: add search' } },
                            },
                        },
                        required: ['repoPath', 'message'],
                    },
                },
                {
                    id: 'push', name: 'Push', icon: 'Upload',
                    description: 'Push the current branch to the remote',
                    i18n: { es: { name: 'Subir cambios', description: 'Sube la rama actual al remoto' }, en: { name: 'Push', description: 'Push the current branch to the remote' } },
                    timeoutMs: NETWORK_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            repoPath: {
                                type: 'string', title: 'Repository', description: 'Folder with the git repository',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                                i18n: { es: { title: 'Repositorio', description: 'Carpeta con el repositorio git', placeholder: 'C:/repos/mi-app' }, en: { title: 'Repository', description: 'Folder with the git repository', placeholder: 'C:/repos/my-app' } },
                            },
                        },
                        required: ['repoPath'],
                    },
                },
                {
                    id: 'pull', name: 'Pull', icon: 'Download',
                    description: 'Pull fast-forward changes from the remote',
                    i18n: { es: { name: 'Bajar cambios', description: 'Baja cambios fast-forward del remoto' }, en: { name: 'Pull', description: 'Pull fast-forward changes from the remote' } },
                    timeoutMs: NETWORK_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            repoPath: {
                                type: 'string', title: 'Repository', description: 'Folder with the git repository',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                                i18n: { es: { title: 'Repositorio', description: 'Carpeta con el repositorio git', placeholder: 'C:/repos/mi-app' }, en: { title: 'Repository', description: 'Folder with the git repository', placeholder: 'C:/repos/my-app' } },
                            },
                        },
                        required: ['repoPath'],
                    },
                },
                {
                    id: 'switch-branch', name: 'Switch branch', icon: 'Repeat',
                    description: 'Switch to another existing branch',
                    i18n: { es: { name: 'Cambiar de rama', description: 'Cambia a otra rama existente' }, en: { name: 'Switch branch', description: 'Switch to another existing branch' } },
                    timeoutMs: STATUS_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            repoPath: {
                                type: 'string', title: 'Repository', description: 'Folder with the git repository',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                                i18n: { es: { title: 'Repositorio', description: 'Carpeta con el repositorio git', placeholder: 'C:/repos/mi-app' }, en: { title: 'Repository', description: 'Folder with the git repository', placeholder: 'C:/repos/my-app' } },
                            },
                            branch: {
                                type: 'string', title: 'Branch', description: 'Existing branch to switch to',
                                ui: { component: 'input', type: 'text', placeholder: 'develop' },
                                i18n: { es: { title: 'Rama', description: 'Rama existente a la que cambiar', placeholder: 'develop' }, en: { title: 'Branch', description: 'Existing branch to switch to', placeholder: 'main' } },
                            },
                        },
                        required: ['repoPath', 'branch'],
                    },
                },
                {
                    id: 'stash', name: 'Stash changes', icon: 'Archive',
                    description: 'Park working changes with an optional message',
                    i18n: { es: { name: 'Guardar stash', description: 'Aparca los cambios con un mensaje opcional' }, en: { name: 'Stash changes', description: 'Park working changes with an optional message' } },
                    timeoutMs: STATUS_TIMEOUT_MS,
                    schema: {
                        type: 'object',
                        properties: {
                            repoPath: {
                                type: 'string', title: 'Repository', description: 'Folder with the git repository',
                                ui: { component: 'input', type: 'text', placeholder: 'C:/repos/my-app' },
                                i18n: { es: { title: 'Repositorio', description: 'Carpeta con el repositorio git', placeholder: 'C:/repos/mi-app' }, en: { title: 'Repository', description: 'Folder with the git repository', placeholder: 'C:/repos/my-app' } },
                            },
                            stashMsg: {
                                type: 'string', title: 'Stash message', description: 'Optional label for the stash entry',
                                ui: { component: 'input', type: 'text', placeholder: '(optional)' },
                                i18n: { es: { title: 'Mensaje del stash', description: 'Etiqueta opcional para el stash', placeholder: '(opcional)' }, en: { title: 'Stash message', description: 'Optional label for the stash entry', placeholder: '(optional)' } },
                            },
                        },
                        required: ['repoPath'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('status', this.executeStatus.bind(this))
        handlers.set('commit', this.executeCommit.bind(this))
        handlers.set('push', this.executePush.bind(this))
        handlers.set('pull', this.executePull.bind(this))
        handlers.set('switch-branch', this.executeSwitchBranch.bind(this))
        handlers.set('stash', this.executeStash.bind(this))
        return handlers
    }

    private async readStatus(repo: string): Promise<{ branch: string; shortSha: string; parsed: ParsedStatus; diff: DiffSummary; ahead: number; behind: number }> {
        await this.git(repo, ['rev-parse', '--is-inside-work-tree'], STATUS_TIMEOUT_MS)
        const branchRaw = await this.git(repo, ['branch', '--show-current'], STATUS_TIMEOUT_MS)
        const branch = branchRaw.trim()
        let shortSha = ''
        try {
            shortSha = (await this.git(repo, ['rev-parse', '--short', 'HEAD'], STATUS_TIMEOUT_MS)).trim()
        } catch {
            shortSha = ''
        }
        const porcelain = await this.git(repo, ['status', '--porcelain=v1'], STATUS_TIMEOUT_MS)
        const parsed = parseStatusPorcelain(porcelain)
        let diff: DiffSummary = { filesChanged: 0, insertions: 0, deletions: 0, summary: 'clean' }
        if (parsed.dirty) {
            try {
                const stat = await this.git(repo, ['diff', '--shortstat'], STATUS_TIMEOUT_MS)
                diff = parseShortstat(stat)
                if (diff.summary === 'clean') {
                    diff = { ...diff, summary: `${parsed.staged + parsed.unstaged + parsed.untracked} changed` }
                }
            } catch {
                diff = { filesChanged: 0, insertions: 0, deletions: 0, summary: `${parsed.staged + parsed.unstaged + parsed.untracked} changed` }
            }
        }
        let ahead = 0
        let behind = 0
        try {
            const count = await this.git(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], STATUS_TIMEOUT_MS)
            const ab = parseAheadBehind(count)
            ahead = ab.ahead
            behind = ab.behind
        } catch {
            ahead = 0
            behind = 0
        }
        return { branch, shortSha, parsed, diff, ahead, behind }
    }

    private async executeStatus(params: any, _context: any): Promise<any> {
        const repo = this.repoOf(params)
        this.context.log('info', `Git status: ${repo}`)
        const { branch, shortSha, parsed, diff, ahead, behind } = await this.readStatus(repo)
        const label = branch || shortSha || 'no branch'
        const dirty = parsed.dirty
        return {
            repoPath: repo,
            branch: label,
            detached: !branch,
            clean: !dirty,
            dirty,
            staged: parsed.staged,
            unstaged: parsed.unstaged,
            untracked: parsed.untracked,
            files: parsed.files,
            diffSummary: diff.summary,
            filesChanged: diff.filesChanged,
            insertions: diff.insertions,
            deletions: diff.deletions,
            ahead,
            behind,
            state: dirty ? 'dirty' : 'clean',
            widget: { kind: 'text', value: label, label: dirty ? diff.summary : 'clean' },
        }
    }

    private async executeCommit(params: any, _context: any): Promise<any> {
        const repo = this.repoOf(params)
        const message = validateCommitMessage(params?.message)
        const { parsed, branch } = await this.readStatus(repo)
        if (!parsed.dirty) {
            throw new Error('Nothing to commit: the working tree is clean.')
        }
        this.context.log('info', `Git commit in ${repo}`)
        await this.git(repo, ['add', '-A'], STATUS_TIMEOUT_MS)
        await this.git(repo, ['commit', '-m', message], STATUS_TIMEOUT_MS)
        const after = await this.readStatus(repo)
        return { action: 'commit', repoPath: repo, message, branch: after.branch || branch, committed: true }
    }

    private async executePush(params: any, _context: any): Promise<any> {
        const repo = this.repoOf(params)
        this.context.log('info', `Git push: ${repo}`)
        const output = await this.git(repo, ['push'], NETWORK_TIMEOUT_MS)
        return { action: 'push', repoPath: repo, pushed: true, output: output.trim().slice(0, 2000) }
    }

    private async executePull(params: any, _context: any): Promise<any> {
        const repo = this.repoOf(params)
        this.context.log('info', `Git pull: ${repo}`)
        const output = await this.git(repo, ['pull', '--ff-only'], NETWORK_TIMEOUT_MS)
        return { action: 'pull', repoPath: repo, pulled: true, output: output.trim().slice(0, 2000) }
    }

    private async executeSwitchBranch(params: any, _context: any): Promise<any> {
        const repo = this.repoOf(params)
        const branch = validateBranchName(params?.branch)
        this.context.log('info', `Git switch to ${branch} in ${repo}`)
        await this.git(repo, ['checkout', branch], STATUS_TIMEOUT_MS)
        return { action: 'switch-branch', repoPath: repo, branch, switched: true }
    }

    private async executeStash(params: any, _context: any): Promise<any> {
        const repo = this.repoOf(params)
        const rawMsg = typeof params?.stashMsg === 'string' ? params.stashMsg.trim() : ''
        const message = rawMsg || 'bundeck stash'
        const { parsed } = await this.readStatus(repo)
        if (!parsed.dirty) {
            throw new Error('Nothing to stash: the working tree is clean.')
        }
        this.context.log('info', `Git stash in ${repo}`)
        await this.git(repo, ['stash', 'push', '-m', message], STATUS_TIMEOUT_MS)
        return { action: 'stash', repoPath: repo, message, stashed: true }
    }

    public dispose(): void {
        // No persistent state.
    }
}
