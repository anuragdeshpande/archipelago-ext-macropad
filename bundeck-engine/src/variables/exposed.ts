/**
 * exposed.ts — Action-exposed variables (contract + runtime).
 *
 * Model (minimal decision consistent with the existing infra):
 * - Each plugin MANIFEST declares, per action, the variables it exposes
 *   (`variables: [{ name, type }]` in PluginActionV2). It is declarative only:
 *   the UI uses it to list "available variables".
 * - The RUNTIME lives here: after each SUCCESSFUL execution of a stateful
 *   action, `applyExposedResult` updates those variables in the global
 *   VariableStore (scope `global`). Each write emits `variable.changed` over
 *   WS (topic `variables`), so the frontend receives live values.
 * - Live external sync (see `plugins/audio-state-watcher.ts`,
 *   `plugins/net-radio-watcher.ts` and `plugins/discord-voice-watcher.ts`)
 *   publishes through the same store, so buttons follow OS/Discord changes
 *   without pressing.
 *
 * Selection criteria (toggles/states that make sense for icons, plus the
 * numeric master volume for sliders):
 * actions whose real result is a known boolean state, or a toggle whose
 * state cannot be read (shortcut fallback) approximated by inverting the
 * stored value (optimistic, documented per variable).
 *
 * Exposed variables (scope global):
 * - discordMuted     (bool) ← discord.toggle-mute   (RPC: real `mute`; hotkey: optimistic toggle; live-synced by the Discord voice watcher)
 * - discordDeafened  (bool) ← discord.toggle-deafen (RPC: real `deaf`; hotkey: optimistic toggle; live-synced by the Discord voice watcher)
 * - obsMuted         (bool) ← obs.mute              (real `muted`; null → optimistic toggle)
 * - obsStreaming     (bool) ← obs.stream            (real `outputActive`; null → from `requested`)
 * - obsRecording     (bool) ← obs.record            (real `outputActive`; null → from `requested`)
 * - audioMicMuted    (bool) ← audio-mixer.mic-mute  (real `muted` on linux/mac; 'toggle' on win → optimistic toggle; live-synced by the audio watcher where readable)
 * - multimediaMuted  (bool) ← multimedia.multimedia (only `mute`: no real read → optimistic toggle; live-synced by the audio watcher) + audio-mixer app-volume/get-levels/volume-control
 * - multimediaPlaying(bool) ← multimedia.multimedia (`play`→true, `pause`/`stop`→false, `playpause`→optimistic toggle)
 * - multimediaVolume (numeric 0-100) ← audio-mixer app-volume/get-levels/volume-control + multimedia.multimedia (live-synced by the audio watcher; no optimistic write on press)
 * - audioFocusApp    (text) ← audio-mixer.focus-lock/unlock (locked app; '' when cleared) + app-volume/get-levels/volume-control with `target: locked` (live-synced by the audio watcher while a focus button exists)
 * - audioFocusTitle   (text) ← same as audioFocusApp (window title at lock time)
 * - audioFocusLocked  (bool) ← true on focus-lock / focus-targeted level ops, false on focus-unlock (live-synced by the audio watcher)
 * - audioFocusVolume (numeric 0-100) ← focus-lock read-back + focus-targeted app-volume/get-levels (Linux read-back; requested value otherwise; live-synced by the audio watcher where readable)
 * - audioFocusMuted   (bool) ← focus-targeted app-volume (real `focusMuted`; `toggle` without a read inverts the stored value) + focus-lock read-back (live-synced by the audio watcher where readable)
 * - displayBrightness (numeric 0-100) ← display.brightness (applied `level`) + display.get-brightness (real `level`; `simulated` reads publish nothing; live-synced by the brightness watcher)
 * - tuyaOn           (bool) ← tuya.device               (real `state` 'on'/'off'; `read` brings `on` bool|null)
 * - tapoOn           (bool) ← tapo.device               (same shape as tuya)
 * - hueOn            (bool) ← hue-extra.toggle          (real `on`) + brightness/color (success ⇒ on)
 * - goveeOn          (bool) ← govee.toggle              (real `state`) + brightness/color (success ⇒ on)
 * - wledOn           (bool) ← wled.power/brightness/color/effect/segment/status (real `on`; preset carries no state)
 * - shellyOn         (bool) ← shelly.shelly             (real `on`/`state` read back; `on: null` ⇒ nothing)
 * - nanoleafOn       (bool) ← nanoleaf.nanoleaf         (same shape as shelly)
 * - netWifiOn        (bool) ← net.wifi                  (real `enabled` on status and set)
 * - netwifi_<iface>  (bool) ← net.wifi with `interface` param (per-interface, HA per-entity style)
 * - netBluetoothOn   (bool) ← net.bluetooth             (real `enabled` on status and set)
 * - netVpnOn         (bool) ← net.vpn                   (real `connected` on status and connect/disconnect)
 * - netvpn_<name>    (bool) ← net.vpn with `name` param (per-VPN, HA per-entity style)
 * - netHostReachable (bool) ← net.ping                  (real `reachable`; last ping wins, like homeassistantOn)
 * - pttMuted         (bool) ← push-to-talk.mute/talk    (applied `muted`; momentary talk publishes each phase)
 * - homeassistantOn  (bool) ← homeassistant.entity/light/switch (`discreteState` or `rawState` 'on'/'off';
 *   fallback to the full state object: cover `open`/`closed`, climate with
 *   active hvac mode ⇒ on, `off` ⇒ off). LEGACY global variable: written by
 *   the last acted entity (compatibility with existing buttons).
 * - ha_<domain>_<name> ← same but PER ENTITY (e.g. `ha_light_salon`).
 *   New presets use it: each button follows only its own entity.
 *   Published alongside the legacy one on every interpretable execution.
 *
 * Dotless names: the validator (daemon `validateVarName` and web `IDRE`)
 * only allows letters/numbers/`_` (not starting with a number).
 */

