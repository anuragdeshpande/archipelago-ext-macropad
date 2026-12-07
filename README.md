# Archipelago MacroPad Extension (`archipelago-ext-macropad`)

A cross-platform, open-source (**AGPL-3.0-or-later**) [Archipelago](https://github.com/anuragdeshpande/archipelago-universal) extension for controlling **Bluetooth LE** and **USB HID** macropads, shortcut remotes, and programmable keypads—with zero vendor telemetry, zero opaque background daemons, and native Archipelago surfaces on **macOS** and **Windows 11**.

## Key Goals

1. **Generic Control Model From the Ground Up**: Every macropad is modeled using universal physical primitives—`Button`, `RotaryEncoder`, and `TouchSurface`—alongside transport metadata (`UsbHid`, `UsbWirelessDongle`, `BluetoothLe`) and optional device telemetry (battery, charging state).
2. **Interactive "Learn Mode" Capture Harness**: Connect any unknown or partially known BLE/USB HID macropad, record idle noise, press each physical control one by one, and let the harness diff raw HID/BLE reports to infer exact report IDs, byte offsets, bitmasks, and encoder deltas—and audit known blueprints for any missing/unverified controls (gaps).
3. **Standardized Action & Mapping Interface**: Multi-layer key banks (`G1`–`G4`+), switchable dial modes (`W1`–`W4`+), dual-function tap/hold bindings, per-app auto-switching profiles, and portable JSON import/export.
4. **First-Class Device Blueprints**:
   - **XP-Pen ACK05 Shortcut Remote** (`0x28BD:0x0202`): 10 buttons (`K1`–`K10`), 1 rotary dial (`D1`), 1 integrated dial center button (`K11`), over USB dongle, USB-C wired, or direct Bluetooth LE.
   - **Elgato Stream Deck MK.2 & Family** (`0x0FD9:0x0080`+): 15-key matrix (`K1`–`K15`) + LCD key rendering & brightness.
   - **Any Custom / Learnable HID or BLE Macropad**.
5. **Native Archipelago Surfaces**:
   - **SDUI v2 Settings & Guided Onboarding**: Enable header + collapsible permissions (`accessibility`, `input_monitoring`, `bluetooth`), interactive Learn Mode wizard, visual pad editor, and live diagnostics.
   - **Notch / Island Live Activities**: Transient feedback when switching banks, dial modes, or device connection/battery state.
   - **3-State Dock Widget**: Glanceable layer/battery badge, hover summary pill, and expanded Key Preview cheat-sheet.

## Build & Test

Requires Rust (stable) with access to the Archipelago Cargo sparse registry configured in `.cargo/config.toml`.

```bash
cargo test --verbose
cargo build --release
```

## License & Trademarks

Licensed under the **GNU Affero General Public License v3.0 or later** (`AGPL-3.0-or-later`). See [LICENSE](LICENSE).

**Trademarks & Clean-Room Notice**: Product names and hardware identifiers (including XP-Pen ACK05 and Elgato Stream Deck) are trademarks of their respective owners and are used strictly in a nominative sense to identify compatible hardware. This project is an independent, clean-room implementation and is not affiliated with or endorsed by any hardware vendor.
