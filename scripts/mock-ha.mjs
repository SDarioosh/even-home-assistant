#!/usr/bin/env node
// A tiny fake Home Assistant for local development and simulator testing.
// It answers the few endpoints this app uses with a fixed set of entities:
//   GET  /api/                      -> {"message":"API running."}
//   POST /api/template              -> the entity list the app's template would produce
//   GET  /api/states/<entity_id>    -> current state + attributes
//   POST /api/services/<domain>/<service> -> changes state and pushes a state_changed event
//   WS   /api/websocket             -> auth + subscribe_events(state_changed)
// Any bearer token is accepted except "bad".
//
// Usage: node scripts/mock-ha.mjs [port]   (default 8123)

import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const port = Number(process.argv[2] ?? process.env.MOCK_HA_PORT ?? 8123);
// Failure modes for testing:
//   MOCK_HA_DELAY_MS=5000   delay every /api/states response (slow remote link)
//   MOCK_HA_LEGACY=1        reject subscribe_entities like HA before 2022.4
//   MOCK_HA_SERVICE_STATUS=502  answer service calls with this status (502 = Nabu Casa can't reach HA)
//   MOCK_HA_NO_MUSIC=1      no Music Assistant integration (its template answers [])
//   MOCK_HA_MA_DELAY_MS=5000  delay Music Assistant actions (slow library over the remote link)
const delayMs = Number(process.env.MOCK_HA_DELAY_MS ?? 0);
const legacy = process.env.MOCK_HA_LEGACY === "1";
const serviceStatus = Number(process.env.MOCK_HA_SERVICE_STATUS ?? 0);
const noMusic = process.env.MOCK_HA_NO_MUSIC === "1";
const maDelayMs = Number(process.env.MOCK_HA_MA_DELAY_MS ?? 0);

const DIMMABLE = { supported_color_modes: ["brightness"] };
const ONOFF = { supported_color_modes: ["onoff"] };
const fixtures = [
  ["light.living_room_ceiling", "Ceiling light", "Living Room", "on", { brightness: 180, ...DIMMABLE }],
  ["light.living_room_lamp", "Floor lamp", "Living Room", "off", DIMMABLE],
  ["media_player.living_room_tv", "TV", "Living Room", "playing", { volume_level: 0.3, supported_features: 1 | 4 | 32 | 256 | 16384 }],
  ["fan.living_room_fan", "Ceiling fan", "Living Room", "off", { percentage: 0, supported_features: 1 }],
  ["light.kitchen", "Kitchen lights", "Kitchen", "off", DIMMABLE],
  ["switch.coffee_maker", "Coffee maker", "Kitchen", "off", {}],
  ["light.bedroom", "Bedside lamp", "Bedroom", "on", { brightness: 90, ...DIMMABLE }],
  ["climate.bedroom", "Thermostat", "Bedroom", "heat", { temperature: 21, current_temperature: 20.5, min_temp: 7, max_temp: 22, supported_features: 1, hvac_modes: ["off", "heat"] }],
  ["cover.bedroom_blinds", "Blinds", "Bedroom", "closed", { current_position: 0, supported_features: 1 | 2 | 8 }],
  ["lock.front_door", "Front door", "Entrance", "locked", {}],
  ["cover.garage_door", "Garage door", "Garage", "closed", { current_position: 0, supported_features: 1 | 2 }],
  ["input_boolean.guest_mode", "Guest mode", null, "off", {}],
  ["scene.movie_night", "Movie night", null, "scening", {}],
  ["scene.good_morning", "Good morning", null, "scening", {}],
  ["script.goodnight", "Goodnight", null, "off", {}],
];

