/**
 * Native Plugins Index
 * Exports all native plugins that come bundled with BunDeck
 */

import { MultimediaPlugin } from './multimedia.plugin'
import { ShellPlugin } from './shell.plugin'
import { HttpPlugin } from './http.plugin'
import { UtilityPlugin } from './utility.plugin'
import { HotkeyPlugin } from './hotkey.plugin'
import { TypeTextPlugin } from './type-text.plugin'
import { InputMacroPlugin } from './input-macro.plugin'
import { OpenAppPlugin } from './open-app.plugin'
import { PagePlugin } from './page.plugin'
import { BrowserPlugin } from './browser.plugin'
import { PCVitalsPlugin } from './pc-vitals.plugin'
import { ObsPlugin } from './obs.plugin'
import { HomeAssistantPlugin } from './homeassistant.plugin'
import { SpotifyPlugin } from './spotify.plugin'
import { AudioMixerPlugin } from './audio-mixer.plugin'
import { WindowManagerPlugin } from './window-manager.plugin'
import { MeetingsPlugin } from './meetings.plugin'
import { SlackPlugin } from './slack.plugin'
import { CalendarPlugin } from './calendar.plugin'
import { TimerPlugin } from './timer.plugin'
import { ClipboardPlugin } from './clipboard.plugin'
import { FlowControlPlugin } from './flow-control.plugin'
import { MultiactionPlugin } from './multiaction.plugin'
import { ProfileAutoPlugin } from './profile-auto.plugin'
import { DiscordPlugin } from './discord.plugin'
import { TwitchPlugin } from './twitch.plugin'
import { YoutubePlugin } from './youtube.plugin'
import { SoundboardPlugin } from './soundboard.plugin'
import { VoicemodPlugin } from './voicemod.plugin'
import { VoicemeeterPlugin } from './voicemeeter.plugin'
import { ShadowplayPlugin } from './shadowplay.plugin'
import { WebcamPlugin } from './webcam.plugin'
import { PhotoshopPlugin } from './photoshop.plugin'
import { PremierePlugin } from './premiere.plugin'
import { DavinciPlugin } from './davinci.plugin'
import { BlenderPlugin } from './blender.plugin'
import { MidiOscPlugin } from './midi-osc.plugin'
import { SteamPlugin } from './steam.plugin'
import { MinecraftPlugin } from './minecraft.plugin'
import { HueExtraPlugin } from './hue-extra.plugin'
import { WledPlugin } from './wled.plugin'
import { NanoleafPlugin } from './nanoleaf.plugin'
import { ShellyPlugin } from './shelly.plugin'
import { GoveePlugin } from './govee.plugin'
import { TuyaPlugin } from './tuya.plugin'
import { TapoPlugin } from './tapo.plugin'
import { WeatherPlugin } from './weather.plugin'
import { EmailPlugin } from './email.plugin'
import { NotifyPlugin } from './notify.plugin'
import { SystemPowerPlugin } from './system-power.plugin'
import { DisplayPlugin } from './display.plugin'
import { NetPlugin } from './net.plugin'
import { PushToTalkPlugin } from './push-to-talk.plugin'
import { VoicePlugin } from './voice.plugin'
import { PresenterPlugin } from './presenter.plugin'
import { OfficeCapturePlugin } from './office-capture.plugin'
import { StreamingExtraPlugin } from './streaming-extra.plugin'
import { KeylightPlugin } from './keylight.plugin'
import { MqttGenericPlugin } from './mqtt-generic.plugin'
import { DockerDevPlugin } from './docker-dev.plugin'
import { LaunchersExtraPlugin } from './launchers-extra.plugin'
import { AiQuickPlugin } from './ai-quick.plugin'
import { DiceShoutoutPlugin } from './dice-shoutout.plugin'
import { SimhubTelemetryPlugin } from './simhub-telemetry.plugin'
import { VtuberStudioPlugin } from './vtuber-studio.plugin'
import { GitDeckPlugin } from './git-deck.plugin'
import { VlcProPlugin } from './vlc-pro.plugin'
import { TelegramBotPlugin } from './telegram-bot.plugin'

export interface NativePlugin {
    getManifest(): any
    getActionHandlers(): Map<string, any>
    dispose(): void
}

/**
 * Get all native plugins
 */
export function getNativePlugins(): NativePlugin[] {
    return [
        // Plugins are loaded by ActionRunner
    ]
}

/**
 * Manifiestos de los plugins nativos sin instanciar el ActionRunner
 * (útil como fallback cuando la DB aún no tiene el registro).
 */