export interface ExposedVarDecl {
  /** Global variable name (valid for validateVarName/IDRE). */
  name: string;
  type: 'bool' | 'numeric' | 'text';
  /** Action exposing it (full id, e.g. `discord.toggle-mute`). */
  action: string;
}

export const EXPOSED_ACTION_VARS: Record<string, ExposedVarDecl[]> = {
  'discord.toggle-mute': [{ name: 'discordMuted', type: 'bool', action: 'discord.toggle-mute' }],
  'discord.toggle-deafen': [{ name: 'discordDeafened', type: 'bool', action: 'discord.toggle-deafen' }],
  'obs.mute': [{ name: 'obsMuted', type: 'bool', action: 'obs.mute' }],
  'obs.stream': [{ name: 'obsStreaming', type: 'bool', action: 'obs.stream' }],
  'obs.record': [{ name: 'obsRecording', type: 'bool', action: 'obs.record' }],
  'audio-mixer.mic-mute': [{ name: 'audioMicMuted', type: 'bool', action: 'audio-mixer.mic-mute' }],
  'audio-mixer.app-volume': [
    { name: 'multimediaMuted', type: 'bool', action: 'audio-mixer.app-volume' },
    { name: 'multimediaVolume', type: 'numeric', action: 'audio-mixer.app-volume' },
    { name: 'audioFocusApp', type: 'text', action: 'audio-mixer.app-volume' },
    { name: 'audioFocusTitle', type: 'text', action: 'audio-mixer.app-volume' },
    { name: 'audioFocusLocked', type: 'bool', action: 'audio-mixer.app-volume' },
    { name: 'audioFocusVolume', type: 'numeric', action: 'audio-mixer.app-volume' },
    { name: 'audioFocusMuted', type: 'bool', action: 'audio-mixer.app-volume' },
  ],
  'audio-mixer.get-levels': [
    { name: 'multimediaMuted', type: 'bool', action: 'audio-mixer.get-levels' },
    { name: 'multimediaVolume', type: 'numeric', action: 'audio-mixer.get-levels' },
    { name: 'audioFocusApp', type: 'text', action: 'audio-mixer.get-levels' },
    { name: 'audioFocusTitle', type: 'text', action: 'audio-mixer.get-levels' },
    { name: 'audioFocusLocked', type: 'bool', action: 'audio-mixer.get-levels' },
    { name: 'audioFocusVolume', type: 'numeric', action: 'audio-mixer.get-levels' },
    { name: 'audioFocusMuted', type: 'bool', action: 'audio-mixer.get-levels' },
  ],
  'audio-mixer.volume-control': [
    { name: 'multimediaMuted', type: 'bool', action: 'audio-mixer.volume-control' },
    { name: 'multimediaVolume', type: 'numeric', action: 'audio-mixer.volume-control' },
    { name: 'audioFocusApp', type: 'text', action: 'audio-mixer.volume-control' },
    { name: 'audioFocusTitle', type: 'text', action: 'audio-mixer.volume-control' },
    { name: 'audioFocusLocked', type: 'bool', action: 'audio-mixer.volume-control' },
    { name: 'audioFocusVolume', type: 'numeric', action: 'audio-mixer.volume-control' },
    { name: 'audioFocusMuted', type: 'bool', action: 'audio-mixer.volume-control' },
  ],
  'audio-mixer.focus-lock': [
    { name: 'audioFocusApp', type: 'text', action: 'audio-mixer.focus-lock' },
    { name: 'audioFocusTitle', type: 'text', action: 'audio-mixer.focus-lock' },
    { name: 'audioFocusLocked', type: 'bool', action: 'audio-mixer.focus-lock' },
    { name: 'audioFocusVolume', type: 'numeric', action: 'audio-mixer.focus-lock' },
    { name: 'audioFocusMuted', type: 'bool', action: 'audio-mixer.focus-lock' },
  ],
  'audio-mixer.focus-unlock': [
    { name: 'audioFocusApp', type: 'text', action: 'audio-mixer.focus-unlock' },
    { name: 'audioFocusTitle', type: 'text', action: 'audio-mixer.focus-unlock' },
    { name: 'audioFocusLocked', type: 'bool', action: 'audio-mixer.focus-unlock' },
    { name: 'audioFocusVolume', type: 'numeric', action: 'audio-mixer.focus-unlock' },
    { name: 'audioFocusMuted', type: 'bool', action: 'audio-mixer.focus-unlock' },
  ],
  'multimedia.multimedia': [
    { name: 'multimediaMuted', type: 'bool', action: 'multimedia.multimedia' },
    { name: 'multimediaPlaying', type: 'bool', action: 'multimedia.multimedia' },
    { name: 'multimediaVolume', type: 'numeric', action: 'multimedia.multimedia' },
  ],
  'display.brightness': [{ name: 'displayBrightness', type: 'numeric', action: 'display.brightness' }],
  'display.get-brightness': [{ name: 'displayBrightness', type: 'numeric', action: 'display.get-brightness' }],
  'tuya.device': [{ name: 'tuyaOn', type: 'bool', action: 'tuya.device' }],
  'tapo.device': [{ name: 'tapoOn', type: 'bool', action: 'tapo.device' }],
  'hue-extra.toggle': [{ name: 'hueOn', type: 'bool', action: 'hue-extra.toggle' }],
  'hue-extra.brightness': [{ name: 'hueOn', type: 'bool', action: 'hue-extra.brightness' }],
  'hue-extra.color': [{ name: 'hueOn', type: 'bool', action: 'hue-extra.color' }],
  'govee.toggle': [{ name: 'goveeOn', type: 'bool', action: 'govee.toggle' }],
  'govee.brightness': [{ name: 'goveeOn', type: 'bool', action: 'govee.brightness' }],
  'govee.color': [{ name: 'goveeOn', type: 'bool', action: 'govee.color' }],
  'wled.power': [{ name: 'wledOn', type: 'bool', action: 'wled.power' }],
  'wled.brightness': [{ name: 'wledOn', type: 'bool', action: 'wled.brightness' }],
  'wled.color': [{ name: 'wledOn', type: 'bool', action: 'wled.color' }],
  'wled.effect': [{ name: 'wledOn', type: 'bool', action: 'wled.effect' }],
  'wled.segment': [{ name: 'wledOn', type: 'bool', action: 'wled.segment' }],
  'wled.status': [{ name: 'wledOn', type: 'bool', action: 'wled.status' }],
  'shelly.shelly': [{ name: 'shellyOn', type: 'bool', action: 'shelly.shelly' }],
  'nanoleaf.nanoleaf': [{ name: 'nanoleafOn', type: 'bool', action: 'nanoleaf.nanoleaf' }],
  'net.wifi': [{ name: 'netWifiOn', type: 'bool', action: 'net.wifi' }],
  'net.bluetooth': [{ name: 'netBluetoothOn', type: 'bool', action: 'net.bluetooth' }],
  'net.vpn': [{ name: 'netVpnOn', type: 'bool', action: 'net.vpn' }],
  'net.ping': [{ name: 'netHostReachable', type: 'bool', action: 'net.ping' }],
  'push-to-talk.mute': [{ name: 'pttMuted', type: 'bool', action: 'push-to-talk.mute' }],
  'push-to-talk.talk': [{ name: 'pttMuted', type: 'bool', action: 'push-to-talk.talk' }],
  'homeassistant.entity': [{ name: 'homeassistantOn', type: 'bool', action: 'homeassistant.entity' }],
  'homeassistant.light': [{ name: 'homeassistantOn', type: 'bool', action: 'homeassistant.light' }],
  'homeassistant.switch': [{ name: 'homeassistantOn', type: 'bool', action: 'homeassistant.switch' }],
};