// Music Assistant: two players and a small library (enough playlists to need paging).
const MA_FEATURES = 1 | 4 | 8 | 16 | 32 | 16384 | 32768 | 262144 | 524288;
const MA_ENTRY = "01MOCKMUSICASSISTANT";
const maPlayers = ["media_player.ma_kitchen", "media_player.ma_office", "media_player.ma_bedroom"];
fixtures.push(
  ["media_player.ma_kitchen", "Kitchen speaker", "Kitchen", "idle", { volume_level: 0.35, shuffle: false, supported_features: MA_FEATURES, mass_player_type: "player" }],
  ["media_player.ma_office", "Office speaker", "Office", "playing", { volume_level: 0.2, shuffle: false, supported_features: MA_FEATURES, mass_player_type: "player", media_title: "Morning Coffee", media_artist: "The Mock Trio" }],
  ["media_player.ma_bedroom", "Bedroom speaker", "Bedroom", "off", { volume_level: 0.1, shuffle: false, supported_features: MA_FEATURES, mass_player_type: "player" }]
);
// Edge: a speaker that can only play/pause and set volume, and one that is unavailable.
if (process.env.MOCK_HA_FIXTURE === "edge") {
  maPlayers.push("media_player.ma_garage", "media_player.ma_patio");
  fixtures.push(
    ["media_player.ma_garage", "Garage radio", "Garage", "idle", { volume_level: 0.5, supported_features: 1 | 4 | 16384, mass_player_type: "player" }],
    ["media_player.ma_patio", "Patio speaker", null, "unavailable", { supported_features: MA_FEATURES, mass_player_type: "player" }]
  );
}
for (const id of maPlayers) fixtures.find((f) => f[0] === id)[4].group_members = [id];
const artist = (name) => ({ item_id: name, name, uri: `library://artist/${name.length}`, media_type: "artist" });
const library = {
  playlist: Array.from({ length: 24 }, (_, i) => ({
    uri: `library://playlist/${i + 1}`, media_type: "playlist", name: `Playlist ${String(i + 1).padStart(2, "0")}`, owner: "Mock", favorite: i < 2,
  })),
  album: [
    { uri: "library://album/1", media_type: "album", name: "Blue Hours", artists: [artist("The Mock Trio")], favorite: true },
    { uri: "library://album/2", media_type: "album", name: "Kaffeehaus", version: "Remastered", artists: [artist("Ünter den Linden")] },
    { uri: "library://album/3", media_type: "album", name: "夜の音楽", artists: [artist("東京サウンド")] },
  ],
  artist: [artist("The Mock Trio"), artist("Ünter den Linden"), artist("東京サウンド")],
  radio: [
    { uri: "library://radio/1", media_type: "radio", name: "Mock FM", favorite: true },
    { uri: "library://radio/2", media_type: "radio", name: "Jazz Radio Mock" },
  ],
  track: [
    { uri: "library://track/1", media_type: "track", name: "Morning Coffee", artists: [artist("The Mock Trio")], album: { name: "Blue Hours" }, favorite: true },
    { uri: "library://track/2", media_type: "track", name: "A very long track title that will not fit on the glasses display at all", artists: [artist("The Mock Trio"), artist("Ünter den Linden")] },
    { uri: "library://track/3", media_type: "track", name: "Rainy Window", artists: [artist("東京サウンド")] },
  ],
  podcast: [],
  audiobook: [],
};
const trackNames = library.track.map((x) => x.name);

// MOCK_HA_FIXTURE=edge adds data that stresses the glasses UI: a room with more than 20
// devices, very long and non-Latin names, duplicate names, a heat/cool thermostat,
// an on/off-only light, a fan without speeds and an unavailable device.
if (process.env.MOCK_HA_FIXTURE === "edge") {
  for (let i = 1; i <= 25; i++) {
    fixtures.push([`switch.outlet_${i}`, `Outlet ${i}`, "Workshop", i % 3 === 0 ? "on" : "off", {}]);
  }
  fixtures.push(
    ["light.very_long", "Extremely long light name that keeps going well past what fits on the glasses display", "Living Room", "off", DIMMABLE],
    ["light.kueche", "Deckenlampe über der Kücheninsel mit Überlänge und Umlauten äöü", "Küche", "on", ONOFF],
    ["light.jp", "リビングの照明", "リビング", "off", DIMMABLE],
    ["light.jp_2", "寝室の照明", "寝室", "off", DIMMABLE],
    ["switch.dup_a", "Lamp", "2-Car Garage", "off", {}],
    ["switch.dup_b", "Lamp", "2-Car Garage", "on", {}],
    ["climate.hall", "Hall heat pump", "Hall", "heat_cool", { target_temp_low: 19, target_temp_high: 24, current_temperature: 22.5, min_temp: 16, max_temp: 30, supported_features: 2, hvac_modes: ["off", "heat_cool"] }],
    ["fan.bathroom", "Bathroom fan", "Hall", "off", { supported_features: 0 }],
    ["light.porch", "Porch light", "Hall", "unavailable", DIMMABLE],
    // Same name as the living room's ceiling light: tells the two apart in Favorites.
    ["light.kitchen_ceiling", "Ceiling light", "Kitchen", "off", DIMMABLE]
  );
}

