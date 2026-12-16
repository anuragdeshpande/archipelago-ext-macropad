/**
 * net-vpn.ts — Real VPN discovery + app control helpers (no dependencies).
 *
 * Background (owner PC, Windows, cross-platform):
 * - `net.vpn` historically wrapped only native profiles by exact name
 *   (Windows `rasdial`, Linux `nmcli`, macOS `scutil`). On the owner machine
 *   `rasdial` reports "No hay conexiones" and `Get-VpnConnection` is empty,
 *   while `Get-NetAdapter` shows NordLynx Up (100.107.241.26) and wt0 Up
 *   (100.67.53.153), `netbird status` reports Management+Signal Connected
 *   (0/10 peers), and the NordVPN / netbird processes are running. The native
 *   read therefore reports "disconnected" while a real VPN is up.
 *
 * What this module adds (pure, testable, never throws for missing tools):
 * - `parseRasdialList` — rasdial empty (EN/ES) vs connected entries.
 * - `parseNetbirdStatusText` / `parseNetbirdStatusJson` — `netbird status`
 *   connected state (Management + Signal must both be Connected).
 * - `parseGetVpnConnectionJson` — `Get-VpnConnection | ConvertTo-Json`.
 * - `parseNetAdapterJson` + `isVpnAdapter` — NordLynx/wt0/WireGuard/TUN
 *   fallback via `Get-NetAdapter | ConvertTo-Json`.
 * - `classifyVpnTarget` — route a user-given name to netbird/nordvpn/native.
 * - `parseNordvpnStatus` — `nordvpn status` best-effort text parse.
 *
 * Control contract (implemented in `net.plugin.ts`, discovered here):
 * - NetBird: `netbird up` / `netbird down` / `netbird status [--json]`
 *   when the CLI is in PATH. Missing CLI degrades to status-via-adapter.
 * - NordVPN (Windows): official documented CLI is `nordvpn -c` / `nordvpn -d`
 *   run from the install dir (default `C:\Program Files\NordVPN\nordvpn.exe`,
 *   not in PATH on the owner PC). Status prefers `nordvpn status` when
 *   available, falling back to the NordLynx adapter Up/IP check. Connect
 *   without a CLI is a graceful English error with manual guidance — never
 *   a crash, never a missing-tool break.
 */

export interface NetbirdStatus {
  managementConnected: boolean;
  signalConnected: boolean;
  connected: boolean;
  peersConnected: number | null;
  peersTotal: number | null;
  ip: string | null;
}

export interface DiscoveredVpn {
  /** Display name (e.g. "NordVPN", "NetBird", "Corp", "NordLynx"). */
  name: string;
  /** Where it was found. */
  source: 'rasdial' | 'vpn-connection' | 'netbird' | 'nordvpn' | 'adapter' | 'nmcli' | 'scutil' | 'wireguard';
  connected: boolean;
  details?: string;
}

export interface NetAdapterInfo {
  name: string;
  description: string;
  status: string;
  up: boolean;
}

const RASDIAL_NOISE = [
  /^connected to$/i,
  /^conectado a$/i,
  /^command completed successfully\.?$/i,
  /^comando completado correctamente\.?$/i,
  /^el comando se complet/i,
  /^the command completed/i,
  /^no connections$/i,
  /^no hay conexiones$/i,
  /^no existen conexiones$/i,
  /^there are no connections$/i,
  /^-+$/,
];

const VPN_ADAPTER_RE = /vpn|wireguard|nordlynx|nordvpn|netbird|tailscale|zerotier|openvpn|\btun\b|\btap\b|wireguard tunnel/i;
const VPN_NAME_RE = /^(nordlynx|wt\d*|wg\d*|tailscale.*|zerotier.*|tun\d*|tap.*)$/i;

/** Candidates for the NordVPN Windows CLI (owner PC: not in PATH). */
export const NORDVPN_WINDOWS_EXE_CANDIDATES = [
  'C:\\Program Files\\NordVPN\\nordvpn.exe',
  'C:\\Program Files (x86)\\NordVPN\\nordvpn.exe',
];

