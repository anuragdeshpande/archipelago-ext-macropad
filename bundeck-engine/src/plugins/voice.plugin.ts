/**
 * Native Voice Plugin — texto a voz (TTS) + dictado local (Whisper STT).
 *
 * - TTS: Windows (System.Speech), macOS (`say`), Linux (`espeak-ng` →
 *   `espeak` → `spd-say`). Sin dependencias extra.
 * - `speak-clipboard`: lee en voz alta el portapapeles actual (misma
 *   lectura que clipboard.save-slot sin texto: PowerShell/pbpaste/xclip).
 * - `transcribe`: STT local con binario Whisper si está instalado
 *   (`whisper-cli` → `whisper` → `faster-whisper`); si no, error amable
 *   con instrucciones de instalación. Nunca sube audio a la nube.
 *
 * Reutiliza la infra de notify (mensajes del SO) y soundboard (audio
 * local): el TTS sale por la salida predeterminada y `notify` documenta
 * el aviso opcional al terminar.
 */

import { runCommand, isCommandNotFound, missingToolError } from './sysrun'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

const MAX_TEXT = 2000
const MAX_VOICE = 128
const TTS_HINT_LINUX = 'Instala espeak-ng (ej. "sudo apt install espeak-ng") o speech-dispatcher (spd-say).'
const WHISPER_HINT = 'Instala whisper.cpp (binario "whisper-cli") o faster-whisper (binario "faster-whisper") y reintenta. El audio nunca sale de tu equipo.'
const WHISPER_BINARIES = ['whisper-cli', 'whisper', 'faster-whisper']

