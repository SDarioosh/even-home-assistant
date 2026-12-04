import { normalizeEntityState } from "./entityState";
import { describeHttpError } from "./errors";
import type { EntityDomain, Lamp, LampCommand, Room } from "./models";

const HA_MDNS_CANDIDATES = [
  "http://homeassistant.local:8123",
  "http://homeassistant:8123",
];

async function checkHaUrl(baseUrl: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/api/`, { method: "GET", signal: controller.signal });
    clearTimeout(timer);
    // 200 = API running (no auth required), 401 = auth required but HA is there
    if (response.ok || response.status === 401) return baseUrl;
    return null;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function getLocalSubnet(): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const pc = new RTCPeerConnection({ iceServers: [] });
      pc.createDataChannel("");
      void pc.createOffer().then((offer) => pc.setLocalDescription(offer));
      const timer = setTimeout(() => { pc.close(); resolve(null); }, 2000);
      pc.onicecandidate = (event) => {
        if (!event.candidate) return;
        const match = /(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}/.exec(event.candidate.candidate);
        if (match) {
          clearTimeout(timer);
          pc.close();
          resolve(match[1]);
        }
      };
    } catch {
      resolve(null);
    }
  });
}

async function scanSubnetForHa(subnet: string, timeoutMs: number): Promise<string | null> {
  const checks: Promise<string | null>[] = [];
  for (let i = 1; i <= 254; i++) {
    checks.push(checkHaUrl(`http://${subnet}.${i}:8123`, timeoutMs));
  }
  const results = await Promise.all(checks);
  return results.find((r) => r !== null) ?? null;
}

// Common home network subnets in priority order (FritzBox default first)
const FALLBACK_SUBNETS = [
  "192.168.178",
  "192.168.1",
  "192.168.0",
  "192.168.2",
  "10.0.0",
  "10.0.1",
];

export async function discoverHomeAssistant(isLocalDev: boolean, onLog?: (msg: string) => void): Promise<string | null> {
  const log = (msg: string) => onLog?.(msg);

  // In dev mode: delegate to Vite server-side endpoint (bypasses Chrome Private Network Access)
  if (isLocalDev) {
    log("Discovery: server-side scan via Vite...");
    try {
      const res = await fetch("/api/ha-discover");
      if (res.ok) {
        const data = (await res.json()) as { url?: string };
        if (data.url) { log(`Discovery: found at ${data.url}`); return data.url; }
      }
    } catch {
      // fall through to client-side scan
    }
    log("Discovery: no HA instance found");
    return null;
  }

  // In packaged mode: client-side scan (no CORS restrictions in native webview)
  log(`Discovery: trying mDNS (${HA_MDNS_CANDIDATES.join(", ")})`);
  const mdnsResult = await Promise.all(HA_MDNS_CANDIDATES.map((url) => checkHaUrl(url, 2000)));
  const mdnsFound = mdnsResult.find((r) => r !== null);
  if (mdnsFound) { log(`Discovery: found via mDNS: ${mdnsFound}`); return mdnsFound; }
  log("Discovery: mDNS not found, trying subnet scan...");

  const rtcSubnet = await getLocalSubnet();
  const subnets = rtcSubnet
    ? [rtcSubnet, ...FALLBACK_SUBNETS.filter((s) => s !== rtcSubnet)]
    : FALLBACK_SUBNETS;
  if (rtcSubnet) { log(`Discovery: WebRTC subnet: ${rtcSubnet}`); }
  else { log("Discovery: WebRTC unavailable, scanning common subnets..."); }

  for (const subnet of subnets) {
    log(`Discovery: scanning ${subnet}.1-254 ...`);
    const result = await scanSubnetForHa(subnet, 1000);
    if (result) { log(`Discovery: found at ${result}`); return result; }
  }

  log("Discovery: no HA instance found");
  return null;
}

const SCENES_GROUP_TOKEN = "__EVEN_SCENES_GROUP__";
const SCRIPTS_GROUP_TOKEN = "__EVEN_SCRIPTS_GROUP__";
const NO_AREA_TOKEN = "__EVEN_NO_AREA__";

export function haApiUrl(baseUrl: string, isLocalDev: boolean, path: string): string {
  if (isLocalDev) return `/ha${path}`;
  return `${baseUrl}${path}`;
}

type HaRequest = { method: "POST"; url: string; body: Record<string, unknown> };

