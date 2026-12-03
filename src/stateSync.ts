import { normalizeEntityState } from "./entityState";

type OnStateChanged = (entityId: string, normalizedState: string) => void;
type OnFallbackPoll = () => void | Promise<void>;
type OnLog = (message: string) => void;

type HaStateSyncOptions = {
  getBaseUrl: () => string;
  getToken: () => string;
  getEntityIds: () => Set<string>;
  onStateChanged: OnStateChanged;
  onFallbackPoll: OnFallbackPoll;
  onLog: OnLog;
};

export function createHaStateSync(options: HaStateSyncOptions) {
  let ws: WebSocket | null = null;
  let wsConnected = false;
  let wsManualClose = false;
  // A rejected token won't start working by retrying; wait until start() is called again.
  let authRejected = false;
  let active = false;
  let pingTimer: number | null = null;
  let nextMessageId = 10;
  let pongHandler: () => void = () => {};
  let wsReconnectTimer: number | null = null;
  let wsReconnectDelayMs = 1000;
  let fallbackPoller: number | null = null;

  function getHaWsUrl(): string | null {
    try {
      const u = new URL(options.getBaseUrl());
      const wsProtocol = u.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProtocol}//${u.host}/api/websocket`;
    } catch {
      return null;
    }
  }

  function startFallbackPolling(): void {
    if (fallbackPoller !== null) return;
    fallbackPoller = window.setInterval(() => {
      Promise.resolve(options.onFallbackPoll()).catch((error) => options.onLog(`HA poll failed: ${String(error)}`));
    }, 45000);
  }

  function stopFallbackPolling(): void {
    if (fallbackPoller !== null) {
      window.clearInterval(fallbackPoller);
      fallbackPoller = null;
    }
  }

  function clearWsReconnectTimer(): void {
    if (wsReconnectTimer !== null) {
      window.clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
  }

  function scheduleWsReconnect(): void {
    if (wsReconnectTimer !== null) return;
    wsReconnectTimer = window.setTimeout(() => {
      wsReconnectTimer = null;
      connect();
    }, wsReconnectDelayMs);
    wsReconnectDelayMs = Math.min(wsReconnectDelayMs * 2, 30000);
  }

  // subscribe_entities sends compressed updates: "a" = full state, "c" = diff ("+" added/changed, "-" removed attrs).
  // Keep the last known state per entity so diffs can be applied.
  const known = new Map<string, { state: string; attributes: Record<string, unknown> }>();

  function handleEntitiesEvent(event: any): void {
    const added = event?.a && typeof event.a === "object" ? event.a : {};
    for (const [entityId, value] of Object.entries<any>(added)) {
      const entry = { state: String(value?.s ?? "unknown"), attributes: { ...(value?.a ?? {}) } };
      known.set(entityId, entry);
      emit(entityId, entry);
    }
    const changed = event?.c && typeof event.c === "object" ? event.c : {};
    for (const [entityId, diff] of Object.entries<any>(changed)) {
      const entry = known.get(entityId) ?? { state: "unknown", attributes: {} };
      if (diff?.["+"]?.s !== undefined) entry.state = String(diff["+"].s);
      if (diff?.["+"]?.a) Object.assign(entry.attributes, diff["+"].a);
      for (const key of diff?.["-"]?.a ?? []) delete entry.attributes[key];
      known.set(entityId, entry);
      emit(entityId, entry);
    }
    const removed = Array.isArray(event?.r) ? event.r : [];
    for (const entityId of removed) known.delete(entityId);
  }

  // Older HA (before 2022.4) has no subscribe_entities; fall back to filtering state_changed ourselves.
  function handleLegacyStateChanged(event: any): void {
    const data = event?.data;
    const entityId = data?.entity_id;
    const newState = data?.new_state;
    if (typeof entityId !== "string" || !newState) return;
    emit(entityId, { state: String(newState.state ?? "unknown"), attributes: newState.attributes ?? {} });
  }

  function stopPing(): void {
    if (pingTimer !== null) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  // Remote links (Nabu Casa, phone sleep) can leave a socket half-open with no close event.
  // Ping every 30 s and drop the socket if HA doesn't answer, so reconnect and polling kick in.
  function startPing(socket: WebSocket): void {
    stopPing();
    let awaitingPong = false;
    pingTimer = window.setInterval(() => {
      if (ws !== socket) return stopPing();
      if (awaitingPong) {
        options.onLog("HA websocket stopped answering; reconnecting");
        stopPing();
        socket.close();
        return;
      }
      awaitingPong = true;
      socket.send(JSON.stringify({ id: nextMessageId++, type: "ping" }));
    }, 30000);
    pongHandler = () => {
      awaitingPong = false;
    };
  }
  function emit(entityId: string, entry: { state: string; attributes: Record<string, unknown> }): void {
    if (!options.getEntityIds().has(entityId)) return;
    options.onStateChanged(entityId, normalizeEntityState(entityId, entry.state, entry.attributes));
  }

  function connect(): void {
    const token = options.getToken();
    const wsUrl = getHaWsUrl();
    // An empty entity_ids list would subscribe to every entity in the home.
    if (!token || !wsUrl || options.getEntityIds().size === 0) return;
    if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;

    let socket: WebSocket;
    try {
      wsManualClose = false;
      socket = new WebSocket(wsUrl);
      ws = socket;
    } catch (error) {
      options.onLog(`HA websocket connect error: ${String(error)}`);
      startFallbackPolling();
      scheduleWsReconnect();
      return;
    }

    // Handlers of a socket that stop() already replaced must not touch the current one.
    socket.onmessage = (message) => {
      if (ws !== socket) return;
      let payload: any;
      try {
        payload = JSON.parse(String(message.data));
      } catch {
        return;
      }

      if (payload?.type === "auth_required") {
        socket.send(JSON.stringify({ type: "auth", access_token: token }));
        return;
      }
      if (payload?.type === "auth_ok") {
        wsConnected = true;
        wsReconnectDelayMs = 1000;
        clearWsReconnectTimer();
        stopFallbackPolling();
        // Only the app's own entities: a busy home emits far more state_changed events than a phone
        // on a remote (Nabu Casa) link should have to receive.
        known.clear();
        socket.send(
          JSON.stringify({ id: 1, type: "subscribe_entities", entity_ids: Array.from(options.getEntityIds()) })
        );
        options.onLog("HA websocket connected");
        startPing(socket);
        return;
      }
      if (payload?.type === "auth_invalid") {
        options.onLog("HA websocket auth invalid");
        wsConnected = false;
        authRejected = true;
        startFallbackPolling();
        return;
      }
      if (payload?.type === "pong") {
        pongHandler();
        return;
      }
      if (payload?.type === "result" && payload?.id === 1 && payload?.success === false) {
        options.onLog("HA has no subscribe_entities; using state_changed events");
        socket.send(JSON.stringify({ id: 2, type: "subscribe_events", event_type: "state_changed" }));
        return;
      }
      if (payload?.type === "event" && payload?.id === 1) {
        handleEntitiesEvent(payload.event);
      } else if (payload?.type === "event" && payload?.id === 2) {
        handleLegacyStateChanged(payload.event);
      }
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      const manual = wsManualClose;
      wsManualClose = false;
      if (wsConnected) options.onLog("HA websocket disconnected");
      wsConnected = false;
      ws = null;
      stopPing();
      if (manual) return;
      startFallbackPolling();
      if (!authRejected) scheduleWsReconnect();
    };

    socket.onerror = () => {
      if (ws !== socket) return;
      wsConnected = false;
      startFallbackPolling();
    };
  }

  function start(): void {
    active = true;
    authRejected = false;
    connect();
    if (!wsConnected) {
      startFallbackPolling();
    }
  }

  function stop(): void {
    active = false;
    stopPing();
    stopFallbackPolling();
    clearWsReconnectTimer();
    if (ws) {
      wsManualClose = true;
      ws.close();
      ws = null;
    }
    wsConnected = false;
  }

  // Reconnect with the current URL, token and entity list (after settings or a room reload change them).
  function restart(): void {
    if (!active) return;
    stop();
    start();
  }

  return { start, stop, restart };
}
