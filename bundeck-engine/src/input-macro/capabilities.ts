/**
 * Per-OS capability matrix for input-macro record/replay.
 *
 * Recording needs a low-level system hook; replay needs a synthetic-input
 * injector. Both are optional: this module never loads native code and never
 * throws, so the daemon always starts. When a backend is missing, callers get
 * an explicit hint instead of a hang or a crash.
 *
 * Feasibility spike (no native npm dependencies required):
 * - Windows: replay via Win32 SendInput (PowerShell SendKeys fallback, same
 *   technique as hotkey/type-text); record via WH_KEYBOARD_LL + WH_MOUSE_LL
 *   hooks pushed by the launcher helper (`bundeck-input`).
 * - Linux: replay via xdotool (X11) with ydotool fallback (Wayland); record
 *   via the launcher evdev hook or an optional uiohook install.
 * - macOS: replay via osascript key code/click; record via CGEventTap, which
 *   requires the Accessibility permission (granted by the user in
 *   System Settings > Privacy & Security > Accessibility).
 */

export type OsPlatform = 'win32' | 'darwin' | 'linux' | string;

export interface InputMacroCapabilities {
  platform: string;
  canRecord: boolean;
  canPlay: boolean;
  recordBackend: string;
  playBackend: string;
  /** Human-readable reason shown when record is unavailable. */
  recordHint: string;
  /** Human-readable reason shown when replay is unavailable. */
  playHint: string;
  /** True when the OS needs an explicit user permission for hooks. */
  needsPermission: boolean;
}

const MACOS_ACCESSIBILITY_HINT =
  'macOS requires the Accessibility permission: allow BunDeck in System Settings > Privacy & Security > Accessibility, then start recording again.';

/**
 * Static per-OS matrix. Pure and synchronous: safe to call anywhere,
 * including unit tests that simulate another platform.
 */
export function describeInputMacroCapabilities(platform: OsPlatform = process.platform): InputMacroCapabilities {
  if (platform === 'win32') {
    return {
      platform: 'win32',
      canRecord: true,
      canPlay: true,
      recordBackend: 'launcher-hook',
      playBackend: 'sendinput',
      recordHint: '',
      playHint: '',
      needsPermission: false,
    };
  }
  if (platform === 'darwin') {
    return {
      platform: 'darwin',
      canRecord: true,
      canPlay: true,
      recordBackend: 'cgeventtap',
      playBackend: 'osascript',
      recordHint: MACOS_ACCESSIBILITY_HINT,
      playHint: '',
      needsPermission: true,
    };
  }
  if (platform === 'linux') {
    return {
      platform: 'linux',
      canRecord: true,
      canPlay: true,
      recordBackend: 'launcher-hook',
      playBackend: 'xdotool',
      recordHint: '',
      playHint: '',
      needsPermission: false,
    };
  }
  return {
    platform: String(platform),
    canRecord: false,
    canPlay: false,
    recordBackend: 'unsupported',
    playBackend: 'unsupported',
    recordHint: `Input-macro recording is not supported on ${String(platform)}.`,
    playHint: `Input-macro replay is not supported on ${String(platform)}.`,
    needsPermission: false,
  };
}

export interface BinaryProber {
  /** Resolve when the binary exists and runs; reject otherwise. */
  (binary: string): Promise<unknown>;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('probe timeout')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function hasBinary(probe: BinaryProber | null, binary: string, ms: number): Promise<boolean> {
  if (!probe) return false;
  try {
    await withTimeout(Promise.resolve(probe(binary)), ms);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refine the static matrix by probing for optional replay tools.
 * Never throws and never waits longer than `timeoutMs` per binary:
 * a missing tool degrades to `canPlay: false` with an install hint
 * instead of hanging the daemon.
 */
export async function probeInputMacroCapabilities(
  platform: OsPlatform = process.platform,
  probe: BinaryProber | null = null,
  timeoutMs = 1500,
): Promise<InputMacroCapabilities> {
  const base = describeInputMacroCapabilities(platform);
  if (!probe) return base;
  try {
    if (platform === 'linux') {
      const [xdotool, ydotool] = await Promise.all([
        hasBinary(probe, 'xdotool', timeoutMs),
        hasBinary(probe, 'ydotool', timeoutMs),
      ]);
      if (!xdotool && !ydotool) {
        return {
          ...base,
          canPlay: false,
          playBackend: 'missing',
          playHint: 'Install xdotool (X11) or ydotool (Wayland) to replay macros on Linux.',
        };
      }
      return { ...base, playBackend: xdotool ? 'xdotool' : 'ydotool' };
    }
    if (platform === 'darwin') {
      const ok = await hasBinary(probe, 'osascript', timeoutMs);
      if (!ok) {
        return {
          ...base,
          canPlay: false,
          playBackend: 'missing',
          playHint: 'osascript is required to replay macros on macOS.',
        };
      }
      return base;
    }
    if (platform === 'win32') {
      const ok = await hasBinary(probe, 'powershell.exe', timeoutMs).catch(() => true);
      if (!ok) {
        return {
          ...base,
          canPlay: false,
          playBackend: 'missing',
          playHint: 'PowerShell is required to replay macros on Windows.',
        };
      }
      return base;
    }
    return base;
  } catch {
    // Probing is best-effort: never let it fail capability reporting.
    return base;
  }
}
