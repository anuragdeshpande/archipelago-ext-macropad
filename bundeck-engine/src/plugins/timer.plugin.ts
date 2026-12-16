/**
 * Native Timer Plugin (Pomodoro)
 * start/stop/status con estado en memoria + persistencia en ajustes.
 * Emite tick por WS (best-effort) mientras corre y avisa al terminar.
 */

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

type TimerMode = 'work' | 'break' | 'custom'
type TimerStatus = 'idle' | 'running' | 'paused' | 'finished'

export interface TimerState {
    status: TimerStatus
    mode: TimerMode
    label: string
    totalMs: number
    endsAt: number | null
    remainingMs: number
    startedAt: number | null
    finishedAt: number | null
}

const IDLE: TimerState = {
    status: 'idle', mode: 'work', label: '', totalMs: 0,
    endsAt: null, remainingMs: 0, startedAt: null, finishedAt: null,
}

export function remainingOf(state: TimerState, nowMs: number = Date.now()): number {
    if (state.status !== 'running' || !state.endsAt) return Math.max(0, state.remainingMs)
    return Math.max(0, state.endsAt - nowMs)
}

/** "25:00" / "04:07". Función pura (testeable). */
export function formatRemaining(ms: number): string {
    const total = Math.max(0, Math.ceil(ms / 1000))
    const m = Math.floor(total / 60)
    const s = total % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export class TimerPlugin {
    private context: PluginContext
    private state: TimerState = { ...IDLE }
    private ticker: ReturnType<typeof setInterval> | null = null
    private executor: ((action: { type: string; parameters?: Record<string, any> }, context: any) => Promise<any>) | null = null
    /** Acción de finalización (auto page-switch al terminar): se fija en start. */
    private finishGotoPageId: string | null = null
    private finishNotifyFlag = true

    constructor(context: PluginContext) {
        this.context = context
        this.restore()
    }

    public setActionExecutor(executor: (action: { type: string; parameters?: Record<string, any> }, context: any) => Promise<any>): void {
        this.executor = executor
    }

    public getManifest() {
        return {
            id: 'timer',
            name: 'Temporizador',
            version: '1.1.0',
            description: 'Pomodoro: inicia, pausa, reanuda y consulta un temporizador de trabajo/descanso con auto-cambio de página',
            i18n: { es: { name: 'Temporizador', description: 'Pomodoro: inicia, pausa, reanuda y consulta un temporizador de trabajo/descanso con auto-cambio de página', instructions: 'Temporizador tipo Pomodoro.\n\n· "start" con mode work/break (usa los minutos de ajustes) o custom con "minutes". "pause"/"resume" lo pausan y reanudan; "toggle" alterna; "reset" lo deja en reposo.\n· "stop" lo detiene y guarda lo restante; "status" devuelve el tiempo restante y el progreso (0-1).\n· Al terminar emite "timer.finished" (topic "timers") y, si diste "finishPageId", navega a esa página.\n· Mientras corre emite "timer.tick" por WebSocket cada segundo (topic "timers").' }, en: { name: 'Timer', description: 'Pomodoro: start, pause, resume and check a work/break timer with auto page-switch', instructions: 'Pomodoro-style timer.\n\n· "start" with mode work/break (uses the settings minutes) or custom with "minutes". "pause"/"resume" pause and resume it; "toggle" switches; "reset" idles it.\n· "stop" stops it and saves what is left; "status" returns the remaining time and progress (0-1).\n· On finish it emits "timer.finished" ("timers" topic) and, if you passed "finishPageId", navigates to that page.\n· While running it emits "timer.tick" over WebSocket every second ("timers" topic).' } },
            i18n: { es: { name: 'Temporizador', description: 'Pomodoro: inicia, detiene y consulta un temporizador de trabajo/descanso', instructions: 'Temporizador tipo Pomodoro.\n\n· "start" con mode work/break (usa los minutos de ajustes) o custom con "minutes".\n· "stop" lo detiene y guarda lo restante; "status" devuelve el tiempo restante.\n· Mientras corre emite "timer.tick" por WebSocket cada segundo (topic "timers") y "timer.finished" al terminar.' }, en: { name: 'Timer', description: 'Pomodoro: start, stop and check a work/break timer', instructions: 'Pomodoro-style timer.\n\n· "start" with mode work/break (uses the settings minutes) or custom with "minutes".\n· "stop" stops it and saves what is left; "status" returns the remaining time.\n· While running it emits "timer.tick" over WebSocket every second ("timers" topic) and "timer.finished" when done.' } },
            author: 'BunDeck',
            permissions: ['system'],
            widgets: [
                { id: 'pomodoro', kind: 'progress', title: 'Pomodoro', description: 'Progreso y tiempo restante del Pomodoro', sourceAction: 'status', refreshMs: 1000 }
            ],
            settingsSchema: {
                type: 'object',
                properties: {
                    workMinutes: {
                        type: 'number', title: 'Minutos de trabajo', default: 25, minimum: 1, maximum: 480,
                        ui: { component: 'input', type: 'number', min: 1, max: 480, placeholder: '25' }
                    ,
                        i18n: { es: { 'title': 'Minutos de trabajo', 'placeholder': '25' }, en: { 'title': 'Work minutes', 'placeholder': '25' } },},
                    breakMinutes: {
                        type: 'number', title: 'Minutos de descanso', default: 5, minimum: 1, maximum: 180,
                        ui: { component: 'input', type: 'number', min: 1, max: 180, placeholder: '5' }
                    ,
                        i18n: { es: { 'title': 'Minutos de descanso', 'placeholder': '5' }, en: { 'title': 'Break minutes', 'placeholder': '5' } },}
                }
            },
            instructions:
                'Temporizador tipo Pomodoro.\n\n' +
                '· "start" con mode work/break (usa los minutos de ajustes) o custom con "minutes".\n' +
                '· "stop" lo detiene y guarda lo restante; "status" devuelve el tiempo restante.\n' +
                '· Mientras corre emite "timer.tick" por WebSocket cada segundo (topic "timers") y "timer.finished" al terminar.',
            actions: [
                {
                    id: 'start',
                    name: 'Iniciar',
                    description: 'Inicia el temporizador (trabajo, descanso o personalizado)',
                    i18n: { es: { name: 'Iniciar', description: 'Inicia el temporizador (trabajo, descanso o personalizado)' }, en: { name: 'Start', description: 'Start the timer (work, break or custom)' } },
                    icon: 'Play',
                    surface: 'control',
                    component: 'pomodoro',
                    states: [
                        { value: 'running-work', label: 'Trabajando', icon: 'Play', i18n: { es: { label: 'Trabajando' }, en: { label: 'Working' } } },
                        { value: 'running-break', label: 'Descansando', icon: 'Coffee', i18n: { es: { label: 'Descansando' }, en: { label: 'On break' } } },
                        { value: 'paused', label: 'En pausa', icon: 'Pause', i18n: { es: { label: 'En pausa' }, en: { label: 'Paused' } } },
                        { value: 'finished', label: 'Terminado', icon: 'Check', i18n: { es: { label: 'Terminado' }, en: { label: 'Finished' } } },
                        { value: 'idle', label: 'En reposo', icon: 'Hourglass', i18n: { es: { label: 'En reposo' }, en: { label: 'Idle' } } }
                    ],
                    schema: {
                        type: 'object',
                        properties: {
                            mode: {
                                type: 'string', title: 'Modo',
                                enum: ['work', 'break', 'custom'],
                                default: 'work',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'work', label: 'Trabajo' },
                                        { value: 'break', label: 'Descanso' },
                                        { value: 'custom', label: 'Personalizado' },
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Modo', 'options': { 'work': 'Trabajo', 'break': 'Descanso', 'custom': 'Personalizado' } }, en: { 'title': 'Mode', 'options': { 'work': 'Work', 'break': 'Break', 'custom': 'Custom' } } },},
                            workMinutes: {
                                type: 'number', title: 'Minutos de trabajo',
                                description: 'Si se omite se usa el de ajustes',
                                minimum: 1, maximum: 480,
                                ui: { component: 'input', type: 'number', min: 1, max: 480, placeholder: '25' }
                            ,
                                i18n: { es: { 'title': 'Minutos de trabajo', 'description': 'Si se omite se usa el de ajustes', 'placeholder': '25' }, en: { 'title': 'Work minutes', 'description': 'If omitted the settings one is used', 'placeholder': '25' } },},
                            breakMinutes: {
                                type: 'number', title: 'Minutos de descanso',
                                description: 'Si se omite se usa el de ajustes',
                                minimum: 1, maximum: 180,
                                ui: { component: 'input', type: 'number', min: 1, max: 180, placeholder: '5' }
                            ,
                                i18n: { es: { 'title': 'Minutos de descanso', 'description': 'Si se omite se usa el de ajustes', 'placeholder': '5' }, en: { 'title': 'Break minutes', 'description': 'If omitted the settings one is used', 'placeholder': '5' } },},
                            minutes: {
                                type: 'number', title: 'Minutos (custom)',
                                description: 'Duración para mode=custom',
                                minimum: 1, maximum: 480,
                                ui: { component: 'input', type: 'number', min: 1, max: 480, placeholder: '15' }
                            ,
                                i18n: { es: { 'title': 'Minutos (custom)', 'description': 'Duración para mode=custom', 'placeholder': '15' }, en: { 'title': 'Minutes (custom)', 'description': 'Duration for mode=custom', 'placeholder': '15' } },},
                            label: {
                                type: 'string', title: 'Etiqueta',
                                ui: { component: 'input', type: 'text', placeholder: 'Enfoque profundo' }
                            ,
                                i18n: { es: { 'title': 'Etiqueta', 'placeholder': 'Enfoque profundo' }, en: { 'title': 'Label', 'placeholder': 'Deep focus' } },},
                            finishPageId: {
                                type: 'string', title: 'Página al terminar',
                                description: 'Si se indica, al terminar el temporizador navega a esa página (auto-cambio de página)',
                                ui: { component: 'page-select', placeholder: 'Seleccionar página…' }
                            ,
                                i18n: { es: { 'title': 'Página al terminar', 'description': 'Si se indica, al terminar el temporizador navega a esa página (auto-cambio de página)', 'placeholder': 'Seleccionar página…' }, en: { 'title': 'Page on finish', 'description': 'If set, when the timer finishes it navigates to that page (auto page-switch)', 'placeholder': 'Select page…' } },},
                            finishNotify: {
                                type: 'boolean', title: 'Avisar al terminar',
                                description: 'Muestra una notificación del sistema al terminar',
                                default: true,
                                ui: { component: 'switch' }
                            ,
                                i18n: { es: { 'title': 'Avisar al terminar', 'description': 'Muestra una notificación del sistema al terminar' }, en: { 'title': 'Notify on finish', 'description': 'Show a system notification on finish' } },}
                        }
                    }
                },
                {
                    id: 'pause',
                    name: 'Pausar',
                    description: 'Pausa el temporizador (conserva lo restante)',
                    i18n: { es: { name: 'Pausar', description: 'Pausa el temporizador (conserva lo restante)' }, en: { name: 'Pause', description: 'Pause the timer (keeps what is left)' } },
                    icon: 'Pause',
                    dynamic: true,
                    surface: 'control',
                    component: 'pomodoro',
                    states: [
                        { value: 'paused', label: 'En pausa', icon: 'Pause', i18n: { es: { label: 'En pausa' }, en: { label: 'Paused' } } },
                        { value: 'running', label: 'En marcha', icon: 'Play', i18n: { es: { label: 'En marcha' }, en: { label: 'Running' } } }
                    ],
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'resume',
                    name: 'Reanudar',
                    description: 'Reanuda un temporizador pausado',
                    i18n: { es: { name: 'Reanudar', description: 'Reanuda un temporizador pausado' }, en: { name: 'Resume', description: 'Resume a paused timer' } },
                    icon: 'Play',
                    dynamic: true,
                    surface: 'control',
                    component: 'pomodoro',
                    states: [
                        { value: 'running-work', label: 'Trabajando', icon: 'Play', i18n: { es: { label: 'Trabajando' }, en: { label: 'Working' } } },
                        { value: 'running-break', label: 'Descansando', icon: 'Coffee', i18n: { es: { label: 'Descansando' }, en: { label: 'On break' } } }
                    ],
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'toggle',
                    name: 'Alternar pausa',
                    description: 'Alterna entre pausa y marcha (ideal para una sola tecla)',
                    i18n: { es: { name: 'Alternar pausa', description: 'Alterna entre pausa y marcha (ideal para una sola tecla)' }, en: { name: 'Toggle pause', description: 'Toggle between paused and running (ideal for a single key)' } },
                    icon: 'PlayPause',
                    dynamic: true,
                    surface: 'control',
                    component: 'pomodoro',
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'reset',
                    name: 'Reiniciar',
                    description: 'Deja el temporizador en reposo (cancela la cuenta atrás)',
                    i18n: { es: { name: 'Reiniciar', description: 'Deja el temporizador en reposo (cancela la cuenta atrás)' }, en: { name: 'Reset', description: 'Idle the timer (cancel the countdown)' } },
                    icon: 'RotateCcw',
                    surface: 'control',
                    component: 'pomodoro',
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'stop',
                    name: 'Detener',
                    description: 'Detiene el temporizador (guarda lo restante)',
                    i18n: { es: { name: 'Detener', description: 'Detiene el temporizador (guarda lo restante)' }, en: { name: 'Stop', description: 'Stop the timer (saves what is left)' } },
                    icon: 'Square',
                    surface: 'control',
                    component: 'pomodoro',
                    schema: { type: 'object', properties: {} }
                },
                {
                    id: 'status',
                    name: 'Estado',
                    description: 'Devuelve el estado, el tiempo restante y el progreso (0-1)',
                    i18n: { es: { name: 'Estado', description: 'Devuelve el estado, el tiempo restante y el progreso (0-1)' }, en: { name: 'Status', description: 'Return the state, the remaining time and progress (0-1)' } },
                    icon: 'Hourglass',
                    dynamic: true,
                    surface: 'control',
                    component: 'pomodoro',
                    pollMs: 1000,
                    states: [
                        { value: 'running-work', label: 'Trabajando', icon: 'Play', i18n: { es: { label: 'Trabajando' }, en: { label: 'Working' } } },
                        { value: 'running-break', label: 'Descansando', icon: 'Coffee', i18n: { es: { label: 'Descansando' }, en: { label: 'On break' } } },
                        { value: 'paused', label: 'En pausa', icon: 'Pause', i18n: { es: { label: 'En pausa' }, en: { label: 'Paused' } } },
                        { value: 'finished', label: 'Terminado', icon: 'Check', i18n: { es: { label: 'Terminado' }, en: { label: 'Finished' } } },
                        { value: 'idle', label: 'En reposo', icon: 'Hourglass', i18n: { es: { label: 'En reposo' }, en: { label: 'Idle' } } }
                    ],
                    schema: { type: 'object', properties: {} }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('start', this.executeStart.bind(this))
        handlers.set('stop', this.executeStop.bind(this))
        handlers.set('pause', this.executePause.bind(this))
        handlers.set('resume', this.executeResume.bind(this))
        handlers.set('toggle', this.executeToggle.bind(this))
        handlers.set('reset', this.executeReset.bind(this))
        handlers.set('status', this.executeStatus.bind(this))
        return handlers
    }

    private numSetting(key: string, fallback: number): number {
        try {
            const v = Number(this.context.getSetting?.(key))
            if (Number.isFinite(v) && v > 0) return v
        } catch { /* fallback */ }
        return fallback
    }

    private persist(): void {
        try {
            this.context.setSetting?.('state', JSON.stringify(this.state))
        } catch { /* mejor esfuerzo */ }
    }

    private restore(): void {
        try {
            const raw = this.context.getSetting?.('state')
            if (!raw) return
            const s = JSON.parse(raw) as TimerState
            if (!s || typeof s !== 'object') return
            if (s.status === 'running' && s.endsAt) {
                if (Date.now() >= s.endsAt) {
                    this.state = { ...s, status: 'finished', remainingMs: 0, finishedAt: s.endsAt }
                } else {
                    this.state = s
                    this.ensureTicker()
                }
            } else if (s.status === 'paused' || s.status === 'finished') {
                this.state = { ...s, endsAt: null }
            }
            this.persist()
        } catch { /* estado corrupto: se ignora */ }
    }

    /** Estado discreto para iconos dinámicos del botón (Pomodoro real). */
    private discreteState(): string {
        if (this.state.status === 'running') return this.state.mode === 'break' ? 'running-break' : 'running-work'
        if (this.state.status === 'paused') return 'paused'
        if (this.state.status === 'finished') return 'finished'
        return 'idle'
    }

    private snapshot(nowMs: number = Date.now()): any {
        const remaining = remainingOf(this.state, nowMs)
        const total = Math.max(0, this.state.totalMs)
        const elapsed = total > 0 ? Math.min(total, total - remaining) : 0
        const progress = total > 0 ? Math.min(1, Math.max(0, elapsed / total)) : 0
        return {
            status: this.state.status,
            state: this.discreteState(),
            mode: this.state.mode,
            label: this.state.label,
            totalMs: this.state.totalMs,
            remainingMs: remaining,
            remaining: formatRemaining(remaining),
            progress,
            graph: { progress, remainingMs: remaining, totalMs: this.state.totalMs },
            coverArt: null,
            endsAt: this.state.endsAt,
        }
    }

    private async executeStart(params: any, _context: any): Promise<any> {
        const { mode = 'work', workMinutes, breakMinutes, minutes, label, finishPageId, finishNotify = true } = params ?? {}
        if (!['work', 'break', 'custom'].includes(mode)) {
            throw new Error(`Modo no válido: "${mode}". Usa work, break o custom.`)
        }
        let totalMin: number
        if (mode === 'work') totalMin = typeof workMinutes === 'number' ? workMinutes : this.numSetting('workMinutes', 25)
        else if (mode === 'break') totalMin = typeof breakMinutes === 'number' ? breakMinutes : this.numSetting('breakMinutes', 5)
        else {
            if (typeof minutes !== 'number' || !(minutes > 0)) throw new Error('Para mode=custom indica "minutes" (número > 0).')
            totalMin = minutes
        }
        if (!(totalMin >= 1 && totalMin <= 480)) {
            throw new Error('La duración debe estar entre 1 y 480 minutos.')
        }
        if (finishPageId !== undefined && finishPageId !== null && typeof finishPageId !== 'string') {
            throw new Error('El parámetro "finishPageId" debe ser el ID de una página (texto).')
        }
        const now = Date.now()
        const totalMs = Math.round(totalMin * 60_000)
        this.state = {
            status: 'running', mode, label: typeof label === 'string' ? label : '',
            totalMs, endsAt: now + totalMs, remainingMs: totalMs, startedAt: now, finishedAt: null,
        }
        this.finishGotoPageId = typeof finishPageId === 'string' && finishPageId.length > 0 ? finishPageId : null
        this.finishNotifyFlag = finishNotify !== false
        this.persist()
        this.ensureTicker()
        this.context.log('info', `Temporizador iniciado: ${mode} ${totalMin} min`, { label: this.state.label, finishPageId: this.finishGotoPageId })
        this.broadcast('timer.started', this.snapshot(now))
        return { started: true, ...this.snapshot(now) }
    }

    private async executePause(_params: any, _context: any): Promise<any> {
        if (this.state.status !== 'running') {
            return { paused: false, ...this.snapshot(), hint: 'No hay ningún temporizador en marcha que pausar.' }
        }
        const remaining = remainingOf(this.state)
        this.state = { ...this.state, status: 'paused', remainingMs: remaining, endsAt: null }
        this.persist()
        this.stopTicker()
        this.context.log('info', `Temporizador en pausa (${formatRemaining(remaining)} restantes)`)
        const snap = this.snapshot()
        this.broadcast('timer.paused', snap)
        return { paused: true, ...snap }
    }

    private async executeResume(_params: any, _context: any): Promise<any> {
        if (this.state.status !== 'paused') {
            return { resumed: false, ...this.snapshot(), hint: 'No hay ningún temporizador en pausa que reanudar.' }
        }
        const now = Date.now()
        this.state = { ...this.state, status: 'running', endsAt: now + Math.max(0, this.state.remainingMs), startedAt: now }
        this.persist()
        this.ensureTicker()
        this.context.log('info', 'Temporizador reanudado')
        const snap = this.snapshot(now)
        this.broadcast('timer.resumed', snap)
        return { resumed: true, ...snap }
    }

    private async executeToggle(_params: any, context: any): Promise<any> {
        if (this.state.status === 'running') return this.executePause({}, context)
        if (this.state.status === 'paused') return this.executeResume({}, context)
        return { toggled: false, ...this.snapshot(), hint: 'No hay ningún temporizador en marcha ni en pausa.' }
    }

    private async executeReset(_params: any, _context: any): Promise<any> {
        this.state = { ...IDLE }
        this.finishGotoPageId = null
        this.persist()
        this.stopTicker()
        this.context.log('info', 'Temporizador reiniciado')
        const snap = this.snapshot()
        this.broadcast('timer.reset', snap)
        return { reset: true, ...snap }
    }

    private async executeStop(_params: any, _context: any): Promise<any> {
        if (this.state.status !== 'running' && this.state.status !== 'paused') {
            return { stopped: false, ...this.snapshot(), hint: 'No hay ningún temporizador en marcha.' }
        }
        const remaining = remainingOf(this.state)
        this.state = { ...this.state, status: 'paused', remainingMs: remaining, endsAt: null }
        this.persist()
        this.stopTicker()
        this.context.log('info', `Temporizador detenido (${formatRemaining(remaining)} restantes)`)
        const snap = this.snapshot()
        this.broadcast('timer.stopped', snap)
        return { stopped: true, ...snap }
    }

    private async executeStatus(_params: any, _context: any): Promise<any> {
        this.checkExpiry()
        return this.snapshot()
    }

    private ensureTicker(): void {
        if (this.ticker) return
        this.ticker = setInterval(() => this.tick(), 1000)
        if (typeof (this.ticker as any).unref === 'function') (this.ticker as any).unref()
    }

    private stopTicker(): void {
        if (this.ticker) clearInterval(this.ticker)
        this.ticker = null
    }

    /** Avance del reloj: emite tick y detecta el fin. Público para tests. */
    public tick(nowMs: number = Date.now()): void {
        if (this.state.status !== 'running') return
        if (this.state.endsAt && nowMs >= this.state.endsAt) {
            const pageId = this.finishGotoPageId
            this.state = { ...this.state, status: 'finished', remainingMs: 0, finishedAt: nowMs, endsAt: null }
            this.persist()
            this.stopTicker()
            this.context.log('info', `Temporizador terminado: ${this.state.mode}${this.state.label ? ` (${this.state.label})` : ''}`)
            const snap = this.snapshot(nowMs)
            this.broadcast('timer.finished', snap)
            // Auto page-switch + aviso al terminar (best-effort, no rompe el tick).
            if (this.executor) {
                if (pageId) {
                    try {
                        void (this.executor({ type: 'page.page', parameters: { pageId } }, { source: 'timer.finished' }) as Promise<any>)
                            ?.catch?.(() => {})
                    } catch { /* sin executor: solo broadcast */ }
                }
                if (this.finishNotifyFlag) {
                    try {
                        const label = this.state.mode === 'break' ? 'Descanso terminado' : 'Pomodoro terminado'
                        void (this.executor({ type: 'notify.show', parameters: { title: label, message: this.state.label || snap.remaining } }, { source: 'timer.finished' }) as Promise<any>)
                            ?.catch?.(() => {})
                    } catch { /* mejor esfuerzo */ }
                }
            }
            return
        }
        this.broadcast('timer.tick', this.snapshot(nowMs))
    }

    private checkExpiry(): void {
        if (this.state.status === 'running' && this.state.endsAt && Date.now() >= this.state.endsAt) {
            this.tick(Date.now())
        }
    }

    private broadcast(type: string, payload: any): void {
        try {
            ;(globalThis as any).__bundeckWs?.broadcast?.(type, payload, 'timers')
        } catch { /* sin WS: mejor esfuerzo */ }
    }

    public dispose(): void {
        this.stopTicker()
        this.persist()
    }
}
