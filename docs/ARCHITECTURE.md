# Architecture — Archipelago MacroPad Extension

`archipelago-ext-macropad` is an out-of-process Rust extension built on `archipelago-sdk` (`v0.2.1`) for **macOS** and **Windows 11**. It separates hardware signal normalization, interactive control learning, user profile mapping, and native Archipelago SDUI rendering into clean, testable layers.

---

## 1. Generic Device & Physical Control Model

All supported hardware is represented through a single device-agnostic schema (`src/model/controls.rs`):

- **Transports (`TransportKind`)**: `UsbHid`, `UsbWirelessDongle`, `BluetoothLe`.
- **Physical Controls (`ControlKind`)**:
  - `Button`: discrete press/release inputs (standard keys, dial center buttons, LCD keys).
  - `RotaryEncoder`: signed relative or directional steps (CW/CCW ticks).
  - `TouchSurface`: capacitive tap, swipe, or slider strips.
- **Signal Signature (`RawSignalSignature`)**: binds a control to a `report_id`, `byte_offset`, `bitmask` (for bitfield buttons), `expected_value`, or signed delta behavior.
- **Normalized Events (`NormalizedInputEvent`)**: drivers and learned decoders emit `ButtonDown`, `ButtonUp`, `EncoderTick { delta }`, `TouchTap`, or `TouchSlide { delta }`, decoupling physical hardware from the mapping engine.
- **Telemetry (`DeviceTelemetry`)**: battery percentage, charging status, active transport, and firmware version.

---

## 2. Interactive Capture & Learning Harness ("Learn Mode")

Rather than hardcoding every macropad's report format up front, `LearningSession` (`src/learning/mod.rs`) provides a deterministic wizard and protocol diffing harness:

1. **Idle Baseline Capture (`record_baseline`)**: records 1+ idle HID/BLE frames to identify and mask static header bytes or noise.
2. **Guided One-by-One Prompting**: prompts the user for each expected control (e.g., `"Button K1"`, `"Dial Clockwise"`, `"Dial Center Press"`), or accepts open-ended `"Press next control"` discovery for unknown hardware.
3. **Deterministic Report Diffing (`diff_report`)**: compares incoming active frames against the baseline to extract:
   - Exact `report_id` and `byte_offset`
   - Exact changed `bitmask` (including multi-bit or multi-byte bitmasks)
   - Signed positive/negative delta behavior for rotary encoders and touch sliders
4. **Coverage & Gap Audit (`audit_coverage`)**: compares learned signals against a device blueprint (such as XP-Pen ACK05's 10 buttons + rotary encoder + dial center button) and reports any unverified, overlapping, or missing controls so zero inputs fall through the cracks.

---

## 3. Standardized Action & Mapping Engine

Normalized input events pass into `MacroPadConfig` (`src/model/actions.rs`):

- **Multi-Layer Key Banks**: unlimited layers (defaulting to `G1`–`G4`, matching ACK05's 4 banks), switchable via any bound control.
- **Switchable Dial Modes**: per-profile rotary/touch modes (`W1`–`W4`, e.g., Zoom, Vertical Scroll, Media Volume, Brush Size, Custom CW/CCW shortcuts), cycled via dial center press or button.
- **Dual-Function Bindings (`ControlBinding`)**: optional primary tap action + hold action (e.g., tap to toggle mode, hold for modifier).
- **Standardized Action Vocabulary (`ActionKind`)**:
  - `Shortcut` (key code + modifiers + repeat behavior)
  - `Macro` (ordered key/delay sequence)
  - `Mouse` (click, double-click, scroll)
  - `MediaControl` (play/pause, next/prev, volume, mute)
  - `SystemAction` (Mission Control, App Exposé, Launchpad, Show Desktop, Switch Monitor)
  - `LaunchApp`, `OpenUrl`
  - Meta actions: `SwitchLayer`, `SwitchDialMode`, `ToggleCheatSheet`, `Disabled`
- **Per-App Profiles**: automatic profile switching based on the active foreground application's bundle ID (macOS) or executable/app ID (Windows), plus portable JSON import/export.

---

## 4. Archipelago Surface Mapping

| Surface | Role in `archipelago-ext-macropad` | Design Rules Applied |
| --- | --- | --- |
| **Settings Pane** (`set_settings_pane`) | `extension_header` (`title: "Enable"` + collapsible `required_permissions`: `accessibility`, `input_monitoring`, `bluetooth`), Onboarding / Learn Mode wizard, Visual Pad & Key Mapper, Profiles, Import/Export, Diagnostics `log_viewer` | Single focal point per card, conditional progressive disclosure when disabled, hover `"i"` popovers |
| **Notch / Island Live Activity** (`set_live_activity`) | Transient feedback on Bank switch (`G1` → `G2`), Dial Mode switch (`W1` → `W2`), device connect/disconnect, or low battery | `4px`/`8px` spatial scale, single semantic visual hero, centered partial hover separator, hover timer suspension |
| **3-State Dock Widget** (`set_dock_widget`) | **At Rest**: active bank badge (`G1`); **Hover**: active profile + dial mode + battery; **Vertical Expanded**: interactive Key Preview cheat-sheet | Native Liquid Glass on macOS 26+, WinUI 3 Fluent on Windows 11 |

---

## 5. Cross-Platform Host Boundary (`archipelago-universal` vs `archipelago-ext-macropad`)

Per Archipelago's out-of-process security architecture:

- **This Repository (`archipelago-ext-macropad`)** owns device blueprints, Learn Mode protocol diffing, profile storage, layer/dial state machines, action resolution, and SDUI surface specs.
- **Host Bridges in `archipelago-universal`** (`SurfaceCore` on macOS, Rust/WinUI 3 host on Windows) own OS TCC permissions and hardware/input mediation:
  - Generic USB HID & BLE device streaming bridge (`HostHardwareDeviceBridge` on macOS via `IOHIDManager`/`CoreBluetooth`; Windows HID + `Windows.Devices.Bluetooth` in `crates/archipelago-core`)
  - Frontmost application observer (`host_frontmost_app_changed`)
  - Host-mediated keyboard/mouse/system input dispatch & media control (`HostInputDispatchBridge`, `HostMediaControlBridge`, `HostInputAndFocusBridge`)
  - Generic `interactive_key_map` SDUI v2 node (in `SurfaceContracts` / `SurfaceUI` / `crates/archipelago-sdk`) for rich visual device layout rendering
