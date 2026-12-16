/**
 * brightness-state-provider.ts — OS readers for live screen brightness (no dependencies).
 *
 * Returns the current screen brightness 0-100. Never throws: on missing tools
 * or unsupported platforms it returns `{ simulated: true }` so the watcher
 * can skip publishing instead of overwriting real values with fakes.
 *
 * Per-OS capability matrix (graceful degradation, never crashes the daemon):
 * - Windows: current brightness via WMI `root/wmi` class `WmiMonitorBrightness`
 *   (`CurrentBrightness`) through a single PowerShell spawn. Desktops without
 *   WMI brightness (external monitors adjusted on the monitor itself) fall
 *   through to simulated. Setting still works via `display.brightness`
 *   (WMI `WmiMonitorBrightnessMethods`); reading simply degrades.
 * - Linux: laptop panels via `brightnessctl g` (current) + `brightnessctl m`
 *   (max) as percent. Desktops without brightnessctl fall back to
 *   `xrandr --verbose` (`Brightness: 1.0` per connected output, averaged).
 *   Missing tools -> simulated.
 * - macOS and other platforms: no built-in CLI for brightness -> simulated.
 *
 * Event-driven story: none of these OSes offer a cheap always-on TS-level
 * event feed without a native binding, so the watcher polls through this
 * provider. Future event sources (WMI event subscription, brightnessctl
 * udev signals) plug into the watcher's `notifyExternalChange` seam: events
 * drive sync, poll stays as fallback. See brightness-state-watcher.ts.
 */

import { runCommand } from './sysrun'

export interface BrightnessState {
  /** Current brightness 0-100, or null when unreadable on this OS. */
  level: number | null
  /** True when no real OS reading was possible (do not publish). */
  simulated: boolean
  /** Where the reading came from (wmi/brightnessctl/xrandr/none). */
  source: string
}

export type RunFn = (
  cmd: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string; exitCode: number }>

const DEFAULT_RUN: RunFn = (cmd, opts) =>
  runCommand(cmd, { timeoutMs: opts?.timeoutMs ?? 15000 })

function clampLevel(n: unknown): number | null {
  const v = typeof n === 'string' ? Number(n) : (n as number)
  if (!Number.isFinite(v)) return null
  return Math.min(100, Math.max(0, Math.round(v)))
}

async function readWindows(run: RunFn): Promise<BrightnessState> {
  const script = [
    '(Get-WmiObject -Namespace root/wmi -Class WmiMonitorBrightness',
    '| Select-Object -ExpandProperty CurrentBrightness)',
  ].join(' ')
  const r = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30000,
  })
  if (r.exitCode !== 0) throw new Error(`powershell exit ${r.exitCode}`)
  const values = r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => Number.isFinite(n))
  if (values.length === 0) throw new Error('unexpected powershell output')
  // Multiple monitors: first display wins (matches the WMI set path, which
  // broadcasts to all instances). Averaging would hide per-monitor reality.
  const level = clampLevel(values[0])
  if (level == null) throw new Error('unexpected powershell output')
  return { level, simulated: false, source: 'wmi' }
}

async function readLinux(run: RunFn): Promise<BrightnessState> {
  // Preferred: brightnessctl (real backlight units).
  try {
    const cur = await run(['brightnessctl', 'g'])
    if (cur.exitCode !== 0) throw new Error(`brightnessctl g exit ${cur.exitCode}`)
    const max = await run(['brightnessctl', 'm'])
    if (max.exitCode !== 0) throw new Error(`brightnessctl m exit ${max.exitCode}`)
    const curVal = Number(cur.stdout.trim().split(/\s+/)[0])
    const maxVal = Number(max.stdout.trim().split(/\s+/)[0])
    if (Number.isFinite(curVal) && Number.isFinite(maxVal) && maxVal > 0) {
      const level = clampLevel((curVal / maxVal) * 100)
      if (level != null) return { level, simulated: false, source: 'brightnessctl' }
    }
    throw new Error('unexpected brightnessctl output')
  } catch (e) {
    // COMMAND_NOT_FOUND (no brightnessctl) falls through to xrandr.
    // A parsed-but-invalid brightnessctl output is a real error: retry via
    // xrandr as well (desktop with software dimming) before giving up.
    void e
  }
  // Fallback: xrandr software brightness (desktops without backlight class).
  const verbose = await run(['xrandr', '--verbose'])
  if (verbose.exitCode !== 0) throw new Error(`xrandr exit ${verbose.exitCode}`)
  const matches = [...verbose.stdout.matchAll(/Brightness:\s*([0-9.]+)/gi)].map((m) =>
    Number(m[1]),
  )
  const finite = matches.filter((n) => Number.isFinite(n))
  if (finite.length === 0) throw new Error('unexpected xrandr output')
  const avg = finite.reduce((a, b) => a + b, 0) / finite.length
  const level = clampLevel(avg * 100)
  if (level == null) throw new Error('unexpected xrandr output')
  return { level, simulated: false, source: 'xrandr' }
}

/**
 * Read the current OS screen brightness. `platform` and `run` are injectable
 * for tests (defaults: real `process.platform` + real `runCommand`).
 */
export async function readBrightnessState(
  platform: string = process.platform,
  run: RunFn = DEFAULT_RUN,
): Promise<BrightnessState> {
  try {
    if (platform === 'win32') return await readWindows(run)
    if (platform === 'linux') return await readLinux(run)
  } catch {
    // Fall through to simulated (missing tool, unexpected output, timeout).
  }
  return { level: null, simulated: true, source: 'none' }
}