/**
 * Parse `rasdial` (no args) into connected entry names.
 * Empty states (EN "No connections", ES "No hay conexiones") yield [].
 */
export function parseRasdialList(stdout: string): string[] {
  const out: string[] = [];
  for (const raw of String(stdout ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (RASDIAL_NOISE.some((re) => re.test(line))) continue;
    // rasdial prints one line per connected entry plus a trailing
    // "Command completed successfully." — anything else is a name.
    out.push(line);
  }
  return out;
}

export function parseRasdialConnected(stdout: string, name: string): boolean {
  const want = String(name ?? '').trim().toLowerCase();
  if (!want) return false;
  return parseRasdialList(stdout).some((n) => n.toLowerCase() === want);
}

/**
 * Parse human `netbird status` output.
 * Connected = Management Connected AND Signal Connected.
 * Example:
 *   Management: Connected
 *   Signal: Connected
 *   NetBird IP: 100.119.62.6/16
 *   Peers count: 2/3 Connected
 */
export function parseNetbirdStatusText(stdout: string): NetbirdStatus {
  const text = String(stdout ?? '');
  const managementConnected = /management:\s*connected/i.test(text);
  const signalConnected = /signal:\s*connected/i.test(text);
  const mgmtDisconnected = /management:\s*(disconnected|disconnected\.|error|failed)/i.test(text);
  const sigDisconnected = /signal:\s*(disconnected|disconnected\.|error|failed)/i.test(text);
  const mgmt = managementConnected && !mgmtDisconnected;
  const sig = signalConnected && !sigDisconnected;
  const peers = text.match(/peers count:\s*(\d+)\s*\/\s*(\d+)/i);
  const ip = text.match(/netbird ip:\s*([0-9a-fA-F.:\/]+)/i)?.[1]?.trim() ?? null;
  return {
    managementConnected: mgmt,
    signalConnected: sig,
    connected: mgmt && sig,
    peersConnected: peers ? Number(peers[1]) : null,
    peersTotal: peers ? Number(peers[2]) : null,
    ip,
  };
}

/**
 * Parse `netbird status --json` best-effort. The JSON shape varies by
 * version, so accept several known layouts and fall back to text parsing
 * of the embedded string fields. Unknown shape → disconnected (not null:
 * the CLI ran, it just did not report connected).
 */
export function parseNetbirdStatusJson(stdout: string): NetbirdStatus | null {
  let data: any;
  try {
    data = JSON.parse(String(stdout ?? ''));
  } catch {
    return null;
  }
  const pick = (obj: any, keys: string[]): any => {
    if (!obj || typeof obj !== 'object') return undefined;
    for (const k of keys) {
      if (obj[k] !== undefined) return obj[k];
      const found = Object.keys(obj).find((x) => x.toLowerCase() === k.toLowerCase());
      if (found) return obj[found];
    }
    return undefined;
  };
  const asConnected = (v: unknown): boolean | null => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      if (/connected/i.test(v) && !/disconnected/i.test(v)) return true;
      if (/disconnected|disconnected\.|error|failed|down|idle/i.test(v)) return false;
      return null;
    }
    if (v && typeof v === 'object') {
      const s = pick(v, ['connected', 'status', 'state']);
      if (s !== undefined) return asConnected(s);
    }
    return null;
  };
  const mgmtRaw = pick(data, ['management', 'managementStatus']);
  const sigRaw = pick(data, ['signal', 'signalStatus']);
  const mgmt = asConnected(typeof mgmtRaw === 'object' && mgmtRaw !== null && 'connected' in mgmtRaw ? (mgmtRaw as any).connected : mgmtRaw);
  const sig = asConnected(typeof sigRaw === 'object' && sigRaw !== null && 'connected' in sigRaw ? (sigRaw as any).connected : sigRaw);
  if (mgmt == null && sig == null) {
    // Not a recognizable status payload — let the caller fall back to text.
    return null;
  }
  const peers = pick(data, ['peers', 'peersCount']);
  let peersConnected: number | null = null;
  let peersTotal: number | null = null;
  if (Array.isArray(peers)) {
    peersTotal = peers.length;
    peersConnected = peers.filter((p: any) => {
      const s = pick(p, ['status', 'state', 'connected']);
      if (typeof s === 'boolean') return s;
      return typeof s === 'string' && /connected/i.test(s) && !/disconnected/i.test(s);
    }).length;
  } else if (typeof peers === 'string') {
    const m = peers.match(/(\d+)\s*\/\s*(\d+)/);
    if (m) {
      peersConnected = Number(m[1]);
      peersTotal = Number(m[2]);
    }
  }
  const ip = pick(data, ['netbirdIp', 'ip', 'address']) ?? null;
  const managementConnected = mgmt ?? false;
  const signalConnected = sig ?? false;
  return {
    managementConnected,
    signalConnected,
    connected: managementConnected && signalConnected,
    peersConnected,
    peersTotal,
    ip: typeof ip === 'string' ? ip : null,
  };
}

