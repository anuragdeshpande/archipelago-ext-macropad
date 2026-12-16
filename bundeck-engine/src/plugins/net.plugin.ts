/**
 * Native Net Plugin
 * WiFi, Bluetooth y VPN de un toque, Wake-on-LAN y ping con estado para la tecla.
 * Windows (netsh/rasdial), Linux (nmcli/rfkill) y macOS (networksetup/scutil/blueutil).
 * Degrada con errores amigables en español si la herramienta no existe.
 */

import { runCommand, isCommandNotFound, missingToolError } from './sysrun'
import { parseNetshInterfaceEnabled } from './net-radio-provider'
import {
    NORDVPN_WINDOWS_EXE_CANDIDATES,
    classifyVpnTarget,
    filterVpnAdapters,
    parseGetVpnConnectionJson,
    parseNetAdapterJson,
    parseNetbirdStatus,
    parseNordvpnStatus,
    parseRasdialList,
    type DiscoveredVpn,
} from './net-vpn'
import { CONTRACT_API_VERSION, CONTRACT_ENGINE } from './contract'

export interface PluginContext {
    log: (level: string, message: string, meta?: any) => void
    getSetting?: (key: string) => string | null
    setSetting?: (key: string, value: string) => void
    deleteSetting?: (key: string) => void
}

export interface ActionHandler {
    (params: any, context: any): Promise<any>
}

type ToggleState = 'on' | 'off' | 'toggle' | 'status'
type VpnState = 'connect' | 'disconnect' | 'toggle' | 'status'

const TOGGLE_STATES: ToggleState[] = ['on', 'off', 'toggle', 'status']
const VPN_STATES: VpnState[] = ['connect', 'disconnect', 'toggle', 'status']

const NMCLI_HINT = 'Instala NetworkManager (ej. "sudo apt install network-manager") y usa conexiones gestionadas por nmcli.'
const RFKILL_HINT = 'Instala rfkill (ej. "sudo apt install rfkill").'
const BLUEUTIL_HINT = 'Instala blueutil con Homebrew ("brew install blueutil") para controlar el Bluetooth por comandos.'

export class NetPlugin {
    private context: PluginContext

    constructor(context: PluginContext) {
        this.context = context
    }

