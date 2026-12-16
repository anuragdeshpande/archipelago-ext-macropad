/**
 * media-transport-provider.ts — OS readers for media transport state (no dependencies).
 *
 * Returns whether media is currently PLAYING, so `multimediaPlaying` follows
 * outside play/pause (keyboard media key, another app) instead of staying on
 * the last optimistic press-time guess (`variables/exposed.ts`).
 * Never throws: on missing tools or unsupported platforms it returns
 * `{ playing: null, simulated: true }` so the watcher skips publishing
 * instead of overwriting real values with fakes (unknown rather than
 * stale-wrong, never a daemon crash).
 *
 * Per-OS capability matrix (graceful degradation, never crashes the daemon):
 * - Windows: SMTC (SystemMediaTransportControls) via a single PowerShell
 *   spawn (`GlobalSystemMediaTransportControlsSessionManager`). No session
 *   (nothing ever played) -> `playing: null` (unknown, NOT paused: a player
 *   starting later must publish Playing). Requires Win10 1607+; older or
 *   denied WinRT access degrades to simulated.
 * - Linux: `playerctl status` (MPRIS). Playing -> true, Paused/Stopped ->
 *   false, anything else ("No players found", exit != 0) -> null (unknown).
 *   Missing playerctl -> simulated.
 * - macOS: no reliable built-in SYSTEM-WIDE transport read (osascript only
 *   knows single apps like Music, which would be stale-wrong for Spotify or
 *   a browser) -> always simulated (stays optimistic, never publishes).
 * - Other platforms: simulated (no publish).
 *
 * Polling discipline: the audio-state watcher reuses its 3 s active poll
 * (see audio-state-watcher.ts) and only spawns this read while a transport
 * button exists (`play`/`pause`/`playpause`/`stop` or the default empty
 * action). No busy loops, no extra timers. A future event source (SMTC
 * events, `playerctl --follow`) plugs into the watcher's
 * `notifyExternalChange` seam; the poll stays as fallback.
 */

import { runCommand } from './sysrun'

export interface TransportState {
  /** True while media plays, false while paused/stopped, null when unknown. */
  playing: boolean | null
  /** True when no real OS reading was possible (do not publish). */
  simulated: boolean
  /** Where the reading came from (smtc/playerctl/none). */
  source: string
}

export type RunFn = (
  cmd: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

const DEFAULT_RUN: RunFn = (cmd, opts) =>
  runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000 })

/**
 * Parse `playerctl status` output. Only the exact MPRIS tokens count:
 * anything else (including "No players found") is unknown, never paused.
 */
export function parsePlayerctlStatus(out: unknown): boolean | null {
  const s = String(out ?? '').trim().toLowerCase()
  if (s === 'playing') return true
  if (s === 'paused' || s === 'stopped') return false
  return null
}

/**
 * Parse the Windows SMTC probe output (`transport:<PlaybackStatus>`).
 * Playing -> true; Paused/Stopped -> false; Closed/Opened/Changing/none/
 * unknown -> null (a session that is merely opened tells us nothing).
 */
export function parseSmtcStatus(out: unknown): boolean | null {
  const raw = String(out ?? '')
  const m = raw.match(/transport:\s*([a-z]+)/i)
  const s = (m?.[1] ?? raw.trim()).toLowerCase()
  if (s === 'playing') return true
  if (s === 'paused' || s === 'stopped') return false
  return null
}

const SMTC_PROBE = [
  '$ErrorActionPreference=\'Stop\'',
  'try {',
  ' Add-Type -AssemblyName System.Runtime.WindowsRuntime;',
  ' $asyncOp = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync();',
  ' $manager = [System.WindowsRuntimeSystemExtensions]::AsTask($asyncOp).GetAwaiter().GetResult();',
  ' $session = $manager.GetCurrentSession();',
  ' if ($null -eq $session) { \'transport:none\' }',
  ' else {',
  '  $status = $session.GetPlaybackInfo().PlaybackStatus.ToString();',
  '  \'transport:\' + $status',
  ' }',
  '} catch { \'transport:unknown\' }',
].join(' ')

async function readWindowsTransport(run: RunFn): Promise<TransportState> {
  const r = await run(
    ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', SMTC_PROBE],
    { timeoutMs: 30000 },
  )
  if (r.exitCode !== 0) throw new Error(`powershell exit ${r.exitCode}`)
  return {
    playing: parseSmtcStatus(r.stdout),
    simulated: false,
    source: 'smtc',
  }
}

async function readLinuxTransport(run: RunFn): Promise<TransportState> {
  const r = await run(['playerctl', 'status'], { timeoutMs: 10000 })
  // Exit != 0 with "No players found" is a SUCCESSFUL read that found
  // nothing to report: unknown, not paused (simulated stays false).
  if (r.exitCode !== 0) return { playing: parsePlayerctlStatus(r.stdout), simulated: false, source: 'playerctl' }
  return { playing: parsePlayerctlStatus(r.stdout), simulated: false, source: 'playerctl' }
}

/**
 * Read the current OS transport state. `platform` and `run` are injectable
 * for tests (defaults: real `process.platform` + real `runCommand`).
 * macOS and unknown platforms have no reliable built-in system-wide read:
 * they return simulated so the watcher keeps the optimistic press-time
 * value instead of publishing a stale-wrong one.
 */
export async function readTransportState(
  platform: string = process.platform,
  run: RunFn = DEFAULT_RUN,
): Promise<TransportState> {
  try {
    if (platform === 'win32') return await readWindowsTransport(run)
    if (platform === 'linux') return await readLinuxTransport(run)
  } catch {
    // Fall through to simulated (missing tool, unexpected output, timeout).
  }
  return { playing: null, simulated: true, source: 'none' }
}