/** Decl listed for an action (empty when it exposes nothing). */
export function exposedDeclsFor(actionType: string): ExposedVarDecl[] {
  return EXPOSED_ACTION_VARS[String(actionType ?? '')] ?? [];
}

/** FNV-1a 32 bits (same algorithm on the web: identical names for equal entities). */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Per-entity variable for Home Assistant (`ha_light_salon`,
 * `ha_switch_cafetera`, `ha_cover_salon`…).
 * Rule identical to the web one (`useExposedVariables.ts`): lowercase,
 * anything not `[a-z0-9]` → `_`, 40 cap (validator); when truncated,
 * hash suffix to avoid collisions. Without a valid entityId → null (only
 * the legacy global `homeassistantOn` is used).
 */
export function haVarNameFor(entityId: unknown): string | null {
  const s = String(entityId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) return null;
  const full = `ha_${s}`;
  if (full.length <= 40) return full;
  const hex = fnv1a32(s).toString(16).padStart(8, '0').slice(0, 6);
  return `ha_${s.slice(0, 40 - 3 - 1 - 6)}_${hex}`;
}

/**
 * Per-interface variable for net WiFi (`netwifi_wi_fi`, …).
 * Rule identical to `haVarNameFor`: lowercase, anything not `[a-z0-9]` → `_`,
 * 40 cap (validator); when truncated, hash suffix to avoid collisions.
 * Without a valid interface → null (only the legacy global `netWifiOn` is used).
 */
