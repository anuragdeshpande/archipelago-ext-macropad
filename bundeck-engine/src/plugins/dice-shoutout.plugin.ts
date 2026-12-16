/**
 * Native Dice & Shoutout Plugin
 * Generic tabletop/streaming helpers that need no external service:
 * roll dice, run a countdown and build a shoutout message.
 * Pure local: no Kick/Twitch/Streamlabs calls (see streaming-extra for those).
 */

import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string, value: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

/** Roll `count` dice with `sides` faces (1..sides). Pure (rng injectable). */
export function rollDice(sides: number, count: number, rng: () => number = Math.random): number[] {
    const s = Math.floor(Number(sides))
    const c = Math.floor(Number(count))
    if (!Number.isFinite(s) || s < 2 || s > 100) {
        throw new Error(`Invalid dice ("sides" must be an integer between 2 and 100, got "${sides}").`)
    }
    if (!Number.isFinite(c) || c < 1 || c > 20) {
        throw new Error(`Invalid dice count ("count" must be an integer between 1 and 20, got "${count}").`)
    }
    const rolls: number[] = []
    for (let i = 0; i < c; i++) {
        rolls.push(1 + Math.floor(rng() * s))
    }
    return rolls
}

/** Sum of a roll. Pure. */
export function diceTotal(rolls: number[]): number {
    return rolls.reduce((n, r) => n + r, 0)
}

