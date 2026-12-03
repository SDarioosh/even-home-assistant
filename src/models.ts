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
  domains?: EntityDomain[];
};

// "Lamp" is kept as the name for any controllable entity to avoid churn in the original code.
export type Lamp = {
  id: string;
  label: string;
  pathPrefix: string;
  domain: EntityDomain;
  initialState?: string;
};

export type Room = {
  id: string;
  label: string;
  lamps: Lamp[];
};

export type MenuLevel = "rooms" | "lamps" | "commands";

export const ENTITY_COMMANDS: LampCommand[] = [
  { id: "on", label: "Turn on", service: "turn_on", optimisticState: "ON", domains: ON_OFF_DOMAINS },
  { id: "off", label: "Turn off", service: "turn_off", optimisticState: "OFF", domains: ON_OFF_DOMAINS },
  { id: "toggle", label: "Toggle", service: "toggle", domains: ON_OFF_DOMAINS },
  { id: "brighter", label: "Brighter", service: "turn_on", brightnessStepPct: 20, optimisticState: "ON", domains: ["light"] },
  { id: "dimmer", label: "Dimmer", service: "turn_on", brightnessStepPct: -20, domains: ["light"] },
  { id: "fan_faster", label: "Faster", service: "increase_speed", domains: ["fan"] },
  { id: "fan_slower", label: "Slower", service: "decrease_speed", domains: ["fan"] },
  { id: "cover_open", label: "Open", service: "open_cover", domains: ["cover"] },
  { id: "cover_close", label: "Close", service: "close_cover", domains: ["cover"] },
  { id: "cover_stop", label: "Stop", service: "stop_cover", domains: ["cover"] },
  { id: "lock", label: "Lock", service: "lock", optimisticState: "LOCKED", domains: ["lock"] },
  { id: "unlock", label: "Unlock", service: "unlock", optimisticState: "UNLOCKED", confirm: true, domains: ["lock"] },
  { id: "climate_warmer", label: "Warmer +1", service: "set_temperature", temperatureStep: 1, domains: ["climate"] },
  { id: "climate_cooler", label: "Cooler -1", service: "set_temperature", temperatureStep: -1, domains: ["climate"] },
  { id: "climate_heat", label: "Heat", service: "set_hvac_mode", data: { hvac_mode: "heat" }, domains: ["climate"] },
  { id: "climate_cool", label: "Cool", service: "set_hvac_mode", data: { hvac_mode: "cool" }, domains: ["climate"] },
  { id: "climate_auto", label: "Auto", service: "set_hvac_mode", data: { hvac_mode: "auto" }, domains: ["climate"] },
  { id: "climate_off", label: "Off", service: "set_hvac_mode", data: { hvac_mode: "off" }, domains: ["climate"] },
  { id: "media_play_pause", label: "Play/Pause", service: "media_play_pause", domains: ["media_player"] },
  { id: "media_next", label: "Next track", service: "media_next_track", domains: ["media_player"] },
  { id: "media_volume_up", label: "Volume up", service: "volume_up", domains: ["media_player"] },
  { id: "media_volume_down", label: "Volume down", service: "volume_down", domains: ["media_player"] },
  { id: "media_off", label: "Turn off", service: "turn_off", domains: ["media_player"] },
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
