/**
 * Native Open App Plugin
 * Open applications or files
 */

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

export class OpenAppPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'open-app',
            name: 'Abrir Aplicación',
            version: '1.0.1',
            description: 'Abre aplicaciones o archivos en el sistema',
            i18n: { es: { name: 'Abrir Aplicación', description: 'Abre aplicaciones o archivos en el sistema' }, en: { name: 'Open app', description: 'Open apps or files on the system' } },
            author: 'BunDeck',
            permissions: ['filesystem', 'process'],
            actions: [
                {
                    id: 'open-app',
                    name: 'Abrir Aplicación/Archivo',
                    description: 'Abre una aplicación o archivo seleccionado',
                    i18n: { es: { name: 'Abrir Aplicación/Archivo', description: 'Abre una aplicación o archivo seleccionado' }, en: { name: 'Open app / file', description: 'Open a selected application or file' } },
                    icon: 'AppWindow',
                    optionsFrom: { field: 'path', sourceAction: 'app-list', cacheMs: 60000, forwardParams: ['q'] },
                    schema: {
                        type: 'object',
                        properties: {
                            path: {
                                type: 'string',
                                title: 'Ruta del archivo/aplicación',
                                description: 'Ruta completa al archivo o aplicación a abrir',
                                ui: {
                                    component: 'file',
                                    type: 'text',
                                    placeholder: 'Ruta al archivo/aplicación (ej: C:\\Program Files\\App\\app.exe)'
                                }
                            ,
                                i18n: { es: { 'title': 'Ruta del archivo/aplicación', 'description': 'Ruta completa al archivo o aplicación a abrir', 'placeholder': 'Ruta al archivo/aplicación (ej: C:\\Program Files\\App\\app.exe)' }, en: { 'title': 'File/app path', 'description': 'Full path to the file or application to open', 'placeholder': 'Path to the file/app (e.g. C:\\Program Files\\App\\app.exe)' } },}
                        },
                        required: ['path']
                    }
                },
                {
                    // Fuente de opciones para el campo Ruta (no se muestra: la llama la UI).
                    id: 'app-list',
                    name: 'Listar aplicaciones',
                    description: 'Devuelve las aplicaciones instaladas en el PC anfitrión',
                    i18n: { es: { name: 'Listar aplicaciones', description: 'Devuelve las aplicaciones instaladas en el PC anfitrión' }, en: { name: 'List apps', description: 'Return the apps installed on the host PC' } },
                    icon: 'List',
                    hidden: true,
                    schema: {
                        type: 'object',
                        properties: {
                            q: {
                                type: 'string',
                                title: 'Filtro',
                                description: 'Filtra por nombre o ruta (case-insensitive)',
                                ui: { component: 'input', type: 'text', placeholder: 'notepad' }
                            ,
                                i18n: { es: { 'title': 'Filtro', 'description': 'Filtra por nombre o ruta (case-insensitive)', 'placeholder': 'notepad' }, en: { 'title': 'Filter', 'description': 'Filter by name or path (case-insensitive)', 'placeholder': 'notepad' } },}
                        },
                        required: []
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('open-app', this.executeOpenAppAction.bind(this))
        handlers.set('app-list', this.executeAppListAction.bind(this))
        return handlers
    }

    private async executeOpenAppAction(params: any, context: any): Promise<any> {
        const { path } = params

        if (!path) {
            throw new Error('Path is required for open-app action')
        }

        this.context.log('info', `Opening application/file: ${path}`)

        try {
            // On Windows, use 'start' command to open files/applications
            const proc = Bun.spawn({ windowsHide: true, 
                cmd: ['cmd', '/c', 'start', '""', path],
                stdio: ['ignore', 'pipe', 'pipe']
            })

            const output = await new Response(proc.stdout).text()
            const error = await new Response(proc.stderr).text()

            await proc.exited

            this.context.log('info', `Open app command completed: ${path}`, {
                exitCode: proc.exitCode,
                hasOutput: !!output,
                hasError: !!error
            })

            return {
                stdout: output,
                stderr: error,
                exitCode: proc.exitCode
            }
        } catch (error) {
            this.context.log('error', `Open app failed: ${error}`, { path })
            throw new Error(`Failed to open application: ${error}`)
        }
    }

    private async executeAppListAction(params: any, context: any): Promise<any> {
        const { listInstalledApps } = await import('../system-apps')
        const q = typeof params?.q === 'string' ? params.q : ''
        const res = await listInstalledApps({ q })
        return { success: true, options: res.options, count: res.count, total: res.total, action: 'app-list' }
    }

    public dispose(): void {
        // Cleanup if needed
    }
}