/** "MM:SS" display for a duration in seconds. Pure. */
export function formatCountdown(durationSec: number): string {
    const total = Math.max(0, Math.floor(Number(durationSec)))
    if (!Number.isFinite(total)) throw new Error(`Invalid duration ("duration" must be seconds, got "${durationSec}").`)
    const m = Math.floor(total / 60)
    const s = total % 60
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** Shoutout line for a channel/user name. Pure (throws on empty name). */
export function buildShoutout(targetName: unknown): string {
    const target = String(targetName ?? '').trim().replace(/^@/, '')
    if (!target) throw new Error('The "shoutout" action needs the "targetName" parameter.')
    return `Shoutout to ${target} — go give them a follow!`
}

export class DiceShoutoutPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    public getManifest() {
        return {
            id: 'dice-shoutout',
            name: 'Dice & Shoutout',
            version: '1.0.0',
            description: 'Roll dice, run a countdown and shout out a channel — all local, no streaming service needed',
            i18n: {
                es: {
                    name: 'Dados y menciones',
                    description: 'Tira dados, inicia una cuenta atrás y menciona un canal — todo en local, sin servicios de streaming',
                    instructions: 'Ayudas genéricas para mesa o directo, sin internet.\n\n1. "Tirar dados" genera una tirada local (elige caras y cantidad).\n2. "Cuenta atrás" calcula el fin y el texto MM:SS para mostrar en la tecla.\n3. "Mención" construye el texto para dar visibilidad a un canal.',
                },
                en: {
                    name: 'Dice & Shoutout',
                    description: 'Roll dice, run a countdown and shout out a channel — all local, no streaming service needed',
                    instructions: 'Generic tabletop/stream helpers, no internet needed.\n\n1. "Roll dice" generates a local roll (pick sides and count).\n2. "Countdown" computes the end time and the MM:SS text to show on the key.\n3. "Shoutout" builds the line to spotlight a channel.',
                },
            },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'media',
            permissions: [],
            instructions: 'Generic tabletop/stream helpers, no internet needed.\n\n1. "Roll dice" generates a local roll (pick sides and count).\n2. "Countdown" computes the end time and the MM:SS text to show on the key.\n3. "Shoutout" builds the line to spotlight a channel.',
            actions: [
                {
                    id: 'roll-dice',
                    name: 'Roll dice',
                    description: 'Roll local dice and show the result on the key',
                    i18n: { es: { name: 'Tirar dados', description: 'Tira dados en local y muestra el resultado en la tecla' }, en: { name: 'Roll dice', description: 'Roll local dice and show the result on the key' } },
                    icon: 'Dices',
                    schema: {
                        type: 'object',
                        properties: {
                            sides: {
                                type: 'number', title: 'Sides', description: 'Faces per die (2-100)', default: 6, minimum: 2, maximum: 100,
                                ui: { component: 'input', type: 'number', placeholder: '6' },
                                i18n: { es: { title: 'Caras', description: 'Caras por dado (2-100)', placeholder: '6' }, en: { title: 'Sides', description: 'Faces per die (2-100)', placeholder: '6' } },
                            },
                            count: {
                                type: 'number', title: 'Count', description: 'How many dice to roll (1-20)', default: 1, minimum: 1, maximum: 20,
                                ui: { component: 'input', type: 'number', placeholder: '1' },
                                i18n: { es: { title: 'Cantidad', description: 'Cuántos dados tirar (1-20)', placeholder: '1' }, en: { title: 'Count', description: 'How many dice to roll (1-20)', placeholder: '1' } },
                            },
                        },
                        required: [],
                    },
                },
                {
                    id: 'countdown',
                    name: 'Countdown',
                    description: 'Start a local countdown and show the MM:SS text on the key',
                    i18n: { es: { name: 'Cuenta atrás', description: 'Inicia una cuenta atrás local y muestra el texto MM:SS en la tecla' }, en: { name: 'Countdown', description: 'Start a local countdown and show the MM:SS text on the key' } },
                    icon: 'Timer',
                    schema: {
                        type: 'object',
                        properties: {
                            duration: {
                                type: 'number', title: 'Duration', description: 'Countdown length in seconds (1-3600)', minimum: 1, maximum: 3600,
                                ui: { component: 'input', type: 'number', placeholder: '60' },
                                i18n: { es: { title: 'Duración', description: 'Duración en segundos (1-3600)', placeholder: '60' }, en: { title: 'Duration', description: 'Countdown length in seconds (1-3600)', placeholder: '60' } },
                            },
                        },
                        required: ['duration'],
                    },
                },
                {
                    id: 'shoutout',
                    name: 'Shoutout',
                    description: 'Build a shoutout line for a channel (local text, no service calls)',
                    i18n: { es: { name: 'Mención', description: 'Crea el texto para mencionar un canal (texto local, sin llamadas)' }, en: { name: 'Shoutout', description: 'Build a shoutout line for a channel (local text, no service calls)' } },
                    icon: 'Megaphone',
                    schema: {
                        type: 'object',
                        properties: {
                            targetName: {
                                type: 'string', title: 'Channel', description: 'Channel or user to spotlight (with or without @)',
                                ui: { component: 'input', type: 'text', placeholder: 'some-channel' },
                                i18n: { es: { title: 'Canal', description: 'Canal o usuario a destacar (con o sin @)', placeholder: 'algun-canal' }, en: { title: 'Channel', description: 'Channel or user to spotlight (with or without @)', placeholder: 'some-channel' } },
                            },
                        },
                        required: ['targetName'],
                    },
                },
            ],
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('roll-dice', this.executeRollDice.bind(this))
        handlers.set('countdown', this.executeCountdown.bind(this))
        handlers.set('shoutout', this.executeShoutout.bind(this))
        return handlers
    }

    private async executeRollDice(params: any, _context: any): Promise<any> {
        const sides = params?.sides ?? 6
        const count = params?.count ?? 1
        const rolls = rollDice(sides, count)
        const total = diceTotal(rolls)
        this.context.log('info', `Dice: d${sides} x${count} → ${total}`)
        return { action: 'roll-dice', sides: Math.floor(Number(sides)), count: Math.floor(Number(count)), rolls, total, label: total > 0 && rolls.length === 1 ? `d${Math.floor(Number(sides))}: ${total}` : `${rolls.join('+')} = ${total}` }
    }

    private async executeCountdown(params: any, _context: any): Promise<any> {
        const duration = Math.floor(Number(params?.duration))
        if (!Number.isFinite(duration) || duration < 1 || duration > 3600) {
            throw new Error(`Invalid duration ("duration" must be seconds between 1 and 3600, got "${params?.duration}").`)
        }
        const display = formatCountdown(duration)
        const endsAt = Date.now() + duration * 1000
        this.context.log('info', `Countdown: ${display}`)
        return { action: 'countdown', durationSec: duration, endsAt, remainingSec: duration, display }
    }

    private async executeShoutout(params: any, _context: any): Promise<any> {
        const message = buildShoutout(params?.targetName)
        const target = String(params?.targetName ?? '').trim().replace(/^@/, '')
        this.context.log('info', `Shoutout: ${target}`)
        return { action: 'shoutout', target, message }
    }

    public dispose(): void {
        // No persistent state.
    }
}