const entities = new Map(
  fixtures.map(([id, name, area, state, attributes]) => [id, { id, name, area, state, attributes: { ...attributes } }])
);

const sockets = new Set();

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function send(res, status, body) {
  cors(res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function stateObject(e) {
  return { entity_id: e.id, state: e.state, attributes: { friendly_name: e.name, ...e.attributes } };
}

function setState(e, state, attrs = {}) {
  const old = stateObject(e);
  e.state = state;
  Object.assign(e.attributes, attrs);
  const event = {
    type: "event",
    event: { event_type: "state_changed", data: { entity_id: e.id, old_state: old, new_state: stateObject(e) } },
  };
  for (const ws of sockets) {
    if (ws.subscriptionId) ws.send(JSON.stringify({ ...event, id: ws.subscriptionId }));
    if (ws.entitySub && ws.entitySub.ids.includes(e.id)) {
      const diff = { "+": { s: e.state, a: attrs } };
      ws.send(JSON.stringify({ type: "event", id: ws.entitySub.id, event: { c: { [e.id]: diff } } }));
    }
  }
}

function applyService(domain, service, data) {
  const ids = Array.isArray(data.entity_id) ? data.entity_id : [data.entity_id];
  for (const id of ids) {
    const e = entities.get(id);
    if (!e || !id.startsWith(`${domain}.`)) continue;
    switch (service) {
      case "turn_on":
        if (domain === "scene" || domain === "script") break;
        if (domain === "light" && e.attributes.supported_color_modes?.includes("brightness")) {
          // Like HA: a step down to 0% switches the light off.
          const pct = Math.round(((e.state === "on" ? e.attributes.brightness ?? 255 : 0) / 255) * 100);
          const next = data.brightness_pct ?? (data.brightness_step_pct !== undefined ? pct + data.brightness_step_pct : pct || 100);
          if (next <= 0) setState(e, "off", { brightness: null });
          else setState(e, "on", { brightness: Math.round((Math.min(100, next) / 100) * 255) });
          break;
        }
        setState(e, domain === "media_player" ? "playing" : "on");
        break;
      case "turn_off":
        setState(e, "off", domain === "light" ? { brightness: null } : {});
        break;
      case "toggle":
        setState(e, e.state === "on" ? "off" : "on");
        break;
      case "increase_speed":
      case "decrease_speed": {
        const pct = Math.max(0, Math.min(100, (e.attributes.percentage ?? 0) + (service === "increase_speed" ? 25 : -25)));
        setState(e, pct > 0 ? "on" : "off", { percentage: pct });
        break;
      }
      case "open_cover":
        setState(e, "open", { current_position: 100 });
        break;
      case "close_cover":
        setState(e, "closed", { current_position: 0 });
        break;
      case "stop_cover":
        break;
      case "lock":
        setState(e, "locked");
        break;
      case "unlock":
        setState(e, "unlocked");
        break;
      case "set_temperature":
        if (data.temperature !== undefined) setState(e, e.state, { temperature: Number(data.temperature) });
        else setState(e, e.state, { target_temp_low: Number(data.target_temp_low), target_temp_high: Number(data.target_temp_high) });
        break;
      case "set_hvac_mode":
        setState(e, String(data.hvac_mode));
        break;
      case "media_play_pause":
        setState(e, e.state === "playing" ? "paused" : "playing", e.attributes.media_title ? {} : { media_title: trackNames[0], media_artist: "The Mock Trio" });
        break;
      case "media_next_track":
      case "media_previous_track": {
        const at = Math.max(0, trackNames.indexOf(e.attributes.media_title));
        const next = (at + (service === "media_next_track" ? 1 : trackNames.length - 1)) % trackNames.length;
        setState(e, "playing", { media_title: trackNames[next] });
        break;
      }
      case "volume_set":
        setState(e, e.state, { volume_level: Number(data.volume_level) });
        break;
      case "volume_up":
      case "volume_down":
        setState(e, e.state, { volume_level: Math.max(0, Math.min(1, (e.attributes.volume_level ?? 0.5) + (service === "volume_up" ? 0.1 : -0.1))) });
        break;
      case "join": {
        // e is the leader; members follow what it plays.
        const members = [...new Set([...(e.attributes.group_members ?? [id]), ...(data.group_members ?? [])])].filter((m) => entities.has(m));
        const group = [id, ...members.filter((m) => m !== id)];
        for (const m of group) {
          const me = entities.get(m);
          setState(me, m === id ? e.state : e.state, { group_members: group, ...(m === id ? {} : { media_title: e.attributes.media_title, media_artist: e.attributes.media_artist }) });
        }
        break;
      }
      case "unjoin": {
        if (!e.attributes.group_members) break;
        const group = (e.attributes.group_members ?? [id]).filter((m) => m !== id);
        for (const m of group) {
          const me = entities.get(m);
          if (me) setState(me, me.state, { group_members: group.length > 1 ? group : [m] });
        }
        setState(e, "idle", { group_members: [id], media_title: undefined, media_artist: undefined });
        break;
      }
      case "shuffle_set":
        setState(e, e.state, { shuffle: data.shuffle === true });
        break;
      default:
        break;
    }
  }
}

const server = createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url ?? "/", "http://x");
  const auth = req.headers.authorization ?? "";
  if (url.pathname.startsWith("/api/") && auth === "Bearer bad") return send(res, 401, { message: "Unauthorized" });
  console.log(`${req.method} ${url.pathname}`);

  if (url.pathname === "/api/" && req.method === "GET") return send(res, 200, { message: "API running." });

  if (url.pathname === "/api/template" && req.method === "POST") {
    const body = await readBody(req);
    if (String(body.template ?? "").includes("integration_entities('music_assistant')")) {
      const players = noMusic
        ? []
        : maPlayers.map((id) => entities.get(id)).map((e) => ({ entity_id: e.id, name: e.name, area: e.area ?? "", entry: MA_ENTRY, state: e.state }));
      cors(res);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(JSON.stringify(players));
      return;
    }
    const list = Array.from(entities.values()).map((e) => ({
      entity_id: e.id,
      name: e.name,
      area: e.id.startsWith("scene.")
        ? "__EVEN_SCENES_GROUP__"
        : e.id.startsWith("script.")
          ? "__EVEN_SCRIPTS_GROUP__"
          : (e.area ?? "__EVEN_NO_AREA__"),
      state: e.state,
      temperature: e.attributes.temperature ?? null,
      target_temp_low: e.attributes.target_temp_low ?? null,
      target_temp_high: e.attributes.target_temp_high ?? null,
      current_temperature: e.attributes.current_temperature ?? null,
      brightness: e.attributes.brightness ?? null,
      current_position: e.attributes.current_position ?? null,
      supported_features: e.attributes.supported_features ?? null,
      hvac_modes: e.attributes.hvac_modes ?? null,
      supported_color_modes: e.attributes.supported_color_modes ?? null,
    }));
    cors(res);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(JSON.stringify(list));
    return;
  }

  const stateMatch = /^\/api\/states\/(.+)$/.exec(url.pathname);
  if (stateMatch && req.method === "GET") {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const e = entities.get(decodeURIComponent(stateMatch[1]));
    return e ? send(res, 200, stateObject(e)) : send(res, 404, { message: "Entity not found." });
  }

  const svcMatch = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(url.pathname);
  if (svcMatch && req.method === "POST") {
    const body = await readBody(req);
    console.log(`  service ${svcMatch[1]}.${svcMatch[2]} ${JSON.stringify(body)}`);
    if (serviceStatus) return send(res, serviceStatus, "Bad Gateway");
    if (svcMatch[2] === "set_temperature") {
      const e = entities.get(body.entity_id);
      const max = e?.attributes.max_temp;
      if (typeof max === "number" && Number(body.temperature) > max) {
        return send(res, 400, { message: `Provided temperature ${body.temperature} is not valid. Accepted range is 7 to ${max}` });
      }
    }
    if (svcMatch[1] === "music_assistant") {
      if (maDelayMs) await new Promise((r) => setTimeout(r, maDelayMs));
      const wantsResponse = url.searchParams.has("return_response");
      if (svcMatch[2] === "get_library") {
        if (!wantsResponse) return send(res, 400, { message: "Service call requires responses but caller did not ask for responses" });
        if (body.config_entry_id !== MA_ENTRY) return send(res, 400, { message: "Config entry not found" });
        let items = library[body.media_type] ?? [];
        if (body.favorite === true) items = items.filter((x) => x.favorite);
        if (body.order_by === "last_played_desc") items = [...items].reverse();
        const offset = Number(body.offset ?? 0);
        const limit = Number(body.limit ?? 25);
        items = items.slice(offset, offset + limit);
        return send(res, 200, { changed_states: [], service_response: { items, limit, offset, order_by: body.order_by, media_type: body.media_type } });
      }
      if (svcMatch[2] === "play_media") {
        const e = entities.get(body.entity_id);
        if (!e) return send(res, 400, { message: "Entity not found" });
        const item = Object.values(library).flat().find((x) => x.uri === body.media_id);
        setState(e, "playing", { media_title: item?.media_type === "track" ? item.name : trackNames[0], media_artist: "The Mock Trio", media_album_name: item?.name ?? "" });
        return send(res, 200, []);
      }
      if (svcMatch[2] === "transfer_queue") {
        const from = entities.get(body.source_player);
        const to = entities.get(body.entity_id);
        if (!from || !to) return send(res, 400, { message: "Player not found" });
        setState(to, "playing", { media_title: from.attributes.media_title, media_artist: from.attributes.media_artist });
        setState(from, "idle", { media_title: undefined, media_artist: undefined });
        return send(res, 200, []);
      }
    }
    applyService(svcMatch[1], svcMatch[2], body);
    return send(res, 200, []);
  }

  send(res, 404, { message: "Not found" });
});

