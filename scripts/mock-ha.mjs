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

const entities = new Map(
  [
    ["light.living_room_ceiling", "Ceiling light", "Living Room", "on", { brightness: 180 }],
    ["light.living_room_lamp", "Floor lamp", "Living Room", "off", {}],
    ["media_player.living_room_tv", "TV", "Living Room", "playing", { volume_level: 0.3 }],
    ["fan.living_room_fan", "Ceiling fan", "Living Room", "off", { percentage: 0 }],
    ["light.kitchen", "Kitchen lights", "Kitchen", "off", {}],
    ["switch.coffee_maker", "Coffee maker", "Kitchen", "off", {}],
    ["light.bedroom", "Bedside lamp", "Bedroom", "on", { brightness: 90 }],
    ["climate.bedroom", "Thermostat", "Bedroom", "heat", { temperature: 21, current_temperature: 20.5 }],
    ["cover.bedroom_blinds", "Blinds", "Bedroom", "closed", { current_position: 0 }],
    ["lock.front_door", "Front door", "Entrance", "locked", {}],
    ["cover.garage_door", "Garage door", "Garage", "closed", { current_position: 0 }],
    ["input_boolean.guest_mode", "Guest mode", null, "off", {}],
    ["scene.movie_night", "Movie night", null, "scening", {}],
    ["scene.good_morning", "Good morning", null, "scening", {}],
    ["script.goodnight", "Goodnight", null, "off", {}],
  ].map(([id, name, area, state, attributes]) => [id, { id, name, area, state, attributes: { ...attributes } }])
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
        setState(e, domain === "media_player" ? "playing" : "on");
        break;
      case "turn_off":
        setState(e, "off");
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
        setState(e, e.state, { temperature: Number(data.temperature) });
        break;
      case "set_hvac_mode":
        setState(e, String(data.hvac_mode));
        break;
      case "media_play_pause":
        setState(e, e.state === "playing" ? "paused" : "playing");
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
      current_position: e.attributes.current_position ?? null,
    }));
    cors(res);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(JSON.stringify(list));
    return;
  }

  const stateMatch = /^\/api\/states\/(.+)$/.exec(url.pathname);
  if (stateMatch && req.method === "GET") {
    const e = entities.get(decodeURIComponent(stateMatch[1]));
    return e ? send(res, 200, stateObject(e)) : send(res, 404, { message: "Entity not found." });
  }

  const svcMatch = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(url.pathname);
  if (svcMatch && req.method === "POST") {
    const body = await readBody(req);
    console.log(`  service ${svcMatch[1]}.${svcMatch[2]} ${JSON.stringify(body)}`);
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
    if (msg.type === "subscribe_events") {
      ws.subscriptionId = msg.id;
      ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: null }));
    }
  });
  ws.on("close", () => sockets.delete(ws));
});

server.listen(port, "0.0.0.0", () => console.log(`mock Home Assistant on http://127.0.0.1:${port}`));
