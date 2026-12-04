// Music Assistant through Home Assistant's own music_assistant integration: the glasses never talk to
// Music Assistant directly. Players are media_player entities of that integration; the library and
// play calls are its actions (get_library needs the integration's config_entry_id).
import { describeHttpError } from "./errors";
import { fetchWithTimeout, haApiUrl } from "./haApi";

export type MusicPlayer = {
  entityId: string;
  name: string;
  area: string;
  entry: string;
  // State when the players were loaded, for the Music row; the player screens read it fresh.
  state?: string;
};

export type MusicKind = "playlist" | "album" | "artist" | "radio" | "track" | "podcast" | "audiobook";

export type MusicItem = {
  uri: string;
  kind: MusicKind;
  name: string;
  subtitle: string;
};

// What the player screen browses. Favorites ask several kinds and list them in this order;
// "recent" is tracks ordered by last played.
export type LibraryView = { id: string; kinds: MusicKind[]; orderBy: string; favorite?: boolean };

export const LIBRARY_VIEWS: LibraryView[] = [
  { id: "favorites", kinds: ["playlist", "album", "radio", "artist", "track"], orderBy: "sort_name", favorite: true },
  { id: "playlists", kinds: ["playlist"], orderBy: "sort_name" },
  { id: "albums", kinds: ["album"], orderBy: "sort_name" },
  { id: "artists", kinds: ["artist"], orderBy: "sort_name" },
  { id: "radio", kinds: ["radio"], orderBy: "sort_name" },
  { id: "recent", kinds: ["track"], orderBy: "last_played_desc" },
];

// The list shows at most this many items (a few pages on the glasses).
export const LIBRARY_LIMIT = 54;

const KINDS: MusicKind[] = ["playlist", "album", "artist", "radio", "track", "podcast", "audiobook"];

// Every Music Assistant media player with its area and config entry. TVs that Music Assistant
// also exposes are left out: they have their own controls in the room lists.
// Fixed text, never user input.
export const MUSIC_PLAYERS_TEMPLATE = `{% set ns = namespace(items=[]) %}
{% for e in integration_entities('music_assistant') if e.startswith('media_player.') and not is_hidden_entity(e) and state_attr(e, 'device_class') != 'tv' %}
{% set ns.items = ns.items + [ {
  "entity_id": e,
  "name": state_attr(e, 'friendly_name') or e,
  "area": area_name(e) or "",
  "entry": config_entry_id(e) or "",
  "state": states(e)
} ] %}
{% endfor %}
{{ ns.items | tojson }}`;

export function parseMusicPlayers(text: string): MusicPlayer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    throw new Error("Unexpected answer to the Music Assistant template");
  }
  if (!Array.isArray(parsed)) return [];
  const players: MusicPlayer[] = [];
  for (const row of parsed) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const entityId = typeof o.entity_id === "string" ? o.entity_id : "";
    if (!entityId.startsWith("media_player.")) continue;
    const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : entityId.slice("media_player.".length);
    players.push({
      entityId,
      name,
      area: typeof o.area === "string" ? o.area : "",
      entry: typeof o.entry === "string" ? o.entry : "",
      state: typeof o.state === "string" ? o.state : undefined,
    });
  }
  players.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return players;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseMusicItem(value: unknown): MusicItem | null {
  if (!value || typeof value !== "object") return null;
  const o = value as Record<string, unknown>;
  const uri = str(o.uri);
  const kind = str(o.media_type) as MusicKind;
  if (!uri || !KINDS.includes(kind)) return null;
  const artists = Array.isArray(o.artists)
    ? o.artists.map((a) => (a && typeof a === "object" ? str((a as Record<string, unknown>).name) : "")).filter(Boolean)
    : [];
  const version = str(o.version);
  const baseName = str(o.name) || uri;
  const name = version ? `${baseName} (${version})` : baseName;
  const subtitle = kind === "artist" || kind === "radio" ? "" : artists.join(", ") || str(o.owner);
  return { uri, kind, name, subtitle };
}

// get_library answers { items: [...], limit, offset, ... }.
export function parseLibrary(response: unknown): MusicItem[] {
  const items = response && typeof response === "object" ? (response as Record<string, unknown>).items : undefined;
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: MusicItem[] = [];
  for (const raw of items) {
    const item = parseMusicItem(raw);
    if (!item || seen.has(item.uri)) continue;
    seen.add(item.uri);
    out.push(item);
  }
  return out;
}

export function musicItemLabel(item: MusicItem): string {
  return item.subtitle ? `${item.name} - ${item.subtitle}` : item.name;
}

// "▶ Title - Artist", "Ⅱ Title", or the plain state when nothing is loaded.
export function nowPlayingLabel(state: string, attributes: Record<string, unknown>): string {
  const title = str(attributes.media_title);
  const artist = str(attributes.media_artist) || str(attributes.media_album_artist);
  const lower = state.toLowerCase();
  if (lower === "unavailable") return "UNAVAILABLE";
  if (!title) return lower === "playing" ? "PLAYING" : lower === "paused" ? "PAUSED" : lower.toUpperCase().replace(/_/g, " ");
  const marker = lower === "playing" || lower === "buffering" ? "▶" : lower === "paused" ? "II" : "■";
  return `${marker} ${artist ? `${title} - ${artist}` : title}`;
}