/** Combined NetBird status parse: try JSON first, then human text. */
export function parseNetbirdStatus(stdout: string): NetbirdStatus {
  const trimmed = String(stdout ?? '').trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const j = parseNetbirdStatusJson(trimmed);
    if (j) return j;
  }
  return parseNetbirdStatusText(trimmed);
}

/**
 * Parse `Get-VpnConnection | Select-Object Name,ConnectionStatus | ConvertTo-Json`.
 * Accepts a single object or an array; property names case-insensitive.
 */
export function parseGetVpnConnectionJson(stdout: string): Array<{ name: string; connected: boolean }> {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(data) ? data : [data];
  const out: Array<{ name: string; connected: boolean }> = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const lower: Record<string, any> = {};
    for (const k of Object.keys(row)) lower[k.toLowerCase()] = (row as any)[k];
    const name = String(lower['name'] ?? '').trim();
    if (!name) continue;
    const status = String(lower['connectionstatus'] ?? lower['status'] ?? '').trim();
    out.push({ name, connected: /connected/i.test(status) && !/disconnected/i.test(status) });
  }
  return out;
}

/**
 * Parse `Get-NetAdapter | Select-Object Name,InterfaceDescription,Status | ConvertTo-Json`.
 */
export function parseNetAdapterJson(stdout: string): NetAdapterInfo[] {
  const text = String(stdout ?? '').trim();
  if (!text) return [];
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(data) ? data : [data];
  const out: NetAdapterInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const lower: Record<string, any> = {};
    for (const k of Object.keys(row)) lower[k.toLowerCase()] = (row as any)[k];
    const name = String(lower['name'] ?? '').trim();
    if (!name) continue;
    const description = String(lower['interfacedescription'] ?? lower['description'] ?? '').trim();
    const status = String(lower['status'] ?? '').trim();
    out.push({ name, description, status, up: /^(up|connected|ok)$/i.test(status) });
  }
  return out;
}

/** Is this adapter VPN-like (description or well-known tunnel name)? */
export function isVpnAdapter(name: string, description: string): boolean {
  if (VPN_ADAPTER_RE.test(String(description ?? ''))) return true;
  return VPN_NAME_RE.test(String(name ?? '').trim());
}

export function filterVpnAdapters(adapters: NetAdapterInfo[]): NetAdapterInfo[] {
  return (adapters ?? []).filter((a) => isVpnAdapter(a.name, a.description));
}

/** Route a user-given VPN name to its control path. */
export function classifyVpnTarget(name: string): 'netbird' | 'nordvpn' | 'native' {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return 'native';
  if (n.includes('netbird') || n === 'wt0' || /^wt[-_]?\d*$/i.test(n) || n.startsWith('wt-')) return 'netbird';
  if (n.includes('nord') || n.includes('nordlynx')) return 'nordvpn';
  return 'native';
}

/**
 * Best-effort `nordvpn status` text parse.
 * "Status: Connected" / "You are connected" → true;
 * "Not connected" / "Disconnected" → false; unknown → false.
 */
export function parseNordvpnStatus(stdout: string): boolean {
  const text = String(stdout ?? '');
  if (/not connected|disconnected|not logged in/i.test(text)) return false;
  return /connected/i.test(text);
}
