export type EntityDomain =
  | "light"
  | "switch"
  | "fan"
  | "input_boolean"
  | "cover"
  | "lock"
  | "climate"
  | "media_player"
  | "scene"
  | "script";

// Domains the user can pick in settings. Scenes and scripts have their own toggle.
export const DEVICE_DOMAINS: EntityDomain[] = [
  "light",
  "switch",
  "fan",
  "input_boolean",
  "cover",
  "lock",
  "climate",
  "media_player",
];
export const DEFAULT_DEVICE_DOMAINS: EntityDomain[] = ["light", "switch", "fan", "cover", "lock", "climate", "media_player"];
export const ACTION_DOMAINS: EntityDomain[] = ["scene", "script"];
export const ALL_DOMAINS: EntityDomain[] = [...DEVICE_DOMAINS, ...ACTION_DOMAINS];

// Domains with a simple on/off state that "turn_on"/"turn_off"/"toggle" apply to.
export const ON_OFF_DOMAINS: EntityDomain[] = ["light", "switch", "fan", "input_boolean"];

export function isEntityDomain(value: unknown): value is EntityDomain {
  return typeof value === "string" && (ALL_DOMAINS as string[]).includes(value);
}

// Home Assistant supported_features bits (from each integration's EntityFeature enum).
const FAN_SET_SPEED = 1;
const COVER_OPEN = 1;
const COVER_CLOSE = 2;
const COVER_STOP = 8;
const CLIMATE_TARGET_TEMPS = 1 | 2; // TARGET_TEMPERATURE | TARGET_TEMPERATURE_RANGE
const MEDIA_PAUSE = 1;
const MEDIA_VOLUME_SET = 4;
const MEDIA_NEXT_TRACK = 32;
const MEDIA_TURN_OFF = 256;
const MEDIA_VOLUME_STEP = 1024;
const MEDIA_PLAY = 16384;

export type LampCommand = {
  id: string;
  label: string;
  // HA service name, called on the entity's own domain.
  service: string;
  brightnessPct?: number;
  brightnessStepPct?: number;
  // Relative change of a climate entity's target temperature, in its own unit.
  temperatureStep?: number;
  // Extra service data sent as-is.
  data?: Record<string, unknown>;
  // State to show immediately while HA confirms the change.
  optimisticState?: string;
  // Require a second click within a few seconds before sending (for actions like unlocking a door).
  confirm?: boolean;
  // HA supported_features bits; the command is shown only if the entity has at least one of them.
  requiresFeature?: number;
  // For climate mode commands: shown only if the entity lists this mode in hvac_modes.
  hvacMode?: string;
  // For brightness commands: hidden for on/off-only lights.
  requiresDimming?: boolean;
  domains?: EntityDomain[];
};

// "Lamp" is kept as the name for any controllable entity to avoid churn in the original code.
export type Lamp = {
  id: string;
  label: string;
  pathPrefix: string;
  domain: EntityDomain;
  initialState?: string;
  // Capabilities captured at import, used to hide commands the device can't do.
  features?: number;
  hvacModes?: string[];
  colorModes?: string[];
};

export type Room = {
  id: string;
  label: string;
  lamps: Lamp[];
};

export type MenuLevel =
  | "rooms"
  | "lamps"
  | "commands"
  // Music Assistant: its players, one player's controls, a library list, and players to move music from.
  | "music_players"
  | "music_player"
  | "music_library"
  | "music_transfer"
  | "music_group";

