/**
 * Native Type Text Plugin
 * Simulate typing text on the keyboard
 */

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

export class TypeTextPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'type-text',
            name: 'Type Text',
            version: '1.1.0',
            description: 'Simulate typing text on the keyboard',
            i18n: { es: { name: 'Escribir texto', description: 'Simula la escritura de texto en el teclado' }, en: { name: 'Type Text', description: 'Simulate typing text on the keyboard' } },
            author: 'BunDeck',
            permissions: ['keyboard', 'input'],
            actions: [
                {
                    id: 'type',
                    name: 'Type Text',
                    description: 'Simulate typing text character by character',
                    i18n: { es: { name: 'Escribir texto', description: 'Simula la escritura de texto carácter a carácter' }, en: { name: 'Type Text', description: 'Simulate typing text character by character' } },
                    icon: 'Type',
                    schema: {
                        type: 'object',
                        properties: {
                            text: {
                                type: 'string',
                                title: 'Texto a escribir',
                                description: 'Text to type',
                                default: '',
                                ui: {
                                    component: 'textarea',
                                    placeholder: 'Texto a escribir...',
                                    rows: 3
                                }
                            ,
                                i18n: { es: { 'title': 'Texto a escribir', 'description': 'Texto a escribir', 'placeholder': 'Texto a escribir...' }, en: { 'title': 'Text to type', 'description': 'Text to type', 'placeholder': 'Text to type...' } },},
                            delay: {
                                type: 'number',
                                title: 'Delay (ms)',
                                description: 'Delay between keystrokes in milliseconds',
                                default: 0,
                                minimum: 0,
                                maximum: 1000,
                                ui: {
                                    component: 'input',
                                    type: 'number',
                                    min: 0,
                                    max: 1000,
                                    placeholder: '0'
                                }
                            ,
                                i18n: { es: { 'title': 'Retraso (ms)', 'description': 'Retraso entre pulsaciones en milisegundos', 'placeholder': '0' }, en: { 'title': 'Delay (ms)', 'description': 'Delay between keystrokes in milliseconds', 'placeholder': '0' } },},
                            submitEnter: {
                                type: 'boolean',
                                title: 'Pulsar Intro al final',
                                description: 'Press Enter after typing (useful for chats, search boxes and forms)',
                                default: false,
                                ui: {
                                    component: 'switch'
                                }
                            ,
                                i18n: { es: { 'title': 'Pulsar Intro al final', 'description': 'Pulsa Intro después de escribir (útil para chats, buscadores y formularios)' }, en: { 'title': 'Press Enter at the end', 'description': 'Press Enter after typing (useful for chats, search boxes and forms)' } },},
                            pressBehavior: {
                                type: 'string',
                                title: 'Comportamiento de pulsación',
                                description: 'Which physical gesture fires this typing (REQUIREMENTS §14.2: short/long/double-press, press/release). The key engine matches pressType; informational here.',
                                enum: ['any', 'short', 'long', 'double', 'press', 'release'],
                                default: 'any',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'any', label: 'Cualquiera' },
                                        { value: 'short', label: 'Pulsación corta' },
                                        { value: 'long', label: 'Pulsación larga' },
                                        { value: 'double', label: 'Doble pulsación' },
                                        { value: 'press', label: 'Al pulsar (press)' },
                                        { value: 'release', label: 'Al soltar (release)' }
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Comportamiento de pulsación', 'description': 'Qué gesto físico dispara esta escritura (REQUIREMENTS §14.2: corta/larga/doble, pulsar/soltar). El motor de teclas filtra por pressType; aquí es informativo.', 'options': { 'any': 'Cualquiera', 'short': 'Pulsación corta', 'long': 'Pulsación larga', 'double': 'Doble pulsación', 'press': 'Al pulsar (press)', 'release': 'Al soltar (release)' } }, en: { 'title': 'Press behavior', 'description': 'Which physical gesture fires this typing (REQUIREMENTS §14.2: short/long/double-press, press/release). The key engine matches pressType; informational here.', 'options': { 'any': 'Any', 'short': 'Short press', 'long': 'Long press', 'double': 'Double press', 'press': 'On press', 'release': 'On release' } } },}
                        },
                        required: ['text']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('type', this.executeTypeAction.bind(this))
        return handlers
    }

    private async executeTypeAction(params: any, context: any): Promise<any> {
        const { text, delay = 0, submitEnter = false } = params

        if (!text) {
            throw new Error('Text is required for type action')
        }

        this.context.log('info', `Typing text: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"${submitEnter ? ' +Enter' : ''}`)

        const isWindows = process.platform === 'win32'
        const isMac = process.platform === 'darwin'
        const isLinux = process.platform === 'linux'

        // submitEnter: anexa Intro al texto (los backends ya traducen \n a Enter).
        const fullText = submitEnter === true && !text.endsWith('\n') ? `${text}\n` : text

        const tagResult = (r: any) =>
            submitEnter === true && r && typeof r === 'object'
                ? { ...r, text: text.substring(0, 100), textLength: text.length, submitEnter: true }
                : r

        if (isWindows) {
            return tagResult(await this.executeWindowsType(fullText, delay))
        } else if (isMac) {
            return tagResult(await this.executeMacType(fullText, delay))
        } else if (isLinux) {
            return tagResult(await this.executeLinuxType(fullText, delay))
        } else {
            throw new Error(`Text typing not supported on platform: ${process.platform}`)
        }
    }

    private async executeWindowsType(text: string, delay: number): Promise<any> {
        this.context.log('info', 'Executing Windows text typing', { textLength: text.length, delay })

        try {
            // Escapar caracteres especiales para PowerShell
            const escapedText = text
                .replace(/'/g, "''")
                .replace(/\n/g, '{ENTER}')
                .replace(/\t/g, '{TAB}')

            if (delay > 0) {
                // Si hay delay, escribir carácter por carácter
                const chars = text.split('')
                for (const char of chars) {
                    const escapedChar = char
                        .replace(/'/g, "''")
                        .replace(/\n/g, '{ENTER}')
                        .replace(/\t/g, '{TAB}')

                    const psCommand = `(New-Object -ComObject WScript.Shell).SendKeys('${escapedChar}')`

                    const proc = Bun.spawn({ windowsHide: true, 
                        cmd: ['powershell.exe', '-Command', psCommand],
                        stdio: ['ignore', 'pipe', 'pipe']
                    })

                    await proc.exited

                    if (delay > 0) {
                        await new Promise(resolve => setTimeout(resolve, delay))
                    }
                }
            } else {
                // Sin delay, escribir todo de una vez
                const psCommand = `(New-Object -ComObject WScript.Shell).SendKeys('${escapedText}')`

                const proc = Bun.spawn({ windowsHide: true, 
                    cmd: ['powershell.exe', '-Command', psCommand],
                    stdio: ['ignore', 'pipe', 'pipe']
                })

                const stderr = await new Response(proc.stderr).text()
                await proc.exited

                if (proc.exitCode !== 0) {
                    throw new Error(`PowerShell failed: ${stderr}`)
                }
            }

            this.context.log('info', 'Windows text typing executed successfully', {
                textLength: text.length,
                delay
            })

            return {
                text: text.substring(0, 100),
                textLength: text.length,
                delay,
                simulated: true,
                platform: 'windows',
                method: 'powershell-sendkeys'
            }
        } catch (error) {
            this.context.log('error', `Windows text typing failed: ${error}`, { textLength: text.length })
            throw error
        }
    }

    private escapeAppleScriptString(s: string): string {
        // Orden: backslash primero, luego delimitador, luego controles.
        // El orden inverso (" primero) introduce un `\` que el segundo
        // replace vuelve a escapar (doble-escape) y rompe el literal.
        return s
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\r')
    }

    private async executeMacType(text: string, delay: number): Promise<any> {
        this.context.log('info', 'Executing macOS text typing', { textLength: text.length, delay })

        try {
            // Escapar para literal AppleScript entre comillas dobles
            const escapedText = this.escapeAppleScriptString(text)

            if (delay > 0) {
                // Con delay, escribir carácter por carácter
                const chars = Array.from(text)
                for (const char of chars) {
                    const escapedChar = this.escapeAppleScriptString(char)
                    const appleScript = `tell application "System Events" to keystroke "${escapedChar}"`

                    const proc = Bun.spawn({ windowsHide: true, 
                        cmd: ['osascript', '-e', appleScript],
                        stdio: ['ignore', 'pipe', 'pipe']
                    })

                    await proc.exited

                    if (delay > 0) {
                        await new Promise(resolve => setTimeout(resolve, delay))
                    }
                }
            } else {
                // Sin delay, escribir todo de una vez
                const appleScript = `tell application "System Events" to keystroke "${escapedText}"`

                const proc = Bun.spawn({ windowsHide: true, 
                    cmd: ['osascript', '-e', appleScript],
                    stdio: ['ignore', 'pipe', 'pipe']
                })

                const stderr = await new Response(proc.stderr).text()
                await proc.exited

                if (proc.exitCode !== 0) {
                    throw new Error(`osascript failed: ${stderr}`)
                }
            }

            this.context.log('info', 'macOS text typing executed successfully', {
                textLength: text.length,
                delay
            })

            return {
                text: text.substring(0, 100),
                textLength: text.length,
                delay,
                simulated: true,
                platform: 'macos',
                method: 'osascript-keystroke'
            }
        } catch (error) {
            this.context.log('error', `macOS text typing failed: ${error}`, { textLength: text.length })
            throw error
        }
    }

    private async executeLinuxType(text: string, delay: number): Promise<any> {
        this.context.log('info', 'Executing Linux text typing', { textLength: text.length, delay })

        try {
            if (delay > 0) {
                // Con delay, escribir carácter por carácter
                const chars = text.split('')
                for (const char of chars) {
                    const proc = Bun.spawn({ windowsHide: true, 
                        cmd: ['xdotool', 'type', '--', char],
                        stdio: ['ignore', 'pipe', 'pipe']
                    })

                    await proc.exited

                    if (delay > 0) {
                        await new Promise(resolve => setTimeout(resolve, delay))
                    }
                }
            } else {
                // Sin delay, escribir todo de una vez
                const proc = Bun.spawn({ windowsHide: true, 
                    cmd: ['xdotool', 'type', '--', text],
                    stdio: ['ignore', 'pipe', 'pipe']
                })

                const stderr = await new Response(proc.stderr).text()
                await proc.exited

                if (proc.exitCode !== 0) {
                    // Intentar con ydotool como alternativa
                    try {
                        const proc2 = Bun.spawn({ windowsHide: true, 
                            cmd: ['ydotool', 'type', text],
                            stdio: ['ignore', 'pipe', 'pipe']
                        })

                        await proc2.exited

                        if (proc2.exitCode !== 0) {
                            throw new Error('ydotool also failed')
                        }

                        this.context.log('info', 'Linux text typing executed with ydotool', {
                            textLength: text.length,
                            delay
                        })

                        return {
                            text: text.substring(0, 100),
                            textLength: text.length,
                            delay,
                            simulated: true,
                            platform: 'linux',
                            method: 'ydotool'
                        }
                    } catch (ydotoolError) {
                        throw new Error(`Both xdotool and ydotool failed: ${stderr}`)
                    }
                }
            }

            this.context.log('info', 'Linux text typing executed successfully', {
                textLength: text.length,
                delay
            })

            return {
                text: text.substring(0, 100),
                textLength: text.length,
                delay,
                simulated: true,
                platform: 'linux',
                method: 'xdotool'
            }
        } catch (error) {
            this.context.log('error', `Linux text typing failed: ${error}`, { textLength: text.length })
            throw error
        }
    }

    public dispose(): void {
        // Cleanup if needed
    }
}