export function getNativeManifests(): any[] {
  const noop: any = { log: () => {}, getSetting: () => null, setSetting: () => {}, deleteSetting: () => {} };
  return [
    new MultimediaPlugin(noop),
    new ShellPlugin(noop),
    new HttpPlugin(noop),
    new UtilityPlugin(noop),
    new HotkeyPlugin(noop),
    new TypeTextPlugin(noop),
    new InputMacroPlugin(noop),
    new OpenAppPlugin(noop),
    new PagePlugin(noop),
    new BrowserPlugin(noop),
    new PCVitalsPlugin(noop),
    new ObsPlugin(noop),
    new HomeAssistantPlugin(noop),
    new SpotifyPlugin(noop),
    new AudioMixerPlugin(noop),
    new WindowManagerPlugin(noop),
    new MeetingsPlugin(noop),
    new SlackPlugin(noop),
    new CalendarPlugin(noop),
    new TimerPlugin(noop),
    new ClipboardPlugin(noop),
    new FlowControlPlugin(noop),
    new MultiactionPlugin(noop),
    new ProfileAutoPlugin(noop),
    new DiscordPlugin(noop),
    new TwitchPlugin(noop),
    new YoutubePlugin(noop),
    new SoundboardPlugin(noop),
    new VoicemodPlugin(noop),
    new VoicemeeterPlugin(noop),
    new ShadowplayPlugin(noop),
    new WebcamPlugin(noop),
    new PhotoshopPlugin(noop),
    new PremierePlugin(noop),
    new DavinciPlugin(noop),
    new BlenderPlugin(noop),
    new MidiOscPlugin(noop),
    new SteamPlugin(noop),
    new MinecraftPlugin(noop),
    new HueExtraPlugin(noop),
    new WledPlugin(noop),
    new NanoleafPlugin(noop),
    new ShellyPlugin(noop),
    new GoveePlugin(noop),
    new TuyaPlugin(noop),
    new TapoPlugin(noop),
    new WeatherPlugin(noop),
    new EmailPlugin(noop),
    new NotifyPlugin(noop),
    new SystemPowerPlugin(noop),
    new DisplayPlugin(noop),
    new NetPlugin(noop),
    new PushToTalkPlugin(noop),
    new VoicePlugin(noop),
    new PresenterPlugin(noop),
    new OfficeCapturePlugin(noop),
    new StreamingExtraPlugin(noop),
    new KeylightPlugin(noop),
    new MqttGenericPlugin(noop),
    new DockerDevPlugin(noop),
    new LaunchersExtraPlugin(noop),
    new AiQuickPlugin(noop),
    new DiceShoutoutPlugin(noop),
    new SimhubTelemetryPlugin(noop),
    new VtuberStudioPlugin(noop),
    new GitDeckPlugin(noop),
    new VlcProPlugin(noop),
    new TelegramBotPlugin(noop),
  ].map((p) => {
    try { return p.getManifest(); } catch { return null; }
  }).filter(Boolean);
}

/**
 * Create a native plugin instance with context
 */
export function createNativePlugin(pluginClass: any, context: any): NativePlugin {
    return new pluginClass(context)
}

// Export plugin classes
export {
    MultimediaPlugin,
    ShellPlugin,
    HttpPlugin,
    UtilityPlugin,
    HotkeyPlugin,
    TypeTextPlugin,
    InputMacroPlugin,
    OpenAppPlugin,
    PagePlugin,
    BrowserPlugin,
    PCVitalsPlugin,
    ObsPlugin,
    HomeAssistantPlugin,
    SpotifyPlugin,
    AudioMixerPlugin,
    WindowManagerPlugin,
    MeetingsPlugin,
    SlackPlugin,
    CalendarPlugin,
    TimerPlugin,
    ClipboardPlugin,
    FlowControlPlugin,
    MultiactionPlugin,
    ProfileAutoPlugin,
    DiscordPlugin,
    TwitchPlugin,
    YoutubePlugin,
    SoundboardPlugin,
    VoicemodPlugin,
    VoicemeeterPlugin,
    ShadowplayPlugin,
    WebcamPlugin,
    PhotoshopPlugin,
    PremierePlugin,
    DavinciPlugin,
    BlenderPlugin,
    MidiOscPlugin,
    SteamPlugin,
    MinecraftPlugin,
    HueExtraPlugin,
    WledPlugin,
    NanoleafPlugin,
    ShellyPlugin,
    GoveePlugin,
    TuyaPlugin,
    TapoPlugin,
    WeatherPlugin,
    EmailPlugin,
    NotifyPlugin,
    SystemPowerPlugin,
    DisplayPlugin,
    NetPlugin,
    PushToTalkPlugin,
    VoicePlugin,
    PresenterPlugin,
    OfficeCapturePlugin,
    StreamingExtraPlugin,
    KeylightPlugin,
    MqttGenericPlugin,
    DockerDevPlugin,
    LaunchersExtraPlugin,
    AiQuickPlugin,
    DiceShoutoutPlugin,
    SimhubTelemetryPlugin,
    VtuberStudioPlugin,
    GitDeckPlugin,
    VlcProPlugin,
    TelegramBotPlugin
}