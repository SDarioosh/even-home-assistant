// Turn a raw HA state (plus a few attributes) into the short label shown on the glasses.
export function normalizeEntityState(entityId: string, rawState: unknown, attributes?: Record<string, unknown>): string {
  const state = String(rawState ?? "unknown").toLowerCase();
  if (state === "unavailable") return "UNAVAILABLE";
  const domain = entityId.split(".")[0];
  if (domain === "climate") {
    const target = attributes?.temperature;
    const low = attributes?.target_temp_low;
    const high = attributes?.target_temp_high;
    const mode = state === "heat_cool" ? "HEAT/COOL" : state.toUpperCase().replace(/_/g, " ");
    // The room temperature goes after the target, so "HEAT 21° (20.5°)" reads as set vs. now.
    const current = attributes?.current_temperature;
    const now = typeof current === "number" && state !== "off" ? ` (${formatNumber(current)}°)` : "";
    if (typeof target === "number") return `${mode} ${formatNumber(target)}°${now}`;
    if (typeof low === "number" && typeof high === "number") return `${mode} ${formatNumber(low)}-${formatNumber(high)}°${now}`;
    return `${mode}${now}`;
  }
  if (domain === "light" && state === "on") {
    // HA reports brightness as 0-255; dimmable lights show it as a percentage.
    const brightness = attributes?.brightness;
    if (typeof brightness === "number" && brightness > 0) return `ON ${Math.max(1, Math.round((brightness / 255) * 100))}%`;
  }
  if (domain === "cover") {
    const pos = attributes?.current_position;
    if (state === "open" && typeof pos === "number" && pos > 0 && pos < 100) return `OPEN ${pos}%`;
  }
  return state.toUpperCase().replace(/_/g, " ");
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

// "ON 70%" (a dimmed light) still counts as on.
export function isOnLabel(label: string): boolean {
  return label === "ON" || label.startsWith("ON ");
}
