/**
 * Native Shell Plugin
 * Execute shell commands and scripts
 */

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

export class ShellPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'shell',
            name: 'Shell Commands',
            version: '1.0.1',
            description: 'Execute shell commands and scripts',
            i18n: { es: { name: 'Comandos de terminal', description: 'Ejecuta comandos y scripts de terminal' }, en: { name: 'Shell Commands', description: 'Execute shell commands and scripts' } },
            author: 'BunDeck',
            permissions: ['shell', 'filesystem'],
            actions: [
                {
                    id: 'shell',
                    name: 'Shell Command',
                    description: 'Execute a shell command',
                    i18n: { es: { name: 'Comando de terminal', description: 'Ejecuta un comando de terminal' }, en: { name: 'Shell Command', description: 'Execute a shell command' } },
                    icon: 'Terminal',
                    schema: {
                        type: 'object',
                        properties: {
                            command: {
                                type: 'string',
                                title: 'Comando',
                                description: 'The command to execute',
                                ui: {
                                    component: 'input',
                                    type: 'text',
                                    placeholder: 'comando a ejecutar'
                                }
                            ,
                                i18n: { es: { 'title': 'Comando', 'description': 'El comando a ejecutar', 'placeholder': 'comando a ejecutar' }, en: { 'title': 'Command', 'description': 'The command to execute', 'placeholder': 'command to run' } },},
                            args: {
                                type: 'array',
                                title: 'Argumentos',
                                items: { type: 'string' },
                                description: 'Command arguments',
                                default: [],
                                ui: {
                                    component: 'hidden' // Hide for simplicity, can be shown in advanced mode
                                }
                            ,
                                i18n: { es: { 'title': 'Argumentos', 'description': 'Argumentos del comando' }, en: { 'title': 'Arguments', 'description': 'Command arguments' } },},
                            cwd: {
                                type: 'string',
                                title: 'Directorio de trabajo',
                                description: 'Working directory for the command',
                                ui: {
                                    component: 'hidden' // Hide for simplicity
                                }
                            ,
                                i18n: { es: { 'title': 'Directorio de trabajo', 'description': 'Directorio de trabajo del comando' }, en: { 'title': 'Working directory', 'description': 'Working directory for the command' } },}
                        },
                        required: ['command']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('shell', this.executeShellAction.bind(this))
        return handlers
    }

    private async executeShellAction(params: any, context: any): Promise<any> {
        const { command, args = [], cwd } = params

        if (!command) {
            throw new Error('Shell command is required')
        }

        this.context.log('info', `Executing shell command: ${command}`, { args, cwd })

        // Security: Only allow whitelisted commands in production
        // TODO: Implement command whitelist based on permissions

        try {
            const proc = Bun.spawn({ windowsHide: true, 
                cmd: [command, ...args],
                cwd: cwd || process.cwd(),
                stdio: ['ignore', 'pipe', 'pipe']
            })

            const output = await new Response(proc.stdout).text()
            const error = await new Response(proc.stderr).text()

            await proc.exited

            this.context.log('info', `Shell command completed: ${command}`, {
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
            this.context.log('error', `Shell command failed: ${error}`, { command })
            throw new Error(`Shell execution failed: ${error}`)
        }
    }

    public dispose(): void {
        // Cleanup if needed
    }
}