    /** Punto de inyección para tests (por defecto runCommand real). */
    protected async run(cmd: string[], opts?: { timeoutMs?: number }): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        return runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000, ...opts })
    }

    /** Injection point for tests (defaults to the real platform). */
    protected currentPlatform(): NodeJS.Platform {
        return process.platform
    }

    /** Punto de inyección para tests (envío UDP real del magic packet). */
    protected async sendPacket(data: Uint8Array, port: number, host: string): Promise<void> {
        const dgram = await import('node:dgram')
        const socket = dgram.createSocket('udp4')
        try {
            await new Promise<void>((resolve, reject) => {
                socket.send(Buffer.from(data), port, host, (err) => (err ? reject(err) : resolve()))
            })
        } finally {
            try { socket.close() } catch { /* ya cerrado */ }
        }
    }

    public getManifest() {
        const toggleOptions = (labels?: { on?: string; off?: string }) => [
            { value: 'on', label: labels?.on ?? 'Activar', i18n: { es: { label: labels?.on ?? 'Activar' }, en: { label: 'Enable' } } },
            { value: 'off', label: labels?.off ?? 'Desactivar', i18n: { es: { label: labels?.off ?? 'Desactivar' }, en: { label: 'Disable' } } },
            { value: 'toggle', label: 'Alternar', i18n: { es: { label: 'Alternar' }, en: { label: 'Toggle' } } },
            { value: 'status', label: 'Consultar estado', i18n: { es: { label: 'Consultar estado' }, en: { label: 'Check status' } } },
        ]
        return {
            id: 'net',
            name: 'Red y conectividad',
            version: '1.1.0',
            description: 'WiFi, Bluetooth y VPN de un toque, Wake-on-LAN y vigilancia por ping',
            i18n: { es: { name: 'Red y conectividad', description: 'WiFi, Bluetooth y VPN de un toque, Wake-on-LAN y vigilancia por ping', instructions: 'Conectividad del equipo.\n\n· Windows: netsh (WiFi), servicio Bluetooth (bthserv), rasdial + Get-VpnConnection (VPN nativa), NetBird CLI (`netbird up/down/status`) y NordVPN CLI (`nordvpn -c/-d`) o estado NordLynx.\n· Linux: nmcli (WiFi/VPN) y rfkill (Bluetooth), más NetBird (`netbird status`) si está instalado.\n· macOS: networksetup (WiFi), scutil (VPN) y blueutil (Bluetooth, instalar aparte), más NetBird si está instalado.\n"VPN" conecta/desconecta por nombre y refleja NordVPN/NetBird/WireGuard en `netVpnOn` para la apariencia condicional; "VPN list" descubre las VPN configuradas y activas.\n"Despertar (WoL)" envía el magic packet por UDP; "Vigilar (ping)" devuelve si el equipo responde para reflejarlo en la tecla.' }, en: { name: 'Network & connectivity', description: 'One-tap WiFi, Bluetooth and VPN, Wake-on-LAN and ping watch', instructions: 'Computer connectivity.\n\n· Windows: netsh (WiFi), Bluetooth service (bthserv), rasdial + Get-VpnConnection (native VPN), NetBird CLI (`netbird up/down/status`) and NordVPN CLI (`nordvpn -c/-d`) or NordLynx status.\n· Linux: nmcli (WiFi/VPN) and rfkill (Bluetooth), plus NetBird (`netbird status`) when installed.\n· macOS: networksetup (WiFi), scutil (VPN) and blueutil (Bluetooth, install separately), plus NetBird when installed.\n"VPN" connects/disconnects by name and mirrors NordVPN/NetBird/WireGuard into `netVpnOn` for conditional appearance; "VPN list" discovers configured and active VPNs.\n"Wake (WoL)" sends the magic packet over UDP; "Watch (ping)" reports whether the host answers so the key can reflect it.' } },
            author: 'BunDeck',
            apiVersion: CONTRACT_API_VERSION,
            engine: CONTRACT_ENGINE,
            category: 'system',
            permissions: ['system', 'network'],
            instructions:
                'Conectividad del equipo.\n\n' +
                '· Windows: netsh (WiFi), servicio Bluetooth (bthserv), rasdial + Get-VpnConnection (VPN nativa), NetBird CLI (`netbird up/down/status`) y NordVPN CLI (`nordvpn -c/-d`) o estado NordLynx.\n' +
                '· Linux: nmcli (WiFi/VPN) y rfkill (Bluetooth), más NetBird (`netbird status`) si está instalado.\n' +
                '· macOS: networksetup (WiFi), scutil (VPN) y blueutil (Bluetooth, instalar aparte), más NetBird si está instalado.\n' +
                '"VPN" conecta/desconecta por nombre y refleja NordVPN/NetBird/WireGuard en `netVpnOn` para la apariencia condicional; "VPN list" descubre las VPN configuradas y activas.\n' +
                '"Despertar (WoL)" envía el magic packet por UDP; "Vigilar (ping)" devuelve si el equipo responde para reflejarlo en la tecla.',
            actions: [
                {
                    id: 'wifi',
                    name: 'WiFi',
                    description: 'Activa, desactiva o consulta el WiFi',
                    i18n: { es: { name: 'WiFi', description: 'Activa, desactiva o consulta el WiFi' }, en: { name: 'WiFi', description: 'Enable, disable or check WiFi' } },
                    icon: 'Wifi',
                    variables: [{ name: 'netWifiOn', type: 'bool', label: 'WiFi activado', i18n: { es: { label: 'WiFi activado' }, en: { label: 'WiFi enabled' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            state: {
                                type: 'string',
                                title: 'Estado',
                                enum: TOGGLE_STATES,
                                default: 'toggle',
                                ui: { component: 'select', options: toggleOptions() }
                            ,
                                i18n: { es: { 'title': 'Estado', 'options': { 'on': 'Activar', 'off': 'Desactivar', 'toggle': 'Alternar', 'status': 'Consultar estado' } }, en: { 'title': 'State', 'options': { 'on': 'Enable', 'off': 'Disable', 'toggle': 'Toggle', 'status': 'Check status' } } },},
                            interface: {
                                type: 'string',
                                title: 'Interfaz (Windows)',
                                description: 'Nombre de la interfaz en netsh (por defecto "Wi-Fi"). En Linux/macOS se ignora.',
                                ui: { component: 'input', type: 'text', placeholder: 'Wi-Fi' }
                            ,
                                i18n: { es: { 'title': 'Interfaz (Windows)', 'description': 'Nombre de la interfaz en netsh (por defecto "Wi-Fi"). En Linux/macOS se ignora.', 'placeholder': 'Wi-Fi' }, en: { 'title': 'Interface (Windows)', 'description': 'Interface name for netsh ("Wi-Fi" by default). Ignored on Linux/macOS.', 'placeholder': 'Wi-Fi' } },},
                        }
                    }
                },
                {
                    id: 'bluetooth',
                    name: 'Bluetooth',
                    description: 'Activa, desactiva o consulta el Bluetooth',
                    i18n: { es: { name: 'Bluetooth', description: 'Activa, desactiva o consulta el Bluetooth' }, en: { name: 'Bluetooth', description: 'Enable, disable or check Bluetooth' } },
                    icon: 'Bluetooth',
                    variables: [{ name: 'netBluetoothOn', type: 'bool', label: 'Bluetooth activado', i18n: { es: { label: 'Bluetooth activado' }, en: { label: 'Bluetooth enabled' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            state: {
                                type: 'string',
                                title: 'Estado',
                                enum: TOGGLE_STATES,
                                default: 'toggle',
                                ui: { component: 'select', options: toggleOptions() }
                            ,
                                i18n: { es: { 'title': 'Estado', 'options': { 'on': 'Activar', 'off': 'Desactivar', 'toggle': 'Alternar', 'status': 'Consultar estado' } }, en: { 'title': 'State', 'options': { 'on': 'Enable', 'off': 'Disable', 'toggle': 'Toggle', 'status': 'Check status' } } },},
                        }
                    }
                },
                {
                    id: 'vpn',
                    name: 'VPN',
                    description: 'Conecta, desconecta o consulta una VPN por su nombre (nativa, NetBird o NordVPN)',
                    i18n: { es: { name: 'VPN', description: 'Conecta, desconecta o consulta una VPN por su nombre (nativa, NetBird o NordVPN)' }, en: { name: 'VPN', description: 'Connect, disconnect or check a VPN by name (native, NetBird or NordVPN)' } },
                    icon: 'ShieldCheck',
                    variables: [{ name: 'netVpnOn', type: 'bool', label: 'VPN conectada', i18n: { es: { label: 'VPN conectada' }, en: { label: 'VPN connected' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            name: {
                                type: 'string',
                                title: 'Nombre',
                                description: 'Nombre de la conexión: perfil nativo (rasdial, nmcli, scutil), "NetBird"/"wt0" para NetBird, o "NordVPN"/"NordLynx" para NordVPN. Usa "VPN list" para descubrir nombres.',
                                ui: { component: 'input', type: 'text', placeholder: 'Mi VPN' }
                            ,
                                i18n: { es: { 'title': 'Nombre', 'description': 'Nombre de la conexión: perfil nativo (rasdial, nmcli, scutil), "NetBird"/"wt0" para NetBird, o "NordVPN"/"NordLynx" para NordVPN. Usa "VPN list" para descubrir nombres.', 'placeholder': 'Mi VPN' }, en: { 'title': 'Name', 'description': 'Connection name: native profile (rasdial, nmcli, scutil), "NetBird"/"wt0" for NetBird, or "NordVPN"/"NordLynx" for NordVPN. Use "VPN list" to discover names.', 'placeholder': 'My VPN' } },},
                            state: {
                                type: 'string',
                                title: 'Estado',
                                enum: VPN_STATES,
                                default: 'toggle',
                                ui: {
                                    component: 'select',
                                    options: [
                                        { value: 'connect', label: 'Conectar', i18n: { es: { label: 'Conectar' }, en: { label: 'Connect' } } },
                                        { value: 'disconnect', label: 'Desconectar', i18n: { es: { label: 'Desconectar' }, en: { label: 'Disconnect' } } },
                                        { value: 'toggle', label: 'Alternar', i18n: { es: { label: 'Alternar' }, en: { label: 'Toggle' } } },
                                        { value: 'status', label: 'Consultar estado', i18n: { es: { label: 'Consultar estado' }, en: { label: 'Check status' } } },
                                    ]
                                }
                            ,
                                i18n: { es: { 'title': 'Estado', 'options': { 'connect': 'Conectar', 'disconnect': 'Desconectar', 'toggle': 'Alternar', 'status': 'Consultar estado' } }, en: { 'title': 'State', 'options': { 'connect': 'Connect', 'disconnect': 'Disconnect', 'toggle': 'Toggle', 'status': 'Check status' } } },},
                        },
                        required: ['name']
                    }
                },
                {
                    id: 'vpn-list',
                    name: 'Lista VPN',
                    description: 'Descubre las VPN configuradas y activas (nativas, NetBird, NordVPN, adaptadores)',
                    i18n: { es: { name: 'Lista VPN', description: 'Descubre las VPN configuradas y activas (nativas, NetBird, NordVPN, adaptadores)' }, en: { name: 'VPN list', description: 'Discover configured and active VPNs (native, NetBird, NordVPN, adapters)' } },
                    icon: 'List',
                    schema: {
                        type: 'object',
                        properties: {}
                    }
                },
                {
                    id: 'wake',
                    name: 'Despertar (WoL)',
                    description: 'Enciende un equipo enviando el magic packet Wake-on-LAN',
                    i18n: { es: { name: 'Despertar (WoL)', description: 'Enciende un equipo enviando el magic packet Wake-on-LAN' }, en: { name: 'Wake (WoL)', description: 'Power on a computer by sending the Wake-on-LAN magic packet' } },
                    icon: 'Power',
                    schema: {
                        type: 'object',
                        properties: {
                            mac: {
                                type: 'string',
                                title: 'MAC destino',
                                description: 'Dirección MAC del equipo (AA:BB:CC:DD:EE:FF, con guiones o sin separadores)',
                                ui: { component: 'input', type: 'text', placeholder: 'AA:BB:CC:DD:EE:FF' }
                            ,
                                i18n: { es: { 'title': 'MAC destino', 'description': 'Dirección MAC del equipo (AA:BB:CC:DD:EE:FF, con guiones o sin separadores)', 'placeholder': 'AA:BB:CC:DD:EE:FF' }, en: { 'title': 'Target MAC', 'description': 'Computer MAC address (AA:BB:CC:DD:EE:FF, dashes or no separators)', 'placeholder': 'AA:BB:CC:DD:EE:FF' } },},
                            broadcast: {
                                type: 'string',
                                title: 'Difusión',
                                description: 'IP de broadcast de la red local',
                                default: '255.255.255.255',
                                ui: { component: 'input', type: 'text', placeholder: '255.255.255.255' }
                            ,
                                i18n: { es: { 'title': 'Difusión', 'description': 'IP de broadcast de la red local', 'placeholder': '255.255.255.255' }, en: { 'title': 'Broadcast', 'description': 'Broadcast IP of the local network', 'placeholder': '255.255.255.255' } },},
                            port: {
                                type: 'number',
                                title: 'Puerto',
                                description: 'Puerto UDP destino (7 o 9 lo habitual)',
                                minimum: 1,
                                maximum: 65535,
                                default: 9,
                                ui: { component: 'input', type: 'number', placeholder: '9' }
                            ,
                                i18n: { es: { 'title': 'Puerto', 'description': 'Puerto UDP destino (7 o 9 lo habitual)', 'placeholder': '9' }, en: { 'title': 'Port', 'description': 'Destination UDP port (7 or 9 are usual)', 'placeholder': '9' } },},
                        },
                        required: ['mac']
                    }
                },
                {
                    id: 'ping',
                    name: 'Vigilar (ping)',
                    description: 'Comprueba si un equipo responde y devuelve su latencia',
                    i18n: { es: { name: 'Vigilar (ping)', description: 'Comprueba si un equipo responde y devuelve su latencia' }, en: { name: 'Watch (ping)', description: 'Check whether a host answers and return its latency' } },
                    icon: 'Activity',
                    surface: 'control',
                    component: 'status-cards',
                    variables: [{ name: 'netHostReachable', type: 'bool', label: 'Equipo alcanzable', i18n: { es: { label: 'Equipo alcanzable' }, en: { label: 'Host reachable' } } }],
                    schema: {
                        type: 'object',
                        properties: {
                            host: {
                                type: 'string',
                                title: 'Equipo',
                                description: 'IP o nombre a vigilar (ej. 192.168.1.50)',
                                ui: { component: 'input', type: 'text', placeholder: '192.168.1.50' }
                            ,
                                i18n: { es: { 'title': 'Equipo', 'description': 'IP o nombre a vigilar (ej. 192.168.1.50)', 'placeholder': '192.168.1.50' }, en: { 'title': 'Host', 'description': 'IP or name to watch (e.g. 192.168.1.50)', 'placeholder': '192.168.1.50' } },},
                            timeoutMs: {
                                type: 'number',
                                title: 'Espera (ms)',
                                description: 'Tiempo máximo de espera de respuesta',
                                minimum: 500,
                                maximum: 10000,
                                default: 2000,
                                ui: { component: 'input', type: 'number', placeholder: '2000' }
                            ,
                                i18n: { es: { 'title': 'Espera (ms)', 'description': 'Tiempo máximo de espera de respuesta', 'placeholder': '2000' }, en: { 'title': 'Wait (ms)', 'description': 'Maximum time to wait for an answer', 'placeholder': '2000' } },},
                            carouselMs: {
                                type: 'number',
                                title: 'Rotación (ms)',
                                description: 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)',
                                minimum: 0,
                                default: 4000,
                                ui: { component: 'input', type: 'number', placeholder: '4000' }
                            ,
                                i18n: { es: { 'title': 'Rotación (ms)', 'description': 'Cada cuántos ms rota el carrusel en teclas pequeñas (0 = desactivado; vacío = 4000)', 'placeholder': '4000' }, en: { 'title': 'Rotation (ms)', 'description': 'Carousel rotation period in ms on small keys (0 = disabled; empty = 4000)', 'placeholder': '4000' } },},
                        },
                        required: ['host']
                    }
                }
            ]
        }
    }

    public getActionHandlers(): Map<string, ActionHandler> {
        const handlers = new Map<string, ActionHandler>()
        handlers.set('wifi', this.executeWifi.bind(this))
        handlers.set('bluetooth', this.executeBluetooth.bind(this))
        handlers.set('vpn', this.executeVpn.bind(this))
        handlers.set('vpn-list', this.executeVpnList.bind(this))
        handlers.set('wake', this.executeWake.bind(this))
        handlers.set('ping', this.executePing.bind(this))
        return handlers
    }

    private needState(state: unknown, valid: string[], what: string): string {
        if (typeof state !== 'string' || !valid.includes(state)) {
            throw new Error(`Estado no válido: "${state}". Usa uno de: ${valid.join(', ')}. (${what})`)
        }
        return state
    }

    // ---------- wifi ----------

    private async executeWifi(params: any, _context: any): Promise<any> {
        const { interface: iface } = params ?? {}
        const state = this.needState(params?.state ?? 'toggle', TOGGLE_STATES, 'wifi')
        const platform = this.currentPlatform()
        this.context.log('info', `Red: wifi ${state}`, { platform })
        try {
            if (platform === 'win32') return await this.winWifi(state, typeof iface === 'string' && iface ? iface : 'Wi-Fi')
            if (platform === 'linux') return await this.linuxWifi(state)
            return await this.macWifi(state)
        } catch (error) {
            this.context.log('error', `Red: no se pudo cambiar el WiFi: ${this.msg(error)}`)
            throw error
        }
    }

    private async winWifi(state: string, iface: string): Promise<any> {
        if (state === 'status') return { platform: 'windows', enabled: await this.winWifiEnabled(iface), method: 'netsh' }
        let target = state
        if (state === 'toggle') target = (await this.winWifiEnabled(iface)) ? 'off' : 'on'
        const r = await this.run(['netsh', 'interface', 'set', 'interface', `name="${iface}"`, target === 'on' ? 'enable' : 'disable'])
        this.checkOk(r, target === 'on' ? 'activar el WiFi' : 'desactivar el WiFi')
        return { platform: 'windows', method: 'netsh', state: target, enabled: target === 'on', interface: iface, applied: true }
    }

    private async winWifiEnabled(iface: string): Promise<boolean> {
        const r = await this.run(['netsh', 'interface', 'show', 'interface', `name="${iface}"`])
        this.checkOk(r, 'consultar el WiFi')
        // Admin-State parsing lives in the provider so press-time status and
        // the live watcher agree (`Disabled` contains `enabled`: a naive
        // substring test reads a disabled interface as enabled).
        return parseNetshInterfaceEnabled(r.stdout)
    }

    private async linuxWifi(state: string): Promise<any> {
        try {
            if (state === 'status') {
                const r = await this.run(['nmcli', '-t', '-f', 'WIFI', 'radio'])
                this.checkOk(r, 'consultar el WiFi')
                const enabled = /enabled|activado/i.test(r.stdout.trim())
                return { platform: 'linux', method: 'nmcli', enabled }
            }
            let target = state
            if (state === 'toggle') {
                const q = await this.run(['nmcli', '-t', '-f', 'WIFI', 'radio'])
                this.checkOk(q, 'consultar el WiFi')
                target = /enabled|activado/i.test(q.stdout.trim()) ? 'off' : 'on'
            }
            const r = await this.run(['nmcli', 'radio', 'wifi', target])
            this.checkOk(r, target === 'on' ? 'activar el WiFi' : 'desactivar el WiFi')
            return { platform: 'linux', method: 'nmcli', state: target, enabled: target === 'on', applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('nmcli', NMCLI_HINT)
            throw error
        }
    }

    private async macWifi(state: string): Promise<any> {
        const service = 'Wi-Fi'
        if (state === 'status') {
            const r = await this.run(['networksetup', '-getairportpower', service])
            this.checkOk(r, 'consultar el WiFi')
            return { platform: 'macos', method: 'networksetup', enabled: /on/i.test(r.stdout) }
        }
        let target = state
        if (state === 'toggle') {
            const q = await this.run(['networksetup', '-getairportpower', service])
            this.checkOk(q, 'consultar el WiFi')
            target = /on/i.test(q.stdout) ? 'off' : 'on'
        }
        const r = await this.run(['networksetup', '-setairportpower', service, target])
        this.checkOk(r, target === 'on' ? 'activar el WiFi' : 'desactivar el WiFi')
        return { platform: 'macos', method: 'networksetup', state: target, enabled: target === 'on', applied: true }
    }

    // ---------- bluetooth ----------

    private async executeBluetooth(params: any, _context: any): Promise<any> {
        const state = this.needState(params?.state ?? 'toggle', TOGGLE_STATES, 'bluetooth')
        const platform = this.currentPlatform()
        this.context.log('info', `Red: bluetooth ${state}`, { platform })
        try {
            if (platform === 'linux') return await this.linuxBluetooth(state)
            if (platform === 'darwin') return await this.macBluetooth(state)
            return await this.winBluetooth(state)
        } catch (error) {
            this.context.log('error', `Red: no se pudo cambiar el Bluetooth: ${this.msg(error)}`)
            throw error
        }
    }

    private async linuxBluetooth(state: string): Promise<any> {
        try {
            if (state === 'status') return { platform: 'linux', method: 'rfkill', enabled: await this.linuxBtEnabled() }
            let target = state
            if (state === 'toggle') target = (await this.linuxBtEnabled()) ? 'off' : 'on'
            const r = await this.run(['rfkill', target === 'on' ? 'unblock' : 'block', 'bluetooth'])
            this.checkOk(r, target === 'on' ? 'activar el Bluetooth' : 'desactivar el Bluetooth')
            return { platform: 'linux', method: 'rfkill', state: target, enabled: target === 'on', applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('rfkill', RFKILL_HINT)
            throw error
        }
    }

    private async linuxBtEnabled(): Promise<boolean> {
        const r = await this.run(['rfkill', 'list', 'bluetooth'])
        this.checkOk(r, 'consultar el Bluetooth')
        // "Soft blocked: yes" = apagado por software.
        const m = r.stdout.match(/Soft blocked:\s*(yes|no)/i)
        if (m) return m[1].toLowerCase() === 'no'
        return !/blocked:\s*yes/i.test(r.stdout)
    }

    private async macBluetooth(state: string): Promise<any> {
        const read = async (): Promise<boolean> => {
            const r = await this.run(['blueutil', '--power'])
            this.checkOk(r, 'consultar el Bluetooth')
            return r.stdout.trim() === '1'
        }
        try {
            if (state === 'status') return { platform: 'macos', method: 'blueutil', enabled: await read() }
            const target = state === 'toggle' ? ((await read()) ? 'off' : 'on') : state
            const r = await this.run(['blueutil', '--power', target === 'on' ? '1' : '0'])
            this.checkOk(r, target === 'on' ? 'activar el Bluetooth' : 'desactivar el Bluetooth')
            return { platform: 'macos', method: 'blueutil', state: target, enabled: target === 'on', applied: true }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('blueutil', BLUEUTIL_HINT)
            throw error
        }
    }

    private async winBluetooth(state: string): Promise<any> {
        const read = async (): Promise<boolean> => {
            const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', "(Get-Service -Name bthserv).Status"])
            this.checkOk(r, 'consultar el Bluetooth')
            return /running/i.test(r.stdout)
        }
        if (state === 'status') return { platform: 'windows', method: 'bthserv', enabled: await read() }
        const target = state === 'toggle' ? ((await read()) ? 'off' : 'on') : state
        // Encender/apagar el servicio Bluetooth (requiere permisos de administrador).
        const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
            target === 'on' ? 'Start-Service -Name bthserv' : 'Stop-Service -Name bthserv -Force'])
        if (r.exitCode !== 0) {
            throw new Error(`No se pudo ${target === 'on' ? 'activar' : 'desactivar'} el Bluetooth (¿falta permiso de administrador?).${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
        }
        return { platform: 'windows', method: 'bthserv', state: target, enabled: target === 'on', applied: true, note: 'Se conmuta el servicio Bluetooth (requiere administrador).' }
    }

    // ---------- vpn ----------

    private async executeVpn(params: any, _context: any): Promise<any> {
        const { name } = params ?? {}
        if (typeof name !== 'string' || name.trim().length === 0) {
            throw new Error('Indica el "name" de la conexión VPN (perfil nativo, "NetBird"/"wt0" o "NordVPN"). Usa net.vpn-list para descubrir nombres.')
        }
        const state = this.needState(params?.state ?? 'toggle', VPN_STATES, 'vpn')
        const platform = this.currentPlatform()
        this.context.log('info', `Red: vpn "${name}" ${state}`, { platform })
        try {
            if (platform === 'win32') return await this.winVpn(name.trim(), state)
            if (platform === 'linux') return await this.linuxVpn(name.trim(), state)
            return await this.macVpn(name.trim(), state)
        } catch (error) {
            this.context.log('error', `Red: no se pudo cambiar la VPN: ${this.msg(error)}`)
            throw error
        }
    }

    /** Extended Windows status: rasdial + Get-VpnConnection + NetBird + NordVPN + adapters. */
    private async winVpnResolved(name: string): Promise<{ connected: boolean; method: string; details: string }> {
        const notes: string[] = []
        // 1. Native rasdial (backward compat: exact name match among connected entries).
        try {
            const r = await this.run(['rasdial'])
            if (r.exitCode === 0) {
                const listed = parseRasdialList(r.stdout)
                if (listed.some((n) => n.toLowerCase() === name.toLowerCase())) {
                    return { connected: true, method: 'rasdial', details: `rasdial reports "${name}" connected` }
                }
                notes.push(`rasdial: not listed (${listed.length} active)`)
            } else {
                notes.push(`rasdial exit ${r.exitCode}`)
            }
        } catch (error) {
            notes.push(`rasdial unreadable (${this.msg(error).slice(0, 80)})`)
        }
        // 2. App-aware checks by target kind (NetBird/NordVPN), then generic adapter fallback.
        const kind = classifyVpnTarget(name)
        if (kind === 'netbird') {
            const nb = await this.netbirdStatus()
            if (nb) return { connected: nb.connected, method: 'netbird', details: `netbird status: management ${nb.managementConnected ? 'Connected' : 'Down'}, signal ${nb.signalConnected ? 'Connected' : 'Down'}` }
            notes.push('netbird CLI not available')
        }
        if (kind === 'nordvpn') {
            const nv = await this.nordvpnStatusWindows()
            if (nv) return { connected: nv.connected, method: nv.method, details: nv.details }
            notes.push('nordvpn status unreadable')
        }
        // 3. Get-VpnConnection exact match (native profiles beyond rasdial).
        try {
            const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
                'Get-VpnConnection | Select-Object Name,ConnectionStatus | ConvertTo-Json -Compress'])
            if (r.exitCode === 0 && r.stdout.trim()) {
                const rows = parseGetVpnConnectionJson(r.stdout)
                const hit = rows.find((x) => x.name.toLowerCase() === name.toLowerCase())
                if (hit) return { connected: hit.connected, method: 'vpn-connection', details: `Get-VpnConnection "${hit.name}" = ${hit.connected ? 'Connected' : 'Disconnected'}` }
                if (rows.length > 0) notes.push(`${rows.length} Get-VpnConnection profile(s), no exact match`)
            }
        } catch (error) {
            notes.push(`Get-VpnConnection unreadable (${this.msg(error).slice(0, 80)})`)
        }
        // 4. VPN-like adapter whose name/description matches the requested name.
        try {
            const adapters = await this.windowsVpnAdapters()
            const hit = adapters.find((a) => a.name.toLowerCase() === name.toLowerCase() || a.description.toLowerCase() === name.toLowerCase())
            if (hit) return { connected: hit.up, method: 'adapter', details: `adapter "${hit.name}" status ${hit.status || 'unknown'}` }
            // 5. Kind fallback: any NordLynx Up means NordVPN is up; any wt0/netbird Up means NetBird is up.
            if (kind === 'nordvpn') {
                const lynx = adapters.find((a) => /nordlynx/i.test(a.name) || /nord/i.test(a.description))
                if (lynx) return { connected: lynx.up, method: 'adapter', details: `NordLynx adapter "${lynx.name}" status ${lynx.status || 'unknown'}` }
            }
            if (kind === 'netbird') {
                const wt = adapters.find((a) => /^wt\d*$/i.test(a.name) || /netbird/i.test(a.description))
                if (wt) return { connected: wt.up, method: 'adapter', details: `NetBird adapter "${wt.name}" status ${wt.status || 'unknown'}` }
            }
            if (adapters.length > 0) notes.push(`${adapters.length} VPN adapter(s), no name match`)
        } catch (error) {
            notes.push(`adapters unreadable (${this.msg(error).slice(0, 80)})`)
        }
        return { connected: false, method: 'rasdial', details: notes.join('; ') || 'no VPN source reported connected' }
    }

    private async winVpn(name: string, state: string): Promise<any> {
        const kind = classifyVpnTarget(name)
        if (kind === 'netbird') return await this.winVpnApp(name, state, 'netbird')
        if (kind === 'nordvpn') return await this.winVpnApp(name, state, 'nordvpn')
        const resolved = await this.winVpnResolved(name)
        if (state === 'status') return { platform: 'windows', method: resolved.method, name, connected: resolved.connected, details: resolved.details }
        const target = state === 'toggle' ? (resolved.connected ? 'disconnect' : 'connect') : state
        const r = target === 'connect'
            ? await this.run(['rasdial', name])
            : await this.run(['rasdial', name, '/disconnect'])
        if (r.exitCode !== 0) {
            throw new Error(`No se pudo ${target === 'connect' ? 'conectar' : 'desconectar'} la VPN "${name}" (¿nombre o credenciales?).${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''} Estado extendido: ${resolved.details}`)
        }
        return { platform: 'windows', method: 'rasdial', name, state: target, connected: target === 'connect', applied: true, details: resolved.details }
    }

    /** App-controlled Windows VPNs (NetBird/NordVPN): status via CLI+adapter, control via CLI. */
    private async winVpnApp(name: string, state: string, app: 'netbird' | 'nordvpn'): Promise<any> {
        const resolved = app === 'netbird'
            ? await this.netbirdResolvedStatus()
            : await this.nordvpnStatusWindows().then((v) => v ?? { connected: false, method: 'nordvpn', details: 'nordvpn status unreadable and no NordLynx adapter found' })
        if (state === 'status') return { platform: 'windows', method: app, name, connected: resolved.connected, details: resolved.details }
        const target = state === 'toggle' ? (resolved.connected ? 'disconnect' : 'connect') : state
        const connect = target === 'connect'
        if (app === 'netbird') {
            const r = await this.tryRun([[ 'netbird', connect ? 'up' : 'down' ]])
            if (!r) throw new Error('NetBird CLI ("netbird") was not found in PATH. Install NetBird or add it to PATH, then retry. Status is still available via the wt0 adapter.')
            if (r.exitCode !== 0) {
                throw new Error(`NetBird ${connect ? 'connect (netbird up)' : 'disconnect (netbird down)'} failed (code ${r.exitCode}).${r.stderr.trim() ? ` Detail: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            }
            const after = await this.netbirdStatus()
            return { platform: 'windows', method: 'netbird', name, state: target, connected: after ? after.connected : connect, applied: true, details: after ? `management ${after.managementConnected ? 'Connected' : 'Down'}, signal ${after.signalConnected ? 'Connected' : 'Down'}` : 'netbird CLI applied, status re-read unavailable' }
        }
        const applied = await this.nordvpnSetWindows(connect, name)
        return { platform: 'windows', method: 'nordvpn', name, state: target, connected: applied.connected, applied: true, details: applied.details }
    }

    private async linuxVpn(name: string, state: string): Promise<any> {
        const kind = classifyVpnTarget(name)
        if (kind === 'netbird') return await this.linuxVpnApp(name, state, 'netbird')
        if (kind === 'nordvpn') return await this.linuxVpnApp(name, state, 'nordvpn')
        try {
            const resolved = await this.linuxVpnResolved(name)
            if (state === 'status') return { platform: 'linux', method: resolved.method, name, connected: resolved.connected, details: resolved.details }
            const target = state === 'toggle' ? (resolved.connected ? 'disconnect' : 'connect') : state
            const r = target === 'connect'
                ? await this.run(['nmcli', 'connection', 'up', 'id', name])
                : await this.run(['nmcli', 'connection', 'down', 'id', name])
            this.checkOk(r, target === 'connect' ? 'conectar la VPN' : 'desconectar la VPN')
            return { platform: 'linux', method: 'nmcli', name, state: target, connected: target === 'connect', applied: true, details: resolved.details }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') throw missingToolError('nmcli', NMCLI_HINT)
            throw error
        }
    }

    private async linuxVpnResolved(name: string): Promise<{ connected: boolean; method: string; details: string }> {
        try {
            const r = await this.run(['nmcli', '-t', '-f', 'NAME,TYPE', 'connection', 'show', '--active'])
            if (r.exitCode === 0) {
                const hit = r.stdout.split('\n').some(l => l.split(':')[0] === name && /:vpn$/i.test(l.trim()))
                if (hit) return { connected: true, method: 'nmcli', details: `nmcli active: "${name}" is a live vpn connection` }
                return await this.linuxVpnAppStatus(name)
            }
            return await this.linuxVpnAppStatus(name)
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') return await this.linuxVpnAppStatus(name)
            throw error
        }
    }

    private async linuxVpnAppStatus(name: string): Promise<{ connected: boolean; method: string; details: string }> {
        const kind = classifyVpnTarget(name)
        if (kind === 'netbird') {
            const nb = await this.netbirdStatus()
            if (nb) return { connected: nb.connected, method: 'netbird', details: `netbird status: management ${nb.managementConnected ? 'Connected' : 'Down'}, signal ${nb.signalConnected ? 'Connected' : 'Down'}` }
        }
        if (kind === 'nordvpn') {
            const nv = await this.nordvpnStatusGeneric()
            if (nv) return nv
        }
        return { connected: false, method: 'nmcli', details: 'nmcli active list has no exact match' }
    }

    private async linuxVpnApp(name: string, state: string, app: 'netbird' | 'nordvpn'): Promise<any> {
        const resolved = app === 'netbird'
            ? await this.netbirdResolvedStatus()
            : await this.nordvpnStatusGeneric().then((v) => v ?? { connected: false, method: 'nordvpn', details: 'nordvpn status unreadable' })
        if (state === 'status') return { platform: 'linux', method: app, name, connected: resolved.connected, details: resolved.details }
        const target = state === 'toggle' ? (resolved.connected ? 'disconnect' : 'connect') : state
        const connect = target === 'connect'
        if (app === 'netbird') {
            const r = await this.tryRun([['netbird', connect ? 'up' : 'down']])
            if (!r) throw new Error('NetBird CLI ("netbird") was not found in PATH. Install NetBird or add it to PATH, then retry.')
            if (r.exitCode !== 0) throw new Error(`NetBird ${connect ? 'connect (netbird up)' : 'disconnect (netbird down)'} failed (code ${r.exitCode}).${r.stderr.trim() ? ` Detail: ${r.stderr.trim().slice(0, 200)}` : ''}`)
            const after = await this.netbirdStatus()
            return { platform: 'linux', method: 'netbird', name, state: target, connected: after ? after.connected : connect, applied: true }
        }
        const r = await this.tryRun([['nordvpn', connect ? 'connect' : 'disconnect']])
        if (!r) throw new Error('NordVPN CLI ("nordvpn") was not found in PATH. Install the NordVPN Linux app, then retry. See https://nordvpn.com/download/linux/')
        if (r.exitCode !== 0) throw new Error(`NordVPN ${connect ? 'connect' : 'disconnect'} failed (code ${r.exitCode}).${r.stderr.trim() ? ` Detail: ${r.stderr.trim().slice(0, 200)}` : ''}`)
        return { platform: 'linux', method: 'nordvpn', name, state: target, connected: connect, applied: true }
    }

    private async macVpn(name: string, state: string): Promise<any> {
        const kind = classifyVpnTarget(name)
        if (kind === 'netbird' || kind === 'nordvpn') return await this.macVpnApp(name, state, kind)
        const connected = async (): Promise<boolean> => {
            const native = await this.macVpnNativeConnected(name)
            if (native) return true
            const app = await this.macVpnAppStatus(name)
            return app.connected
        }
        if (state === 'status') {
            const c = await connected()
            return { platform: 'macos', method: c ? 'scutil/netbird/nordvpn' : 'scutil', name, connected: c }
        }
        const target = state === 'toggle' ? ((await connected()) ? 'disconnect' : 'connect') : state
        const r = await this.run(['scutil', '--nc', target === 'connect' ? 'start' : 'stop', name])
        if (r.exitCode !== 0) {
            throw new Error(`No se pudo ${target === 'connect' ? 'conectar' : 'desconectar'} la VPN "${name}".${r.stderr.trim() ? ` Detalle: ${r.stderr.trim().slice(0, 200)}` : ''}`)
        }
        return { platform: 'macos', method: 'scutil', name, state: target, connected: target === 'connect', applied: true }
    }

    private async macVpnNativeConnected(name: string): Promise<boolean> {
        try {
            const r = await this.run(['scutil', '--nc', 'status', name])
            return r.exitCode === 0 && /connected/i.test(r.stdout) && !/disconnected/i.test(r.stdout)
        } catch {
            return false
        }
    }

    private async macVpnAppStatus(name: string): Promise<{ connected: boolean; method: string; details: string }> {
        const kind = classifyVpnTarget(name)
        if (kind === 'netbird') {
            const nb = await this.netbirdStatus()
            if (nb) return { connected: nb.connected, method: 'netbird', details: 'netbird status' }
        }
        if (kind === 'nordvpn') {
            const nv = await this.nordvpnStatusGeneric()
            if (nv) return nv
        }
        return { connected: false, method: 'scutil', details: 'no app match' }
    }

    private async macVpnApp(name: string, state: string, app: 'netbird' | 'nordvpn'): Promise<any> {
        const resolved = await this.macVpnAppStatus(name)
        if (state === 'status') return { platform: 'macos', method: app, name, connected: resolved.connected, details: resolved.details }
        const target = state === 'toggle' ? (resolved.connected ? 'disconnect' : 'connect') : state
        const connect = target === 'connect'
        if (app === 'netbird') {
            const r = await this.tryRun([['netbird', connect ? 'up' : 'down']])
            if (!r) throw new Error('NetBird CLI ("netbird") was not found in PATH. Install NetBird or add it to PATH, then retry.')
            if (r.exitCode !== 0) throw new Error(`NetBird ${connect ? 'connect (netbird up)' : 'disconnect (netbird down)'} failed (code ${r.exitCode}).`)
            const after = await this.netbirdStatus()
            return { platform: 'macos', method: 'netbird', name, state: target, connected: after ? after.connected : connect, applied: true }
        }
        const r = await this.tryRun([['nordvpn', connect ? 'connect' : 'disconnect']])
        if (!r) throw new Error('NordVPN CLI ("nordvpn") was not found in PATH. Open the NordVPN app and connect manually, then use state=status to reflect it on the key (netVpnOn).')
        if (r.exitCode !== 0) throw new Error(`NordVPN ${connect ? 'connect' : 'disconnect'} failed (code ${r.exitCode}).`)
        return { platform: 'macos', method: 'nordvpn', name, state: target, connected: connect, applied: true }
    }

    // ---------- shared app helpers ----------

    /** Best-effort run: null when the binary is missing (never throws for that). */
    private async tryRun(candidates: string[][]): Promise<{ stdout: string; stderr: string; exitCode: number } | null> {
        for (const cmd of candidates) {
            try {
                return await this.run(cmd)
            } catch (error) {
                if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') continue
                throw error
            }
        }
        return null
    }

    /** `netbird status` parsed, or null when the CLI is missing/unreadable. */
    private async netbirdStatus(): Promise<{ connected: boolean; managementConnected: boolean; signalConnected: boolean; peersConnected: number | null; peersTotal: number | null; ip: string | null } | null> {
        const r = await this.tryRun([['netbird', 'status', '--json'], ['netbird', 'status']])
        if (!r || r.exitCode !== 0) return null
        try {
            return parseNetbirdStatus(r.stdout)
        } catch {
            return null
        }
    }

    private async netbirdResolvedStatus(): Promise<{ connected: boolean; method: string; details: string }> {
        const nb = await this.netbirdStatus()
        if (nb) return { connected: nb.connected, method: 'netbird', details: `netbird status: management ${nb.managementConnected ? 'Connected' : 'Down'}, signal ${nb.signalConnected ? 'Connected' : 'Down'}${nb.peersTotal != null ? `, peers ${nb.peersConnected}/${nb.peersTotal}` : ''}` }
        try {
            const adapters = this.currentPlatform() === 'win32' ? await this.windowsVpnAdapters() : []
            const wt = adapters.find((a) => /^wt\d*$/i.test(a.name) || /netbird/i.test(a.description))
            if (wt) return { connected: wt.up, method: 'adapter', details: `NetBird adapter "${wt.name}" status ${wt.status || 'unknown'} (CLI missing, adapter fallback)` }
        } catch { /* ignore */ }
        return { connected: false, method: 'netbird', details: 'netbird CLI not found in PATH' }
    }

    /** Windows NordVPN status via the NordLynx adapter (primary signal).
     *
     * The Windows CLI (`nordvpn.exe`, present in the install dir but not in
     * PATH) only supports `-c`/`-d`/`-v` — there is NO `status` subcommand
     * (it exits 0 with empty output, which must NOT be read as disconnected).
     * So connected state comes from the NordLynx tunnel adapter (Up + IP when
     * the app is connected). Returns null when adapters are unreadable.
     */
    private async nordvpnStatusWindows(): Promise<{ connected: boolean; method: string; details: string } | null> {
        try {
            const adapters = await this.windowsVpnAdapters()
            const lynx = adapters.find((a) => /nordlynx/i.test(a.name) || /nord/i.test(a.description))
            if (lynx) {
                const cli = await this.tryRun([['nordvpn', '-v'], ...NORDVPN_WINDOWS_EXE_CANDIDATES.map((exe) => [exe, '-v'])])
                const cliNote = cli && cli.exitCode === 0 ? 'nordvpn CLI available' : 'nordvpn CLI not in PATH'
                return { connected: lynx.up, method: 'nordvpn', details: `NordLynx adapter "${lynx.name}" status ${lynx.status || 'unknown'} (${cliNote}; Windows CLI has connect/disconnect only, no status)` }
            }
            return { connected: false, method: 'nordvpn', details: 'no NordLynx adapter found' }
        } catch {
            return null
        }
    }

    /** Linux/macOS NordVPN status via PATH CLI only. */
    private async nordvpnStatusGeneric(): Promise<{ connected: boolean; method: string; details: string } | null> {
        const r = await this.tryRun([['nordvpn', 'status']])
        if (!r) return null
        if (r.exitCode !== 0) return { connected: false, method: 'nordvpn', details: `nordvpn status exit ${r.exitCode}` }
        return { connected: parseNordvpnStatus(r.stdout), method: 'nordvpn', details: 'nordvpn status' }
    }

    /**
     * Windows NordVPN connect/disconnect via the official CLI.
     * Docs: cd "C:\\Program Files\\NordVPN\\" then `nordvpn -c` / `nordvpn -d`
     * (https://support.nordvpn.com/hc/en-us/articles/19919384880145).
     * The CLI is not in PATH on the owner PC, so also try the install dir.
     */
    private async nordvpnSetWindows(connect: boolean, name: string): Promise<{ connected: boolean; details: string }> {
        const args = connect ? ['-c'] : ['-d']
        // A bare "NordVPN" means default connect; a server/country name is passed with -n.
        const withServer = connect && !/^nord(vpn|lynx)?$/i.test(name.trim()) ? [...args, '-n', name.trim()] : args
        const attempts: string[][] = [['nordvpn', ...withServer], ...NORDVPN_WINDOWS_EXE_CANDIDATES.map((exe) => [exe, ...withServer])]
        let lastError = ''
        for (const cmd of attempts) {
            try {
                const r = await this.run(cmd)
                if (r.exitCode === 0) {
                    const after = await this.nordvpnStatusWindows()
                    return { connected: after ? after.connected : connect, details: `nordvpn ${connect ? '-c' : '-d'} applied${after ? ` (${after.details})` : ''}` }
                }
                lastError = `exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 160)}` : ''}`
            } catch (error) {
                if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                    lastError = `not found: ${cmd[0]}`
                    continue
                }
                throw error
            }
        }
        const status = await this.nordvpnStatusWindows()
        const hint = status ? ` Current status still reads ${status.connected ? 'connected' : 'disconnected'} (${status.details}).` : ''
        throw new Error(`NordVPN ${connect ? 'connect' : 'disconnect'} needs the NordVPN Windows CLI ("nordvpn -c" / "nordvpn -d" from C:\\Program Files\\NordVPN\\), which was not found or failed (${lastError || 'no CLI'}).${hint} Open the NordVPN app and connect manually, then use state=status to reflect it on the key (netVpnOn).`)
    }

    private async windowsVpnAdapters(): Promise<{ name: string; description: string; status: string; up: boolean }[]> {
        const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
            'Get-NetAdapter | Select-Object Name,InterfaceDescription,Status | ConvertTo-Json -Compress'])
        if (r.exitCode !== 0) throw new Error(`Get-NetAdapter exit ${r.exitCode}`)
        return filterVpnAdapters(parseNetAdapterJson(r.stdout))
    }

    // ---------- vpn-list ----------

    private async executeVpnList(_params: any, _context: any): Promise<any> {
        const platform = this.currentPlatform()
        this.context.log('info', 'Red: vpn-list', { platform })
        const vpns: DiscoveredVpn[] = []
        const notes: string[] = []
        const seen = new Set<string>()
        const push = (v: DiscoveredVpn) => {
            const key = `${v.source}:${v.name.toLowerCase()}`
            if (seen.has(key)) return
            seen.add(key)
            vpns.push(v)
        }
        try {
            if (platform === 'win32') await this.discoverWindows(push, notes)
            else if (platform === 'linux') await this.discoverLinux(push, notes)
            else await this.discoverMac(push, notes)
        } catch (error) {
            notes.push(`discovery error: ${this.msg(error).slice(0, 160)}`)
        }
        vpns.sort((a, b) => a.name.localeCompare(b.name))
        return { platform: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux', vpns, count: vpns.length, notes }
    }

    private async discoverWindows(push: (v: DiscoveredVpn) => void, notes: string[]): Promise<void> {
        // rasdial: only connected entries are listed.
        try {
            const r = await this.run(['rasdial'])
            if (r.exitCode === 0) {
                for (const name of parseRasdialList(r.stdout)) {
                    push({ name, source: 'rasdial', connected: true, details: 'rasdial connected entry' })
                }
                if (parseRasdialList(r.stdout).length === 0) notes.push('rasdial: no connections')
            } else notes.push(`rasdial exit ${r.exitCode}`)
        } catch (error) {
            notes.push(`rasdial unreadable (${this.msg(error).slice(0, 100)})`)
        }
        // Get-VpnConnection: configured native profiles + status.
        try {
            const r = await this.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
                'Get-VpnConnection | Select-Object Name,ConnectionStatus | ConvertTo-Json -Compress'])
            if (r.exitCode === 0 && r.stdout.trim()) {
                const rows = parseGetVpnConnectionJson(r.stdout)
                for (const row of rows) push({ name: row.name, source: 'vpn-connection', connected: row.connected })
                if (rows.length === 0) notes.push('Get-VpnConnection: empty')
            }
        } catch (error) {
            notes.push(`Get-VpnConnection unreadable (${this.msg(error).slice(0, 100)})`)
        }
        // NetBird CLI status.
        try {
            const nb = await this.netbirdStatus()
            if (nb) push({ name: 'NetBird', source: 'netbird', connected: nb.connected, details: `management ${nb.managementConnected ? 'Connected' : 'Down'}, signal ${nb.signalConnected ? 'Connected' : 'Down'}${nb.peersTotal != null ? `, peers ${nb.peersConnected}/${nb.peersTotal}` : ''}` })
            else notes.push('netbird CLI not available')
        } catch (error) {
            notes.push(`netbird status failed (${this.msg(error).slice(0, 100)})`)
        }
        // NordVPN: CLI status preferred, NordLynx adapter fallback (owner PC path).
        try {
            const nv = await this.nordvpnStatusWindows()
            if (nv) push({ name: 'NordVPN', source: 'nordvpn', connected: nv.connected, details: nv.details })
            else notes.push('nordvpn status unreadable and no NordLynx adapter found')
        } catch (error) {
            notes.push(`nordvpn status failed (${this.msg(error).slice(0, 100)})`)
        }
        // VPN-like adapters (NordLynx, wt0, WireGuard, TUN) as fallback/extra.
        // App rows above already cover NordVPN/NetBird; skip those adapters
        // here to avoid duplicate rows (dedupe is by source:name, so an
        // adapter named like the app would otherwise double-report).
        try {
            const adapters = await this.windowsVpnAdapters()
            for (const a of adapters) {
                if (/nord/i.test(`${a.name} ${a.description}`)) continue
                if (/^wt\d*$/i.test(a.name) || /netbird/i.test(a.description)) continue
                const label = /nordlynx/i.test(a.name) ? 'NordLynx' : a.name
                push({ name: label, source: 'adapter', connected: a.up, details: `${a.description || 'adapter'} (${a.status || 'unknown'})` })
            }
            if (adapters.length === 0) notes.push('no VPN-like adapters found')
        } catch (error) {
            notes.push(`Get-NetAdapter unreadable (${this.msg(error).slice(0, 100)})`)
        }
    }

    private async discoverLinux(push: (v: DiscoveredVpn) => void, notes: string[]): Promise<void> {
        try {
            const cfg = await this.tryRun([['nmcli', '-t', '-f', 'NAME,TYPE', 'connection', 'show']])
            const act = await this.tryRun([['nmcli', '-t', '-f', 'NAME,TYPE', 'connection', 'show', '--active']])
            if (cfg && cfg.exitCode === 0) {
                const activeStdout = act && act.exitCode === 0 ? act.stdout : ''
                const activeNames = new Set(
                    activeStdout.split('\n').filter((l) => /:vpn$/i.test(l.trim())).map((l) => l.split(':')[0]),
                )
                for (const line of cfg.stdout.split('\n')) {
                    const t = line.trim()
                    if (!t || !/:vpn$/i.test(t)) continue
                    const nm = t.split(':')[0]
                    push({ name: nm, source: 'nmcli', connected: activeNames.has(nm) })
                }
            } else notes.push('nmcli not available')
        } catch (error) {
            notes.push(`nmcli failed (${this.msg(error).slice(0, 100)})`)
        }
        try {
            const nb = await this.netbirdStatus()
            if (nb) push({ name: 'NetBird', source: 'netbird', connected: nb.connected })
            else notes.push('netbird CLI not available')
        } catch (error) {
            notes.push(`netbird status failed (${this.msg(error).slice(0, 100)})`)
        }
        try {
            const wg = await this.tryRun([['wg', 'show', 'interfaces']])
            if (wg && wg.exitCode === 0 && wg.stdout.trim()) {
                for (const iface of wg.stdout.trim().split(/\s+/)) {
                    if (iface) push({ name: iface, source: 'wireguard', connected: true })
                }
            }
        } catch { /* optional */ }
    }

    private async discoverMac(push: (v: DiscoveredVpn) => void, notes: string[]): Promise<void> {
        try {
            const r = await this.tryRun([['scutil', '--nc', 'list']])
            if (r && r.exitCode === 0) {
                const names = parseScutilList(r.stdout)
                for (const n of names) {
                    const c = await this.macVpnNativeConnected(n)
                    push({ name: n, source: 'scutil', connected: c })
                }
                if (names.length === 0) notes.push('scutil: no services')
            } else notes.push('scutil not available')
        } catch (error) {
            notes.push(`scutil failed (${this.msg(error).slice(0, 100)})`)
        }
        try {
            const nb = await this.netbirdStatus()
            if (nb) push({ name: 'NetBird', source: 'netbird', connected: nb.connected })
            else notes.push('netbird CLI not available')
        } catch (error) {
            notes.push(`netbird status failed (${this.msg(error).slice(0, 100)})`)
        }
        function parseScutilList(stdout: string): string[] {
            const out: string[] = []
            for (const raw of String(stdout ?? '').split('\n')) {
                const line = raw.trim()
                if (!line) continue
                const m = line.match(/^"?([^"]+)"?\s+(?:\(.*\))?\s*.*$/)
                const name = (m ? m[1] : line).trim().replace(/^\*\s*/, '')
                if (!name || /available network/i.test(name) || /^---/.test(name)) continue
                out.push(name)
            }
            return [...new Set(out)]
        }
    }

    // ---------- wake-on-lan ----------

    /** Normaliza "AA:BB:.." / "AA-BB-.." / "AABB.." a 6 bytes. Lanza si no es MAC. */
    public parseMac(raw: unknown): Uint8Array {
        const clean = String(raw ?? '').trim().replace(/[^0-9a-fA-F]/g, '')
        if (!/^[0-9a-fA-F]{12}$/.test(clean)) {
            throw new Error(`MAC no válida: "${raw}". Usa AA:BB:CC:DD:EE:FF (guiones o sin separadores también valen).`)
        }
        const out = new Uint8Array(6)
        for (let i = 0; i < 6; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
        return out
    }

    private async executeWake(params: any, _context: any): Promise<any> {
        const { mac, broadcast = '255.255.255.255', port = 9 } = params ?? {}
        const bytes = this.parseMac(mac)
        const host = (typeof broadcast === 'string' && broadcast.length > 0) ? broadcast : '255.255.255.255'
        const udpPort = Number(port)
        if (!Number.isInteger(udpPort) || udpPort < 1 || udpPort > 65535) {
            throw new Error('El "port" debe ser un entero entre 1 y 65535.')
        }
        // Magic packet: 6 x 0xFF + 16 x MAC (102 bytes).
        const packet = new Uint8Array(102)
        packet.fill(0xff, 0, 6)
        for (let i = 0; i < 16; i++) packet.set(bytes, 6 + i * 6)
        this.context.log('info', `Red: WoL a ${String(mac)} via ${host}:${udpPort}`)
        try {
            await this.sendPacket(packet, udpPort, host)
        } catch (error) {
            throw new Error(`No se pudo enviar el magic packet a ${host}:${udpPort}: ${this.msg(error)} (¿red local y WoL activado en la BIOS del destino?).`)
        }
        const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join(':').toUpperCase()
        return { mac: hex, broadcast: host, port: udpPort, bytes: packet.length, sent: true }
    }

    // ---------- ping ----------

    private async executePing(params: any, _context: any): Promise<any> {
        const { host, timeoutMs = 2000 } = params ?? {}
        if (typeof host !== 'string' || host.trim().length === 0) {
            throw new Error('Indica el "host" a vigilar (IP o nombre, ej. 192.168.1.50).')
        }
        const target = host.trim()
        if (/[\s;|&$`"'\\]/.test(target)) {
            throw new Error(`Host no válido: "${target}".`)
        }
        const timeout = Number(timeoutMs)
        if (!Number.isFinite(timeout) || timeout < 500 || timeout > 10000) {
            throw new Error('El "timeoutMs" debe estar entre 500 y 10000.')
        }
        const platform = this.currentPlatform()
        let cmd: string[]
        if (platform === 'win32') cmd = ['ping', '-n', '1', '-w', String(Math.round(timeout)), target]
        else if (platform === 'darwin') cmd = ['ping', '-c', '1', '-t', String(Math.max(1, Math.ceil(timeout / 1000))), target]
        else cmd = ['ping', '-c', '1', '-W', String(Math.max(1, Math.ceil(timeout / 1000))), target]
        this.context.log('info', `Red: ping a ${target}`, { platform })
        try {
            const r = await this.run(cmd, { timeoutMs: timeout + 5000 })
            const m = r.stdout.match(/time[=<]([\d.,]+)\s*ms/i)
            const latencyMs = m ? Number(m[1].replace(',', '.')) : null
            const reachable = r.exitCode === 0
            return { host: target, reachable, latencyMs, timeoutMs: Math.round(timeout), source: 'ping' }
        } catch (error) {
            if (isCommandNotFound(error) || (error as any)?.code === 'COMMAND_NOT_FOUND') {
                throw missingToolError('ping', 'El comando ping debería existir en este equipo; comprueba que esté en el PATH.')
            }
            // Error de red/timeout: el equipo no responde, no es fallo de la acción.
            this.context.log('warn', `Red: ${target} no responde (${this.msg(error)})`)
            return { host: target, reachable: false, latencyMs: null, timeoutMs: Math.round(timeout), source: 'ping' }
        }
    }

    private checkOk(r: { exitCode: number; stderr: string }, what: string): void {
        if (r.exitCode !== 0) {
            const detail = r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 300)}` : ''
            throw new Error(`No se pudo ${what} (código ${r.exitCode})${detail}.`)
        }
    }

    private msg(error: unknown): string {
        return error instanceof Error ? error.message : String(error)
    }

    public dispose(): void {
        // Sin recursos persistentes
    }
}