// Volume as a whole percentage, or undefined when the player doesn't report one.
export function volumePercent(attributes: Record<string, unknown>): number | undefined {
  const v = attributes.volume_level;
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) : undefined;
}

// A relative volume change: volume_set from the current level, clamped to 0..1.
export function volumeStepData(attributes: Record<string, unknown>, step: number): { volume_level: number } | undefined {
  const v = attributes.volume_level;
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  const next = Math.min(1, Math.max(0, Math.round((v + step) * 100) / 100));
  return { volume_level: next };
}

type Conn = { baseUrl: string; token: string; isLocalDev: boolean };

export async function loadMusicPlayers(conn: Conn): Promise<MusicPlayer[]> {
  const response = await fetchWithTimeout(
    haApiUrl(conn.baseUrl, conn.isLocalDev, "/api/template"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${conn.token}` },
      body: JSON.stringify({ template: MUSIC_PLAYERS_TEMPLATE }),
    },
    20000
  );
  if (!response.ok) throw new Error(await describeHttpError(response));
  return parseMusicPlayers(await response.text());
}

// Calls an action; with returnResponse, gives back its service_response.
export async function callAction(
  conn: Conn,
  domain: string,
  service: string,
  data: Record<string, unknown>,
  returnResponse = false,
  timeoutMs = 10000
): Promise<unknown> {
  const path = `/api/services/${domain}/${service}${returnResponse ? "?return_response" : ""}`;
  const response = await fetchWithTimeout(
    haApiUrl(conn.baseUrl, conn.isLocalDev, path),
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${conn.token}` },
      body: JSON.stringify(data),
    },
    timeoutMs
  );
  if (!response.ok) throw new Error(await describeHttpError(response));
  if (!returnResponse) return null;
  const payload = (await response.json()) as Record<string, unknown>;
  return payload?.service_response ?? null;
}

export function libraryRequest(entry: string, view: LibraryView, kind: MusicKind): Record<string, unknown> {
  const data: Record<string, unknown> = {
    config_entry_id: entry,
    media_type: kind,
    order_by: view.orderBy,
    limit: Math.max(10, Math.floor(LIBRARY_LIMIT / view.kinds.length)),
    offset: 0,
  };
  // Music Assistant reads favorite: false as "only items that are not favorites", so send it only when true.
  if (view.favorite) data.favorite = true;
  return data;
}

export async function fetchLibrary(conn: Conn, entry: string, view: LibraryView): Promise<MusicItem[]> {
  // Favorites ask several kinds at once; one kind failing (an older Music Assistant without
  // audiobooks, say) shouldn't hide the rest. Only when every kind fails is it an error.
  const results = await Promise.allSettled(
    view.kinds.map((kind) => callAction(conn, "music_assistant", "get_library", libraryRequest(entry, view, kind), true, 20000))
  );
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed && results.every((r) => r.status === "rejected")) throw failed.reason;
  const seen = new Set<string>();
  return results
    .flatMap((r) => (r.status === "fulfilled" ? parseLibrary(r.value) : []))
    .filter((item) => !seen.has(item.uri) && seen.add(item.uri) !== undefined)
    .slice(0, LIBRARY_LIMIT);
}

// MediaPlayerEntityFeature bits for the player screen's rows.
export const MEDIA_FEATURE = {
  pause: 1,
  volumeSet: 4,
  previous: 16,
  next: 32,
  volumeStep: 1024,
  play: 16384,
  shuffle: 32768,
  grouping: 524288,
} as const;

// True when the player reports any of these features, or reports none at all (then assume it can:
// hiding a working control is worse than an error toast).
export function supportsAny(attributes: Record<string, unknown>, bits: number): boolean {
  const features = attributes.supported_features;
  return typeof features !== "number" || (features & bits) !== 0;
}

export function canGroup(attributes: Record<string, unknown>): boolean {
  return supportsAny(attributes, MEDIA_FEATURE.grouping);
}

// The speakers playing together with this one, the group leader first. A speaker on its own
// lists only itself (or nothing).
export function groupMembers(attributes: Record<string, unknown>): string[] {
  const members = attributes.group_members;
  if (!Array.isArray(members)) return [];
  return members.filter((m): m is string => typeof m === "string" && m.length > 0);
}

export function isGrouped(entityId: string, attributes: Record<string, unknown>): boolean {
  return groupMembers(attributes).some((m) => m !== entityId);
}

// The speaker that leads this one's group: the first member, or itself when it is alone.
export function groupLeader(entityId: string, attributes: Record<string, unknown>): string {
  const members = groupMembers(attributes);
  return isGrouped(entityId, attributes) ? members[0] : entityId;
}

export function joinRequest(leaderId: string, memberIds: string[]): Record<string, unknown> {
  return { entity_id: leaderId, group_members: [...new Set(memberIds)].filter((m) => m !== leaderId) };
}

export function transferRequest(fromEntityId: string, toEntityId: string): Record<string, unknown> {
  return { entity_id: toEntityId, source_player: fromEntityId, auto_play: true };
}

export function playRequest(entityId: string, item: MusicItem): Record<string, unknown> {
  return { entity_id: entityId, media_id: item.uri, media_type: item.kind, enqueue: "play" };
}
