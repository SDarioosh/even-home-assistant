// Turn a raw HA state (plus a few attributes) into the short label shown on the glasses.
export function normalizeEntityState(entityId: string, rawState: unknown, attributes?: Record<string, unknown>): string {
  const state = String(rawState ?? "unknown").toLowerCase();
  if (state === "unavailable") return "UNAVAILABLE";
  const domain = entityId.split(".")[0];
  if (domain === "climate") {
    const target = attributes?.temperature;
    const mode = state.toUpperCase();
    return typeof target === "number" ? `${mode} ${formatNumber(target)}°` : mode;
  }
  if (domain === "cover") {
    const pos = attributes?.current_position;
    if (state === "open" && typeof pos === "number" && pos > 0 && pos < 100) return `OPEN ${pos}%`;
  }
  return state.toUpperCase();
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
