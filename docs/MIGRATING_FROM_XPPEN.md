# Migrating from XP-Pen's Vendor Driver (`XPPenTablet.app`)

`archipelago-ext-macropad` replaces XP-Pen's proprietary driver completely—communicating directly with the XP-Pen ACK05 (`0x28BD:0x0202`) over its USB wireless dongle, wired USB-C, or direct Bluetooth LE without any vendor daemon, LaunchAgent, or telemetry.

## Clean Removal Checklist (macOS)

Before using Archipelago MacroPad with your ACK05, quit and remove the vendor driver so it does not compete for exclusive vendor HID interface `0xFF0A` claims:

1. **Quit the vendor app & helper processes:**
   ```bash
   pkill -x XPPenTablet || true
   pkill -f "com.ugee" || true
   ```
2. **Unload and remove vendor LaunchAgents / LaunchDaemons (if present):**
   ```bash
   launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/com.ugee.* 2>/dev/null || true
   sudo launchctl bootout system /Library/LaunchAgents/com.ugee.* 2>/dev/null || true
   rm -f ~/Library/LaunchAgents/com.ugee.*
   sudo rm -f /Library/LaunchAgents/com.ugee.* /Library/LaunchDaemons/com.ugee.*
   ```
3. **Remove the application bundle and legacy preferences:**
   ```bash
   sudo rm -rf /Applications/XPPen
   rm -f ~/Library/Preferences/com.ugee.Pentablet2.0.plist
   rm -rf ~/Library/Application\ Support/XPPen
   ```
4. **Revoke obsolete Accessibility / Input Monitoring grants:**
   Open **System Settings → Privacy & Security → Accessibility** and **Input Monitoring**, and remove `XPPenTablet` / `PenTablet`. Only **Archipelago** needs these host permissions.

## Direct Bluetooth LE (No Dongle Needed)

1. Unplug the XP-Pen USB wireless receiver.
2. Hold the ACK05 **Dial Center (`K11`)** button for ~6 seconds until the status LED blinks rapidly.
3. Open **Archipelago → Extensions → MacroPad → Run Setup Wizard → Scan Bluetooth LE** (or pair `"Shortcut Remote"` in macOS/Windows Bluetooth settings).