export class VoicePlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Plataforma efectiva (punto de inyección para tests). */
    protected platform(): NodeJS.Platform {
        return process.platform as NodeJS.Platform
    }

    /** Ejecutor de comandos (punto de inyección para tests). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, opts)
    }

    /** Lectura del portapapeles (punto de inyección para tests). */
    protected async readClipboard(): Promise<string> {
        const platform = this.platform()
        if (platform === 'win32') {
            const r = await this.run(['powershell.exe', '-NoProfile', '-Command', 'Get-Clipboard -Raw'])
            if (r.exitCode !== 0) throw new Error(`No se pudo leer el portapapeles.${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            return r.stdout
        }
        if (platform === 'darwin') {
            const r = await this.run(['pbpaste'])
            if (r.exitCode !== 0) throw new Error('No se pudo leer el portapapeles con pbpaste.')
            return r.stdout
        }
        const tools: Array<[string, string[]]> = [['xclip', ['xclip', '-selection', 'clipboard', '-o']], ['xsel', ['xsel', '--clipboard', '--output']], ['wl-paste', ['wl-paste', '--no-newline']]]
        for (const [name, cmd] of tools) {
            void name
            try {
                const r = await this.run(cmd)
                if (r.exitCode === 0) return r.stdout
            } catch (error) {
                if (!isCommandNotFound(error) && (error as any)?.code !== 'COMMAND_NOT_FOUND') throw error
            }
        }
        throw new Error('No hay herramienta de portapapeles en Linux: instala xclip, xsel o wl-clipboard.')
    }

    public getManifest() {
        return {
            id: 'voice',
            name: 'Voz',
            version: '1.0.0',
            description: 'Lee texto en voz alta y transcribe audio en local (Whisper)',
            i18n: {
                es: {
                    name: 'Voz',
                    description: 'Lee texto en voz alta y transcribe audio en local (Whisper)',
                    instructions: '· "speak": lee un texto con la voz del sistema ({{variables}} admitidas).\n· "speak-clipboard": lee el portapapeles actual.\n· "transcribe": transcribe un audio con Whisper local (nunca sube a la nube).\nEn Linux el TTS necesita espeak-ng o spd-say; el STT necesita whisper-cli o faster-whisper.',
                },
                en: {
                    name: 'Voice',
                    description: 'Read text aloud and transcribe audio locally (Whisper)',
                    instructions: '· "speak": speak text with the system voice (supports {{variables}}).\n· "speak-clipboard": speak the current clipboard.\n· "transcribe": transcribe audio with local Whisper (never uploads to the cloud).\nOn Linux TTS needs espeak-ng or spd-say; STT needs whisper-cli or faster-whisper.',
                },
            },
            author: 'BunDeck',
            permissions: ['system', 'filesystem'],
            instructions:
                '· "speak": lee un texto con la voz del sistema.\n' +
                '· "speak-clipboard": lee el portapapeles actual.\n' +
                '· "transcribe": transcribe un audio con Whisper local (nunca sube a la nube).\n' +
                'En Linux el TTS necesita espeak-ng o spd-say; el STT necesita whisper-cli o faster-whisper.',
            actions: [
                {
                    id: 'speak',
                    name: 'Leer en voz alta',
                    description: 'Lee un texto con la voz del sistema',
                    i18n: { es: { name: 'Leer en voz alta', description: 'Lee un texto con la voz del sistema' }, en: { name: 'Speak text', description: 'Speak text with the system voice' } },
                    icon: 'Volume2',
                    schema: {
                        type: 'object',
                        required: ['text'],
                        properties: {
                            text: {
                                type: 'string',
                                title: 'Texto',
                                description: 'Texto a leer (admite {{variables}}, máx. 2000)',
                                ui: { component: 'textarea', placeholder: 'Hola mundo' },
                                i18n: {
                                    es: { title: 'Texto', description: 'Texto a leer (admite {{variables}}, máx. 2000)', placeholder: 'Hola mundo' },
                                    en: { title: 'Text', description: 'Text to speak (supports {{variables}}, max 2000)', placeholder: 'Hello world' },
                                },
                            },
                            voice: {
                                type: 'string',
                                title: 'Voz',
                                description: 'Nombre de voz del sistema (opcional; macOS/Linux)',
                                ui: { component: 'input', type: 'text', placeholder: '(predeterminada)' },
                                i18n: {
                                    es: { title: 'Voz', description: 'Nombre de voz del sistema (opcional; macOS/Linux)', placeholder: '(predeterminada)' },
                                    en: { title: 'Voice', description: 'System voice name (optional; macOS/Linux)', placeholder: '(default)' },
                                },
                            },
                            rate: {
                                type: 'number',
                                title: 'Velocidad',
                                description: 'Palabras por minuto aprox. (solo macOS/Linux; vacío = defecto)',
                                minimum: 50,
                                maximum: 600,
                                ui: { component: 'input', type: 'number', min: 50, max: 600, placeholder: '(defecto)' },
                                i18n: {
                                    es: { title: 'Velocidad', description: 'Palabras por minuto aprox. (solo macOS/Linux; vacío = defecto)', placeholder: '(defecto)' },
                                    en: { title: 'Rate', description: 'Approx. words per minute (macOS/Linux only; empty = default)', placeholder: '(default)' },
                                },
                            },
                        },
                    },
                },
                {
                    id: 'speak-clipboard',
                    name: 'Leer portapapeles',
                    description: 'Lee en voz alta el contenido actual del portapapeles',
                    i18n: { es: { name: 'Leer portapapeles', description: 'Lee en voz alta el contenido actual del portapapeles' }, en: { name: 'Speak clipboard', description: 'Speak the current clipboard out loud' } },
                    icon: 'ClipboardCopy',
                    surface: 'control',
                    component: 'workflow-control',
                    schema: {
                        type: 'object',
                        properties: {
                            voice: {
                                type: 'string',
                                title: 'Voz',
                                description: 'Nombre de voz del sistema (opcional; macOS/Linux)',
                                ui: { component: 'input', type: 'text', placeholder: '(predeterminada)' },
                                i18n: {
                                    es: { title: 'Voz', description: 'Nombre de voz del sistema (opcional; macOS/Linux)', placeholder: '(predeterminada)' },
                                    en: { title: 'Voice', description: 'System voice name (optional; macOS/Linux)', placeholder: '(default)' },
                                },
                            },
                            rate: {
                                type: 'number',
                                title: 'Velocidad',
                                description: 'Palabras por minuto aprox. (solo macOS/Linux; vacío = defecto)',
                                minimum: 50,
                                maximum: 600,
                                ui: { component: 'input', type: 'number', min: 50, max: 600, placeholder: '(defecto)' },
                                i18n: {
                                    es: { title: 'Velocidad', description: 'Palabras por minuto aprox. (solo macOS/Linux; vacío = defecto)', placeholder: '(defecto)' },
                                    en: { title: 'Rate', description: 'Approx. words per minute (macOS/Linux only; empty = default)', placeholder: '(default)' },
                                },
                            },
                            maxChars: {
                                type: 'number',
                                title: 'Máximo',
                                description: 'Recorta el portapapeles a N caracteres (por defecto 2000)',
                                default: MAX_TEXT,
                                minimum: 1,
                                maximum: MAX_TEXT,
                                ui: { component: 'input', type: 'number', min: 1, max: 2000, placeholder: '2000' },
                                i18n: {
                                    es: { title: 'Máximo', description: 'Recorta el portapapeles a N caracteres (por defecto 2000)', placeholder: '2000' },
                                    en: { title: 'Maximum', description: 'Trim the clipboard to N characters (default 2000)', placeholder: '2000' },
                                },
                            },
                            carouselMs: {
                                type: 'number', title: 'Rotación (ms)',
                                description: 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)',
                                minimum: 0, default: 4000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' },
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'Carousel rotation period in ms on small keys (0 = disabled; empty = 4000)', 'placeholder': '4000' } },
                            },
                        },
                    },
                },
                {
                    id: 'transcribe',
                    name: 'Transcribir audio',
                    description: 'Transcribe un audio con Whisper local (sin nube)',
                    i18n: { es: { name: 'Transcribir audio', description: 'Transcribe un audio con Whisper local (sin nube)' }, en: { name: 'Transcribe audio', description: 'Transcribe audio with local Whisper (no cloud)' } },
                    icon: 'Mic',
                    schema: {
                        type: 'object',
                        required: ['file'],
                        properties: {
                            file: {
                                type: 'string',
                                title: 'Archivo',
                                description: 'Ruta del audio (wav/mp3/ogg/m4a)',
                                ui: { component: 'input', type: 'text', placeholder: '/ruta/nota.wav' },
                                i18n: {
                                    es: { title: 'Archivo', description: 'Ruta del audio (wav/mp3/ogg/m4a)', placeholder: '/ruta/nota.wav' },
                                    en: { title: 'File', description: 'Audio path (wav/mp3/ogg/m4a)', placeholder: '/path/note.wav' },
                                },
                            },
                            language: {
                                type: 'string',
                                title: 'Idioma',
                                description: 'Código ISO (es, en…; vacío = autodetectar)',
                                ui: { component: 'input', type: 'text', placeholder: 'es (vacío = auto)' },
                                i18n: {
                                    es: { title: 'Idioma', description: 'Código ISO (es, en…; vacío = autodetectar)', placeholder: 'es (vacío = auto)' },
                                    en: { title: 'Language', description: 'ISO code (es, en…; empty = auto-detect)', placeholder: 'es (empty = auto)' },
                                },
                            },
                            model: {
                                type: 'string',
                                title: 'Modelo',
                                description: 'Modelo Whisper (tiny, base, small…; depende del binario)',
                                ui: { component: 'input', type: 'text', placeholder: 'base (por defecto)' },
                                i18n: {
                                    es: { title: 'Modelo', description: 'Modelo Whisper (tiny, base, small…; depende del binario)', placeholder: 'base (por defecto)' },
                                    en: { title: 'Model', description: 'Whisper model (tiny, base, small…; depends on the binary)', placeholder: 'base (default)' },
                                },
                            },
                        },
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('speak', this.executeSpeak.bind(this))
        handlers.set('speak-clipboard', this.executeSpeakClipboard.bind(this))
        handlers.set('transcribe', this.executeTranscribe.bind(this))
        return handlers
    }

    private cleanText(text: unknown, max = MAX_TEXT): string {
        const t = typeof text === 'string' ? text.trim() : ''
        if (!t) throw new Error('Indica el "text" a leer (texto no vacío).')
        if (t.length > max) throw new Error(`Texto demasiado largo (${t.length} caracteres, máx. ${max}).`)
        return t
    }

    private cleanVoice(voice: unknown): string | null {
        if (voice === undefined || voice === null || String(voice).trim().length === 0) return null
        const v = String(voice).trim().slice(0, MAX_VOICE)
        if (!/^[\p{L}\p{N} _.-]+$/u.test(v)) throw new Error('La "voice" solo admite letras, números, espacios, guiones y puntos.')
        return v
    }

    private cleanRate(rate: unknown): number | null {
        if (rate === undefined || rate === null || rate === '') return null
        const n = Number(rate)
        if (!Number.isFinite(n) || n < 50 || n > 600) throw new Error('El "rate" debe estar entre 50 y 600.')
        return Math.round(n)
    }

    private async executeSpeak(params: any, _context: any): Promise<any> {
        const text = this.cleanText(params?.text)
        const voice = this.cleanVoice(params?.voice)
        const rate = this.cleanRate(params?.rate)
        await this.speak(text, voice, rate)
        this.context.log('info', `Voz: leído (${text.length} caracteres)`)
        return { spoken: true, length: text.length, preview: text.slice(0, 120) }
    }

    private async executeSpeakClipboard(params: any, _context: any): Promise<any> {
        const max = typeof params?.maxChars === 'number' && Number.isFinite(params.maxChars)
            ? Math.max(1, Math.min(MAX_TEXT, Math.floor(params.maxChars)))
            : MAX_TEXT
        const raw = await this.readClipboard()
        const flat = raw.replace(/\s+/g, ' ').trim()
        if (!flat) throw new Error('Nada que leer: el portapapeles está vacío.')
        const text = flat.slice(0, max)
        const voice = this.cleanVoice(params?.voice)
        const rate = this.cleanRate(params?.rate)
        await this.speak(text, voice, rate)
        this.context.log('info', `Voz: portapapeles leído (${text.length} caracteres)`)
        return { spoken: true, from: 'clipboard', length: text.length, preview: text.slice(0, 120) }
    }

    private async speak(text: string, voice: string | null, rate: number | null): Promise<void> {
        const platform = this.platform()
        if (platform === 'win32') return this.speakWindows(text)
        if (platform === 'darwin') return this.speakMacos(text, voice, rate)
        if (platform === 'linux') return this.speakLinux(text, voice, rate)
        throw new Error(`Texto a voz no soportado en "${platform}".`)
    }

    protected async speakWindows(text: string): Promise<void> {
        const b64 = Buffer.from(text, 'utf8').toString('base64')
        const script = [
            "$ErrorActionPreference='Stop'",
            'Add-Type -AssemblyName System.Speech',
            `$t=[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`,
            '$s=New-Object System.Speech.Synthesis.SpeechSynthesizer',
            '$s.Speak($t)',
        ].join('; ')
        const encoded = Buffer.from(script, 'utf16le').toString('base64')
        try {
            const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { timeoutMs: 60000 })
            if (r.exitCode !== 0) throw new Error(r.stderr.trim().slice(0, 200) || `exit ${r.exitCode}`)
        } catch (error) {
            if (isCommandNotFound(error)) throw error
            throw new Error(`No se pudo leer el texto en Windows.${error instanceof Error && error.message ? ` Detalle: ${error.message}` : ''}`)
        }
    }

    protected async speakMacos(text: string, voice: string | null, rate: number | null): Promise<void> {
        const args = ['say']
        if (voice) args.push('-v', voice)
        if (rate) args.push('-r', String(rate))
        args.push(text)
        try {
            const r = await this.run(args, { timeoutMs: 60000 })
            if (r.exitCode !== 0) throw new Error(`say exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`)
        } catch (error) {
            if (isCommandNotFound(error)) throw error
            throw new Error(`No se pudo leer el texto en macOS.${error instanceof Error && error.message ? ` Detalle: ${error.message}` : ''}`)
        }
    }

    protected async speakLinux(text: string, voice: string | null, rate: number | null): Promise<void> {
        const attempts: Array<{ name: string; cmd: string[] }> = []
        // espeak-ng / espeak: -v voz -s velocidad
        for (const bin of ['espeak-ng', 'espeak']) {
            const cmd = [bin]
            if (voice) cmd.push('-v', voice)
            if (rate) cmd.push('-s', String(rate))
            cmd.push(text)
            attempts.push({ name: bin, cmd })
        }
        // spd-say: -o voz -r offset (-100..100); se mapea rate 50..600 → -100..100.
        if (rate !== null) {
            const off = Math.max(-100, Math.min(100, Math.round(((rate - 175) / 425) * 100)))
            attempts.push({ name: 'spd-say', cmd: voice ? ['spd-say', '-o', voice, '-r', String(off), text] : ['spd-say', '-r', String(off), text] })
        } else {
            attempts.push({ name: 'spd-say', cmd: voice ? ['spd-say', '-o', voice, text] : ['spd-say', text] })
        }
        for (const a of attempts) {
            try {
                const r = await this.run(a.cmd, { timeoutMs: 60000 })
                if (r.exitCode === 0) return
            } catch (error) {
                if (!isCommandNotFound(error) && (error as any)?.code !== 'COMMAND_NOT_FOUND') throw error
            }
        }
        throw missingToolError('espeak-ng/spd-say', TTS_HINT_LINUX)
    }

    private async executeTranscribe(params: any, _context: any): Promise<any> {
        const file = typeof params?.file === 'string' ? params.file.trim() : ''
        if (!file) throw new Error('Indica el "file" del audio a transcribir (ruta local).')
        const language = typeof params?.language === 'string' && params.language.trim() ? params.language.trim().slice(0, 16) : null
        const model = typeof params?.model === 'string' && params.model.trim() ? params.model.trim().slice(0, 64) : null
        for (const bin of WHISPER_BINARIES) {
            let r: { stdout: string; stderr: string; exitCode: number }
            try {
                const args = this.whisperArgs(bin, file, language, model)
                r = await this.run(args, { timeoutMs: 300000 })
            } catch (error) {
                if (!isCommandNotFound(error) && (error as any)?.code !== 'COMMAND_NOT_FOUND') throw error
                continue
            }
            if (r.exitCode !== 0) {
                throw new Error(`Whisper (${bin}) falló (código ${r.exitCode})${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ''}.`)
            }
            const text = r.stdout.trim()
            this.context.log('info', `Voz: audio transcrito (${file}, ${text.length} caracteres)`)
            return { file, engine: bin, language: language ?? 'auto', model: model ?? 'default', text, length: text.length }
        }
        throw missingToolError('whisper-cli', WHISPER_HINT)
    }

    private whisperArgs(bin: string, file: string, language: string | null, model: string | null): string[] {
        if (bin === 'faster-whisper') {
            const args = [bin, file]
            if (language) args.push('--language', language)
            if (model) args.push('--model', model)
            return args
        }
        // whisper-cli / whisper (whisper.cpp): -m modelo -l idioma -f archivo --output-txt a stdout.
        const args = [bin, '-f', file]
        if (model) args.push('-m', model)
        if (language) args.push('-l', language)
        return args
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