export function netWifiVarFor(iface: unknown): string | null {
    const s = String(iface ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (!s) return null;
    const full = `netwifi_${s}`;
    if (full.length <= 40) return full;
    const hex = fnv1a32(s).toString(16).padStart(8, '0').slice(0, 6);
    return `netwifi_${s.slice(0, 40 - 8 - 1 - 6)}_${hex}`;
}

/**
 * Per-connection variable for net VPN (`netvpn_my_vpn`, …).
 * Same rule as `netWifiVarFor`; without a valid name → null (only the
 * legacy global `netVpnOn` is used).
 */
export function netVpnVarFor(name: unknown): string | null {
    const s = String(name ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (!s) return null;
    const full = `netvpn_${s}`;
    if (full.length <= 40) return full;
    const hex = fnv1a32(s).toString(16).padStart(8, '0').slice(0, 6);
    return `netvpn_${s.slice(0, 40 - 7 - 1 - 6)}_${hex}`;
}

/**
 * Extract the values to publish from the REAL action result.
 * Returns null when there is nothing to publish (unmapped action, or result
 * without interpretable state). `prev` reads the stored value (for
 * optimistic toggles when the result carries no real state).
 */
export function extractExposedValues(
  actionType: string,
  result: any,
  params: any,
  prev: (name: string) => unknown,
): Record<string, boolean | number | string> | null {
  const r = result ?? {};
  const p = params ?? {};
  switch (String(actionType ?? '')) {
    case 'discord.toggle-mute': {
      // RPC trae `mute` real; el fallback hotkey no sabe el estado → invierte.
      if (typeof r.mute === 'boolean') return { discordMuted: r.mute };
      return { discordMuted: !asBool(prev('discordMuted')) };
    }
    case 'discord.toggle-deafen': {
      if (typeof r.deaf === 'boolean') return { discordDeafened: r.deaf };
      return { discordDeafened: !asBool(prev('discordDeafened')) };
    }
    case 'obs.mute': {
      // Real `muted` (Set) or read after Toggle; null when OBS did not return it.
      if (typeof r.muted === 'boolean') return { obsMuted: r.muted };
      return { obsMuted: !asBool(prev('obsMuted')) };
    }
    case 'obs.stream': {
      // ToggleStream returns `outputActive`; when missing, infer from the request.
      if (typeof r.outputActive === 'boolean') return { obsStreaming: r.outputActive };
      if (r.requested === 'start') return { obsStreaming: true };
      if (r.requested === 'stop') return { obsStreaming: false };
      return { obsStreaming: !asBool(prev('obsStreaming')) };
    }
    case 'obs.record': {
      if (typeof r.outputActive === 'boolean') return { obsRecording: r.outputActive };
      if (r.requested === 'start') return { obsRecording: true };
      if (r.requested === 'stop') return { obsRecording: false };
      return { obsRecording: !asBool(prev('obsRecording')) };
    }
    case 'audio-mixer.mic-mute': {
      // linux/mac return the real `muted`; win/nircmd returns 'toggle'.
      if (typeof r.muted === 'boolean') return { audioMicMuted: r.muted };
      if (typeof p.muted === 'boolean') return { audioMicMuted: p.muted };
      return { audioMicMuted: !asBool(prev('audioMicMuted')) };
    }
    case 'audio-mixer.focus-lock': {
      // Pinning publishes the lock + identity (+ live level when readable).
      if ((r as any)?.simulated === true) return null
      const out: Record<string, boolean | number | string> = { audioFocusLocked: true }
      if (typeof r.focusApp === 'string') out.audioFocusApp = r.focusApp
      if (typeof r.focusTitle === 'string') out.audioFocusTitle = r.focusTitle
      const vol = pickVolume(r.focusVolume)
      if (vol != null) out.audioFocusVolume = vol
      if (typeof r.focusMuted === 'boolean') out.audioFocusMuted = r.focusMuted
      return Object.keys(out).length > 0 ? out : null
    }
    case 'audio-mixer.focus-unlock': {
      // Plain unlock publishes the cleared state (locked:false + emptied
      // identity). The toggle path delegates to focus-lock when nothing is
      // locked, so a result carrying `focusLocked: true` publishes
      // lock-style (including any read-back levels).
      if ((r as any)?.focusLocked === true) {
        const out: Record<string, boolean | number | string> = { audioFocusLocked: true }
        if (typeof r.focusApp === 'string') out.audioFocusApp = r.focusApp
        if (typeof r.focusTitle === 'string') out.audioFocusTitle = r.focusTitle
        const vol = pickVolume((r as any).focusVolume)
        if (vol != null) out.audioFocusVolume = vol
        if (typeof (r as any).focusMuted === 'boolean') out.audioFocusMuted = (r as any).focusMuted
        return Object.keys(out).length > 0 ? out : null
      }
      const out: Record<string, boolean | number | string> = { audioFocusLocked: false }
      if (typeof r.focusApp === 'string') out.audioFocusApp = r.focusApp
      if (typeof r.focusTitle === 'string') out.audioFocusTitle = r.focusTitle
      return out
    }
    case 'audio-mixer.app-volume':
    case 'audio-mixer.get-levels':
    case 'audio-mixer.volume-control': {
      // Focus-targeted ops carry `focusLocked` (+ identity): they publish
      // the audioFocus* family and never the master vars.
      if ((r as any)?.focusLocked === true || typeof (r as any)?.focusApp === 'string') {
        if ((r as any)?.simulated === true) return null
        const out: Record<string, boolean | number | string> = {}
        if (typeof r.focusLocked === 'boolean') out.audioFocusLocked = r.focusLocked
        else out.audioFocusLocked = true
        if (typeof r.focusApp === 'string') out.audioFocusApp = r.focusApp
        if (typeof r.focusTitle === 'string') out.audioFocusTitle = r.focusTitle
        const vol = pickVolume(r.focusVolume ?? r.volume)
        if (vol != null) out.audioFocusVolume = vol
        if (typeof r.focusMuted === 'boolean') {
          out.audioFocusMuted = r.focusMuted
        } else if (typeof r.muted === 'boolean') {
          out.audioFocusMuted = r.muted
        } else if (typeof r.mute === 'boolean') {
          out.audioFocusMuted = r.mute
        } else if (String(p.mute) === 'true') {
          out.audioFocusMuted = true
        } else if (String(p.mute) === 'false') {
          out.audioFocusMuted = false
        } else if (String(p.mute) === 'toggle') {
          // No real read (e.g. Windows nircmd): optimistic toggle.
          out.audioFocusMuted = !asBool(prev('audioFocusMuted'))
        }
        return Object.keys(out).length > 0 ? out : null
      }
      // Real levels when the OS exposes them (master/muted from get-levels
      // and app-volume coreaudio/pactl reads). Simulated example values
      // (tool missing) are never stored as real state.
      if ((r as any)?.simulated === true) return null
      // Per-app writes tune one app, not the master output: publishing
      // them as master volume/mute would corrupt every master button.
      const appName = (p as any)?.app ?? (r as any)?.app
      if (appName && appName !== '(maestro)') return null
      // No optimistic writes: a press without a real read publishes nothing;
      // the watcher fills the gap.
      const out: Record<string, boolean | number> = {};
      const vol = pickVolume(r.master ?? r.volume);
      if (vol != null) out.multimediaVolume = vol;
      if (typeof (r.muted ?? r.mute) === 'boolean') out.multimediaMuted = (r.muted ?? r.mute) as boolean;
      else if (typeof r.master === 'number' && typeof p.mute === 'string') {
        // app-volume unmutes on explicit volume set (master write path).
        if (p.mute === 'false') out.multimediaMuted = false;
        else if (p.mute === 'true') out.multimediaMuted = true;
      }
      return Object.keys(out).length > 0 ? out : null;
    }
    case 'multimedia.multimedia': {
      // No real system read: request only. `mute` and `playpause`
      // are optimistic toggles; play/pause/stop set the state.
      const a = String(r.action ?? p.action ?? '').toLowerCase();
      if (a === 'mute' || a === 'volumemute') return { multimediaMuted: !asBool(prev('multimediaMuted')) };
      if (a === 'play') return { multimediaPlaying: true };
      if (a === 'pause' || a === 'stop') return { multimediaPlaying: false };
      if (a === 'playpause') return { multimediaPlaying: !asBool(prev('multimediaPlaying')) };
      return null;
    }
    case 'tuya.device':
    case 'tapo.device': {
      // Real state in `state` ('on'/'off'); `read` also brings `on` bool|null.
      if (r.state === 'on') return { [actionType === 'tapo.device' ? 'tapoOn' : 'tuyaOn']: true };
      if (r.state === 'off') return { [actionType === 'tapo.device' ? 'tapoOn' : 'tuyaOn']: false };
      if (typeof r.on === 'boolean') return { [actionType === 'tapo.device' ? 'tapoOn' : 'tuyaOn']: r.on };
      return null;
    }
    case 'hue-extra.toggle': {
      if (typeof r.on === 'boolean') return { hueOn: r.on };
      return null;
    }
    case 'hue-extra.brightness':
    case 'hue-extra.color': {
      // The PUT forces `on: true`: success implies on.
      return { hueOn: true };
    }
    case 'govee.toggle': {
      if (r.state === 'on') return { goveeOn: true };
      if (r.state === 'off') return { goveeOn: false };
      return null;
    }
    case 'govee.brightness':
    case 'govee.color': {
      // The command implies on (no real device read).
      return { goveeOn: true };
    }
    case 'wled.power':
    case 'wled.brightness':
    case 'wled.color':
    case 'wled.effect':
    case 'wled.segment':
    case 'wled.status': {
      // Power/brightness/color/effect/segment/status all return the real
      // `on` (status reads it; the rest apply it). Preset carries no state.
      if (typeof r.on === 'boolean') return { wledOn: r.on };
      return null;
    }
    case 'shelly.shelly': {
      // `on`/`state` are read back from the relay after every action;
      // `on: null` (unparseable Gen1/Gen2 payload) publishes nothing.
      if (r.state === 'on') return { shellyOn: true };
      if (r.state === 'off') return { shellyOn: false };
      if (typeof r.on === 'boolean') return { shellyOn: r.on };
      return null;
    }
    case 'nanoleaf.nanoleaf': {
      // Same shape as shelly: `on` may be null on `read` when the panel
      // payload is unparseable.
      if (r.state === 'on') return { nanoleafOn: true };
      if (r.state === 'off') return { nanoleafOn: false };
      if (typeof r.on === 'boolean') return { nanoleafOn: r.on };
      return null;
    }
    case 'net.wifi': {
      // Both `status` reads and set actions return the real `enabled`.
      if (typeof r.enabled !== 'boolean') return null;
      // Legacy global (compat: written by the last interface) + per-interface
      // (what the watcher and new presets use: each button follows its own).
      const perIface = netWifiVarFor((p as any)?.interface);
      if (perIface && perIface !== 'netWifiOn') {
        return { netWifiOn: r.enabled, [perIface]: r.enabled };
      }
      return { netWifiOn: r.enabled };
    }
    case 'net.bluetooth': {
      if (typeof r.enabled === 'boolean') return { netBluetoothOn: r.enabled };
      return null;
    }
    case 'net.vpn': {
      // `status` reads and connect/disconnect return the real `connected`.
      if (typeof r.connected !== 'boolean') return null;
      // Legacy global (compat) + per-connection (each button follows its own).
      const perVpn = netVpnVarFor((p as any)?.name);
      if (perVpn && perVpn !== 'netVpnOn') {
        return { netVpnOn: r.connected, [perVpn]: r.connected };
      }
      return { netVpnOn: r.connected };
    }
    case 'net.ping': {
      // Per-host reachability; last ping wins (same legacy pattern as
      // `homeassistantOn`: one global bool shared by all buttons).
      if (typeof r.reachable === 'boolean') return { netHostReachable: r.reachable };
      return null;
    }
    case 'push-to-talk.mute':
    case 'push-to-talk.talk': {
      // Both phases return the applied `muted`; momentary talk start/stop
      // each publish their own phase.
      if (typeof r.muted === 'boolean') return { pttMuted: r.muted };
      return null;
    }
    case 'display.brightness':
    case 'display.get-brightness': {
      // Real level when the OS exposes it (get-brightness real read, or the
      // just-applied level from the set path). Simulated example values
      // (tool missing) are never stored as real state.
      if ((r as any)?.simulated === true) return null
      const level = pickVolume((r as any)?.level ?? (p as any)?.level);
      if (level != null) return { displayBrightness: level };
      return null;
    }
    case 'homeassistant.entity':
    case 'homeassistant.light':
    case 'homeassistant.switch': {
      // `discreteState` ('on'/'off') after acting; `read` brings `rawState`.
      const d = typeof r.discreteState === 'string' ? r.discreteState.trim().toLowerCase() : '';
      const raw = typeof r.rawState === 'string' ? r.rawState.trim().toLowerCase() : '';
      // Fallback: full HA state object (`state.state`). Covers
      // cover (`open`/`closed`) and climate (hvac mode), which skip on/off.
      const full = r.state != null && typeof r.state === 'object'
        ? String((r.state as any).state ?? '')
        : typeof r.state === 'string' ? r.state : '';
      const s = full.trim().toLowerCase();
      let v: boolean | null = null;
      if (d === 'on' || raw === 'on') v = true;
      else if (d === 'off' || raw === 'off') v = false;
      else if (s === 'on' || s === 'open' || s === 'opening') v = true;
      else if (s === 'off' || s === 'closed' || s === 'closing') v = false;
      else {
        const domain = String(p?.entityId ?? '').split('.')[0]?.trim().toLowerCase() ?? '';
        if (domain === 'climate' && s && s !== 'unavailable' && s !== 'unknown') {
          // `heat`, `cool`, `auto`, `fan_only`, `dry`… ⇒ active.
          v = true;
        }
      }
      if (v == null) return null;
      // Legacy global (compat: written by the last entity) + per-entity
      // (what new presets use: each button follows its own).
      const perEntity = haVarNameFor((p as any)?.entityId);
      if (perEntity && perEntity !== 'homeassistantOn') {
        return { homeassistantOn: v, [perEntity]: v };
      }
      return { homeassistantOn: v };
    }
    default:
      return null;
  }
}

function asBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function pickVolume(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/**
 * Publish the variables exposed by a successful execution into the store.
 * Best-effort: never throws (a failure here must not break the action).
 * `storeLike` is the subset used ({ get, set }) so tests run without a DB.
 */
export async function applyExposedResult(
  storeLike: {
    get: (name: string, scope?: string, scopeId?: string) => { value?: unknown } | null;
    set: (name: string, value: unknown, opts?: { type?: string; source?: string }) => unknown | Promise<unknown>;
  },
  actionType: string,
  result: unknown,
  params: unknown,
): Promise<void> {
  try {
    if (!EXPOSED_ACTION_VARS[String(actionType ?? '')]) return;
    const values = extractExposedValues(
      actionType,
      result,
      params,
      (name) => {
        try {
          return storeLike.get(name, 'global', '')?.value;
        } catch {
          return undefined;
        }
      },
    );
    if (!values) return;
    // An invalid name must not block the rest
    // (e.g. the legacy global even when a per-entity derived one fails).
    const decls = EXPOSED_ACTION_VARS[String(actionType ?? '')] ?? [];
    const typeOf = (name: string): string => decls.find((d) => d.name === name)?.type ?? 'bool';
    for (const [name, value] of Object.entries(values)) {
      try {
        await storeLike.set(name, value, { type: typeOf(name), source: `action:${actionType}` });
      } catch { /* best-effort per variable */ }
    }
  } catch {
    /* best-effort: the action already succeeded */
  }
}