const wss = new WebSocketServer({ server, path: "/api/websocket" });
wss.on("connection", (ws) => {
  ws.send(JSON.stringify({ type: "auth_required", ha_version: "mock" }));
  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type === "auth") {
      if (msg.access_token === "bad") {
        ws.send(JSON.stringify({ type: "auth_invalid", message: "Invalid access token" }));
        ws.close();
        return;
      }
      sockets.add(ws);
      ws.send(JSON.stringify({ type: "auth_ok", ha_version: "mock" }));
      return;
    }
    if (msg.type === "ping") {
      ws.send(JSON.stringify({ id: msg.id, type: "pong" }));
      return;
    }
    if (msg.type !== "ping") console.log(`  ws ${msg.type}`);
    if (msg.type === "subscribe_entities" && legacy) {
      ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "unknown_command", message: "Unknown command." } }));
      return;
    }
    if (msg.type === "subscribe_entities") {
      const ids = Array.isArray(msg.entity_ids) ? msg.entity_ids : Array.from(entities.keys());
      ws.entitySub = { id: msg.id, ids };
      console.log(`  subscribe_entities (${ids.length} entities)`);
      ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: null }));
      const a = {};
      for (const id of ids) {
        const e = entities.get(id);
        if (e) a[id] = { s: e.state, a: { friendly_name: e.name, ...e.attributes } };
      }
      ws.send(JSON.stringify({ type: "event", id: msg.id, event: { a } }));
      return;
    }
    if (msg.type === "subscribe_events") {
      ws.subscriptionId = msg.id;
      ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: null }));
    }
  });
  ws.on("close", () => sockets.delete(ws));
});

server.listen(port, "0.0.0.0", () => console.log(`mock Home Assistant on http://127.0.0.1:${port}`));