// Remote access (Nabu Casa) can stall; never let a request hang the glasses UI.
export async function fetchWithTimeout(input: string, init: RequestInit = {}, timeoutMs = 8000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Accept what people paste: a dashboard link, a bare host, or a trailing slash. HA lives at the origin.
export function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return trimmed.replace(/\/+$/, "");
    return url.origin;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export function normalizeToken(value: string): string {
  return value.trim().replace(/^bearer\s+/i, "").trim();
}

function buildServiceBody(
  domain: EntityDomain,
  entityId: string | string[],
  cmd: LampCommand,
  extra?: Record<string, unknown>
): Record<string, unknown> {
  const body: Record<string, unknown> = { entity_id: entityId, ...(cmd.data ?? {}), ...(extra ?? {}) };
  if (domain === "light" && cmd.brightnessPct !== undefined) {
    body.brightness_pct = cmd.brightnessPct;
  } else if (domain === "light" && cmd.brightnessStepPct !== undefined) {
    body.brightness_step_pct = cmd.brightnessStepPct;
  }
  return body;
}

// Scenes and scripts only support "turn_on"; everything else calls the command's service on its own domain.
function serviceFor(domain: EntityDomain, cmd: LampCommand): string {
  return domain === "scene" || domain === "script" ? "turn_on" : cmd.service;
}

export function buildHaRequest(
  baseUrl: string,
  isLocalDev: boolean,
  lamp: Lamp,
  cmd: LampCommand,
  extra?: Record<string, unknown>
): HaRequest {
  return {
    method: "POST",
    url: haApiUrl(baseUrl, isLocalDev, `/api/services/${lamp.domain}/${serviceFor(lamp.domain, cmd)}`),
    body: buildServiceBody(lamp.domain, lamp.pathPrefix, cmd, extra),
  };
}

export function buildHaRequestForEntityIds(
  baseUrl: string,
  isLocalDev: boolean,
  domain: EntityDomain,
  entityIds: string[],
  cmd: LampCommand
): HaRequest {
  return {
    method: "POST",
    url: haApiUrl(baseUrl, isLocalDev, `/api/services/${domain}/${serviceFor(domain, cmd)}`),
    body: buildServiceBody(domain, entityIds, cmd),
  };
}

export async function fetchEntityState(
  baseUrl: string,
  token: string,
  isLocalDev: boolean,
  entityId: string
): Promise<{ state: string; attributes: Record<string, unknown> } | null> {
  if (!token) return null;
  const response = await fetchWithTimeout(haApiUrl(baseUrl, isLocalDev, `/api/states/${encodeURIComponent(entityId)}`), {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) return null;
  const payload = (await response.json()) as { state?: unknown; attributes?: unknown };
  const attributes =
    payload.attributes && typeof payload.attributes === "object" ? (payload.attributes as Record<string, unknown>) : {};
  return { state: String(payload.state ?? "unknown"), attributes };
}

export async function fetchLampState(
  baseUrl: string,
  token: string,
  isLocalDev: boolean,
  lamp: Lamp
): Promise<string | null> {
  // null when HA didn't answer: keep showing the last known state rather than "UNKNOWN".
  const result = await fetchEntityState(baseUrl, token, isLocalDev, lamp.pathPrefix);
  if (!result) return null;
  return normalizeEntityState(lamp.pathPrefix, result.state, result.attributes);
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((x): x is string => typeof x === "string");
}

function templateBlockForDomain(domain: EntityDomain, areaExpr: string): string {
  // Light groups (entities that wrap other lights) are skipped so a room does not list a light twice.
  const groupFilter = domain === "light" ? " and e.attributes.entity_id is not defined" : "";
  return `{% for e in states.${domain} if not is_hidden_entity(e.entity_id)${groupFilter} %}
{% set ns.items = ns.items + [ {
  "entity_id": e.entity_id,
  "name": e.name,
  "area": ${areaExpr},
  "state": e.state,
  "temperature": e.attributes.temperature if e.attributes.temperature is defined else none,
  "target_temp_low": e.attributes.target_temp_low if e.attributes.target_temp_low is defined else none,
  "target_temp_high": e.attributes.target_temp_high if e.attributes.target_temp_high is defined else none,
  "current_temperature": e.attributes.current_temperature if e.attributes.current_temperature is defined else none,
  "brightness": e.attributes.brightness if e.attributes.brightness is defined else none,
  "current_position": e.attributes.current_position if e.attributes.current_position is defined else none,
  "supported_features": e.attributes.supported_features if e.attributes.supported_features is defined else none,
  "hvac_modes": e.attributes.hvac_modes | list if e.attributes.hvac_modes is defined else none,
  "supported_color_modes": e.attributes.supported_color_modes | list if e.attributes.supported_color_modes is defined else none
} ] %}
{% endfor %}`;
}

export async function loadRoomsFromHomeAssistant(
  baseUrl: string,
  token: string,
  isLocalDev: boolean,
  options?: {
    domains?: EntityDomain[];
    includeScenes?: boolean;
    scenesGroupLabel?: string;
    scriptsGroupLabel?: string;
    noAreaLabel?: string;
  }
): Promise<Room[]> {
  const includeScenes = options?.includeScenes === true;
  const deviceDomains: EntityDomain[] = (options?.domains ?? ["light"]).filter((d) => d !== "scene" && d !== "script");
  const scenesGroupLabel = options?.scenesGroupLabel?.trim() || "Scenes";
  const scriptsGroupLabel = options?.scriptsGroupLabel?.trim() || "Scripts";
  const noAreaLabel = options?.noAreaLabel?.trim() || "No room";
  const areaExpr = `area_name(e.entity_id) if area_name(e.entity_id) else "${NO_AREA_TOKEN}"`;
  const blocks = deviceDomains.map((domain) => templateBlockForDomain(domain, areaExpr));
  if (includeScenes) {
    blocks.push(templateBlockForDomain("scene", `"${SCENES_GROUP_TOKEN}"`));
    blocks.push(templateBlockForDomain("script", `"${SCRIPTS_GROUP_TOKEN}"`));
  }

  const template = `
{% set ns = namespace(items=[]) %}
${blocks.join("\n")}
{{ ns.items | tojson }}
`.trim();

  const response = await fetchWithTimeout(haApiUrl(baseUrl, isLocalDev, "/api/template"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ template }),
  }, 20000);

  if (!response.ok) {
    throw new Error(`HA template API failed: ${await describeHttpError(response)}`);
  }

  const raw = (await response.text()).trim();
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("Unexpected template response");
  }

  type Bucket = { label: string; lamps: Lamp[]; group: "area" | "scenes" | "scripts" | "none" };
  const byArea = new Map<string, Bucket>();
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.entity_id !== "string" || typeof row.name !== "string") continue;
    const domain = row.entity_id.split(".")[0] as EntityDomain;
    if (!deviceDomains.includes(domain) && !(includeScenes && (domain === "scene" || domain === "script"))) continue;
    const areaRaw = typeof row.area === "string" && row.area.trim() ? row.area.trim() : NO_AREA_TOKEN;
    const group: Bucket["group"] =
      areaRaw === SCENES_GROUP_TOKEN ? "scenes" : areaRaw === SCRIPTS_GROUP_TOKEN ? "scripts" : areaRaw === NO_AREA_TOKEN ? "none" : "area";
    const roomLabel =
      group === "scenes" ? scenesGroupLabel : group === "scripts" ? scriptsGroupLabel : group === "none" ? noAreaLabel : areaRaw;
    const bucket = byArea.get(areaRaw) ?? { label: roomLabel, lamps: [], group };
    const label = row.name.trim() || row.entity_id;
    bucket.lamps.push({
      id: row.entity_id,
      label,
      pathPrefix: row.entity_id,
      domain,
      initialState: normalizeEntityState(row.entity_id, row.state, row),
      features: typeof row.supported_features === "number" ? row.supported_features : undefined,
      hvacModes: stringList(row.hvac_modes),
      colorModes: stringList(row.supported_color_modes),
    });
    byArea.set(areaRaw, bucket);
  }

  // Real rooms first (alphabetical), then "No room", then scenes and scripts.
  const groupOrder: Record<Bucket["group"], number> = { area: 0, none: 1, scenes: 2, scripts: 3 };
  return Array.from(byArea.values())
    .sort((a, b) => groupOrder[a.group] - groupOrder[b.group] || a.label.localeCompare(b.label, undefined, { numeric: true }))
    .map((bucket) => ({
      id:
        bucket.group === "scenes"
          ? "scenes_group"
          : bucket.group === "scripts"
            ? "scripts_group"
            : bucket.group === "none"
              ? "no_area"
              : `area:${bucket.label}`,
      label: bucket.label,
      lamps: bucket.lamps
        .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
        .filter((lamp) => lamp.pathPrefix.trim() !== ""),
    }))
    .filter((room) => room.lamps.length > 0);
}
