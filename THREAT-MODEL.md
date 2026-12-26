# MacroPad Extension — Threat Model

## 1. System Overview & Architecture
Out-of-process Rust hardware controller extension managing HID/BLE macro pads (ACK05, Stream Deck, Virtual Pads), profile storage, action mapping, and SDUI v2 keymap overlays.

## 2. Trust Boundaries
1. **Stdio IPC & Host Action Intents Boundary**: Framed JSON IPC from Archipelago host.
2. **HID / BLE Transport Boundary**: Untrusted binary reports from attached peripherals.
3. **Profile Storage & Folder Actions**: Persistent JSON profiles (`ExtensionStorage`) and user-triggered actions.

## 3. High-Value Assets
- Device profiles, key bindings, and local host control triggers.

## 4. Security Invariants
- Bounded parsing on all HID/BLE frames and imported profiles; zero `.unwrap()` panics on malformed bytes.
- Never allow raw unvalidated shell strings from profile imports or keymap payloads.

## 5. Code-Mapped Entry Points
- **Extension Entrypoint & Runtime**:
  - `src/{main.rs,lib.rs,runtime.rs,storage.rs,extension.rs}`
  - `src/{extension_folder_actions.rs,extension_hardware.rs,extension_overlay.rs,extension_profile_actions.rs,extension_render.rs,extension_ui_actions.rs,extension_virtual_pads.rs}`
- **Device Drivers, Transports & Action Engine**:
  - `src/devices/{mod.rs,ack05.rs,driver.rs,streamdeck.rs,streamdeck_render.rs,virtual_pad.rs}`
  - `src/transport/{mod.rs,manager.rs}`
  - `src/engine/{mod.rs,mapper.rs}`
- **Models & UI Builders**:
  - `src/model/{mod.rs,actions.rs,controls.rs,dock_widgets.rs,normalizer.rs,presets.rs}`
  - `src/ui/{mod.rs,builders.rs,editor.rs,inspector.rs,keymap.rs,keymap_overlay.rs,onboarding.rs,profile_layout.rs,settings.rs,surfaces.rs}`

## 6. Top Abuse Paths
1. **Malformed HID/BLE input report**: Bounded decoders drop invalid packets without crashing.
2. **Tampered profile JSON**: Normalizer rejects invalid action descriptors fail-closed.
