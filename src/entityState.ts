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
    if (typeof target === "number") return `${mode} ${formatNumber(target)}°`;
    if (typeof low === "number" && typeof high === "number") return `${mode} ${formatNumber(low)}-${formatNumber(high)}°`;
    return mode;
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
