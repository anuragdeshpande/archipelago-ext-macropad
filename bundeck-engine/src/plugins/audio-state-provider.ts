/**
 * audio-state-provider.ts — OS readers for live audio state (no dependencies).
 *
 * Returns the real master mute + master volume (0-100) and, where the OS
 * exposes it cheaply, the microphone mute. Never throws: on missing tools
 * or unsupported platforms it returns `{ simulated: true }` so the watcher
 * can skip publishing instead of overwriting real values with fakes.
 *
 * Per-OS capability matrix (graceful degradation, never crashes the daemon):
 * - Windows: master volume + mute via Core Audio (MMDeviceEnumerator) through
 *   a single PowerShell spawn (no nircmd needed). Mic mute is NOT readable
 *   reliably with built-in tools (nircmd device names vary; AudioDeviceCmdlets
 *   is optional) -> `micMuted: null` on Windows.
 * - Linux: master via `pactl get-sink-volume/get-sink-mute`, mic via
 *   `pactl get-source-mute` (PipeWire/PulseAudio). Missing pactl -> simulated.
 * - macOS: master via `osascript` (output volume + output muted), mic via
 *   `input volume` (0 = muted). Per-app volume and output switching are not
 *   supported by the OS -> not attempted.
 * - Other platforms: simulated (no publish).
 *
 * Event-driven story: none of these OSes offer a cheap always-on TS-level
 * event feed without a native binding (Windows IMMNotificationClient,
 * Linux `pactl subscribe`, macOS CoreAudio listeners). The watcher therefore
 * polls through this provider; the `subscribe` hook below is the seam where a
 * future native/event source plugs in (events drive sync, poll stays as
 * fallback). See audio-state-watcher.ts for intervals.
 */

import { runCommand } from './sysrun'

export interface AudioState {
  /** Master volume 0-100, or null when unreadable on this OS. */
  master: number | null
  /** Master mute, or null when unreadable. */
  muted: boolean | null
  /** Mic mute, or null when unsupported/unreadable (e.g. Windows). */
  micMuted: boolean | null
  /** True when no real OS reading was possible (do not publish). */
  simulated: boolean
  /** Where the reading came from (coreaudio/pactl/osascript/none). */
  source: string
}

export type RunFn = (
  cmd: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

const DEFAULT_RUN: RunFn = (cmd, opts) =>
  runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000 })

function clampVolume(n: unknown): number | null {
  const v = typeof n === 'string' ? Number(n) : (n as number)
  if (!Number.isFinite(v)) return null
  return Math.min(100, Math.max(0, Math.round(v)))
}

async function readWindowsMaster(run: RunFn): Promise<AudioState> {
  const cs = [
    'using System;',
    'using System.Runtime.InteropServices;',
    '[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    'interface IAudioEndpointVolume {',
    ' int _0(); int _1(); int _2(); int _3();',
    ' int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);',
    ' int _4();',
    ' int GetMasterVolumeLevelScalar(out float pfLevel);',
    ' int _5(); int _6(); int _7(); int _8();',
    ' int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);',
    ' int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);',
    '}',
    '[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    'interface IMMDevice {',
    ' int Activate(ref Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev);',
    '}',
    '[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }',
    '[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    'interface IMMDeviceEnumerator {',
    ' int _0();',
    ' int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);',
    '}',
    'public class BdAudio {',
    ' static IAudioEndpointVolume Vol() {',
    '  var e = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());',
    '  IMMDevice dev; Marshal.ThrowExceptionForHR(e.GetDefaultAudioEndpoint(0, 1, out dev));',
    '  Guid iid = typeof(IAudioEndpointVolume).GUID;',
    '  IAudioEndpointVolume v; Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, 0, out v));',
    '  return v;',
    ' }',
    ' public static float Get() { float l; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out l)); return l * 100f; }',
    ' public static bool GetMute() { bool m; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }',
    '}',
  ].join(' ')
  const script =
    `Add-Type -TypeDefinition '${cs}'; [int]([BdAudio]::Get()); ` +
    `if ([BdAudio]::GetMute()) { 'mute:1' } else { 'mute:0' }`
  const r = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30000,
  })
  if (r.exitCode !== 0) throw new Error(`powershell exit ${r.exitCode}`)
  const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const master = clampVolume(lines[0])
  if (master == null) throw new Error('unexpected powershell output')
  const muted = lines.some((l) => /mute:1/i.test(l))
  // Windows mic mute has no reliable built-in read: degrade to null.
  return { master, muted, micMuted: null, simulated: false, source: 'coreaudio' }
}

async function readLinux(run: RunFn): Promise<AudioState> {
  const v = await run(['pactl', 'get-sink-volume', '@DEFAULT_SINK@'])
  if (v.exitCode !== 0) throw new Error(`pactl volume exit ${v.exitCode}`)
  const pct = v.stdout.match(/(\d+)%/)?.[1]
  const master = pct !== undefined ? clampVolume(pct) : null
  const m = await run(['pactl', 'get-sink-mute', '@DEFAULT_SINK@'])
  if (m.exitCode !== 0) throw new Error(`pactl mute exit ${m.exitCode}`)
  const muted = /yes/i.test(m.stdout)
  let micMuted: boolean | null = null
  try {
    const q = await run(['pactl', 'get-source-mute', '@DEFAULT_SOURCE@'])
    if (q.exitCode === 0) micMuted = /yes/i.test(q.stdout)
  } catch {
    micMuted = null
  }
  if (master == null) throw new Error('unexpected pactl output')
  return { master, muted, micMuted, simulated: false, source: 'pactl' }
}

async function readMacOS(run: RunFn): Promise<AudioState> {
  const v = await run(['osascript', '-e', 'output volume of (get volume settings)'])
  if (v.exitCode !== 0) throw new Error(`osascript volume exit ${v.exitCode}`)
  const master = clampVolume(v.stdout.trim())
  const m = await run(['osascript', '-e', 'output muted of (get volume settings)'])
  if (m.exitCode !== 0) throw new Error(`osascript mute exit ${m.exitCode}`)
  const muted = /true/i.test(m.stdout.trim())
  let micMuted: boolean | null = null
  try {
    const q = await run(['osascript', '-e', 'input volume of (get volume settings)'])
    if (q.exitCode === 0) {
      const input = Number(q.stdout.trim())
      if (Number.isFinite(input)) micMuted = input === 0
    }
  } catch {
    micMuted = null
  }
  if (master == null) throw new Error('unexpected osascript output')
  return { master, muted, micMuted, simulated: false, source: 'osascript' }
}

/**
 * Read the current OS audio state. `platform` and `run` are injectable for
 * tests (defaults: real `process.platform` + real `runCommand`).
 */
export async function readAudioState(
  platform: string = process.platform,
  run: RunFn = DEFAULT_RUN,
): Promise<AudioState> {
  try {
    if (platform === 'win32') return await readWindowsMaster(run)
    if (platform === 'linux') return await readLinux(run)
    if (platform === 'darwin') return await readMacOS(run)
  } catch {
    // Fall through to simulated (missing tool, unexpected output, timeout).
  }
  return {
    master: null,
    muted: null,
    micMuted: null,
    simulated: true,
    source: 'none',
  }
}