export const ENTITY_COMMANDS: LampCommand[] = [
  { id: "on", label: "Turn on", service: "turn_on", optimisticState: "ON", domains: ON_OFF_DOMAINS },
  { id: "off", label: "Turn off", service: "turn_off", optimisticState: "OFF", domains: ON_OFF_DOMAINS },
  { id: "toggle", label: "Toggle", service: "toggle", domains: ON_OFF_DOMAINS },
  { id: "brighter", label: "Brighter", service: "turn_on", brightnessStepPct: 20, optimisticState: "ON", requiresDimming: true, domains: ["light"] },
  { id: "dimmer", label: "Dimmer", service: "turn_on", brightnessStepPct: -20, requiresDimming: true, domains: ["light"] },
  { id: "fan_faster", label: "Faster", service: "increase_speed", requiresFeature: FAN_SET_SPEED, domains: ["fan"] },
  { id: "fan_slower", label: "Slower", service: "decrease_speed", requiresFeature: FAN_SET_SPEED, domains: ["fan"] },
  { id: "cover_open", label: "Open", service: "open_cover", requiresFeature: COVER_OPEN, domains: ["cover"] },
  { id: "cover_close", label: "Close", service: "close_cover", requiresFeature: COVER_CLOSE, domains: ["cover"] },
  { id: "cover_stop", label: "Stop", service: "stop_cover", requiresFeature: COVER_STOP, domains: ["cover"] },
  { id: "lock", label: "Lock", service: "lock", optimisticState: "LOCKED", domains: ["lock"] },
  { id: "unlock", label: "Unlock", service: "unlock", optimisticState: "UNLOCKED", confirm: true, domains: ["lock"] },
  { id: "climate_warmer", label: "Warmer +1", service: "set_temperature", temperatureStep: 1, requiresFeature: CLIMATE_TARGET_TEMPS, domains: ["climate"] },
  { id: "climate_cooler", label: "Cooler -1", service: "set_temperature", temperatureStep: -1, requiresFeature: CLIMATE_TARGET_TEMPS, domains: ["climate"] },
  { id: "climate_heat", label: "Heat", service: "set_hvac_mode", data: { hvac_mode: "heat" }, hvacMode: "heat", domains: ["climate"] },
  { id: "climate_cool", label: "Cool", service: "set_hvac_mode", data: { hvac_mode: "cool" }, hvacMode: "cool", domains: ["climate"] },
  { id: "climate_auto", label: "Auto", service: "set_hvac_mode", data: { hvac_mode: "auto" }, hvacMode: "auto", domains: ["climate"] },
  { id: "climate_heat_cool", label: "Heat/Cool", service: "set_hvac_mode", data: { hvac_mode: "heat_cool" }, hvacMode: "heat_cool", domains: ["climate"] },
  { id: "climate_off", label: "Off", service: "set_hvac_mode", data: { hvac_mode: "off" }, hvacMode: "off", domains: ["climate"] },
  { id: "media_play_pause", label: "Play/Pause", service: "media_play_pause", requiresFeature: MEDIA_PAUSE | MEDIA_PLAY, domains: ["media_player"] },
  { id: "media_next", label: "Next track", service: "media_next_track", requiresFeature: MEDIA_NEXT_TRACK, domains: ["media_player"] },
  { id: "media_volume_up", label: "Volume up", service: "volume_up", requiresFeature: MEDIA_VOLUME_SET | MEDIA_VOLUME_STEP, domains: ["media_player"] },
  { id: "media_volume_down", label: "Volume down", service: "volume_down", requiresFeature: MEDIA_VOLUME_SET | MEDIA_VOLUME_STEP, domains: ["media_player"] },
  { id: "media_off", label: "Turn off", service: "turn_off", requiresFeature: MEDIA_TURN_OFF, domains: ["media_player"] },
  { id: "scene_activate", label: "Activate scene", service: "turn_on", domains: ["scene"] },
  { id: "script_run", label: "Run script", service: "turn_on", domains: ["script"] },
];

// Room-wide actions stay limited to lights so a room action never flips unrelated switches.
export const ROOM_COMMANDS: LampCommand[] = [
  { id: "room_on", label: "Room: lights on", service: "turn_on", domains: ["light"] },
  { id: "room_off", label: "Room: lights off", service: "turn_off", domains: ["light"] },
  { id: "room_brighter", label: "Room: brighter", service: "turn_on", brightnessStepPct: 20, domains: ["light"] },
  { id: "room_dimmer", label: "Room: dimmer", service: "turn_on", brightnessStepPct: -20, domains: ["light"] },
];

// Hide commands the device doesn't support. Capabilities missing from older saved data mean "show everything".
export function isCommandSupported(lamp: Lamp, cmd: LampCommand): boolean {
  if (cmd.requiresFeature !== undefined && lamp.features !== undefined && (lamp.features & cmd.requiresFeature) === 0) {
    return false;
  }
  if (cmd.hvacMode && lamp.hvacModes && !lamp.hvacModes.includes(cmd.hvacMode)) return false;
  if (cmd.requiresDimming && lamp.colorModes && lamp.colorModes.every((mode) => mode === "onoff")) return false;
  return true;
}
