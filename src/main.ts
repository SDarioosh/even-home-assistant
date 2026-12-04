import { DeviceConnectType, OsEventTypeList, type EvenAppBridge, waitForEvenAppBridge } from "@evenrealities/even_hub_sdk";
import {
  buildHaRequest,
  buildHaRequestForEntityIds,
  discoverHomeAssistant,
  fetchEntityState,
  fetchLampState,
  normalizeBaseUrl,
  normalizeToken,
  haApiUrl,
  loadRoomsFromHomeAssistant as loadRoomsFromHomeAssistantApi,
} from "./haApi";
import {
  getGlassesMenuItems as buildMenuItems,
  pageMenuItems,
  resolveMenuIndex as resolveMenuIndexFromEvent,
  fitRow,
  truncateItem,
} from "./menu";
import {
  LIBRARY_VIEWS,
  callAction,
  MEDIA_FEATURE,
  canGroup,
  fetchLibrary,
  groupLeader,
  groupMembers,
  isGrouped,
  joinRequest,
  loadMusicPlayers,
  musicItemLabel,
  nowPlayingLabel,
  parseMusicPlayers,
  playRequest,
  supportsAny,
  transferRequest,
  volumePercent,
  volumeStepData,
  type LibraryView,
  type MusicItem,
  type MusicPlayer,
} from "./music";
import {
  ACTION_DOMAINS,
  DEFAULT_DEVICE_DOMAINS,
  ENTITY_COMMANDS,
  ROOM_COMMANDS,
  isCommandSupported,
  isEntityDomain,
  type EntityDomain,
  type Lamp,
  type LampCommand,
  type MenuLevel,
  type Room,
} from "./models";
import {
  APP_STATE_STORAGE_KEY,
  BASE_URL_STORAGE_KEY,
  BOOTSTRAP_BASE_URL,
  BOOTSTRAP_HA_TOKEN,
  DEFAULT_BASE_URL,
  DEFAULT_HA_TOKEN,
  HA_TOKEN_SESSION_STORAGE_KEY,
  HA_TOKEN_STORAGE_KEY,
  DOMAINS_STORAGE_KEY,
  INCLUDE_SCENES_STORAGE_KEY,
  INCLUDE_MUSIC_STORAGE_KEY,
  MUSIC_PLAYERS_STORAGE_KEY,
  FAVORITES_STORAGE_KEY,
  saveConfigToBrowserStorage,
} from "./config";
import { isOnLabel } from "./entityState";
import { describeHttpError, mapHaErrorToUserMessage, toErrorText } from "./errors";
import { localizeCommandLabel, t } from "./i18n";
import {
  FAVORITES_ROOM_ID,
  createInitialState,
  getLampStateLabel,
  getSelectedLamp,
  getSelectedLampStateLabel,
  getSelectedRoom,
  hasRooms,
  setRooms as setRoomsState,
} from "./state/appState";
import { restoreAppStateFromStorage, saveAppStateToStorage } from "./state/persistence";
import { createHaStateSync } from "./stateSync";
import {
  APP_LIST_CONTAINER_ID,
  APP_LIST_CONTAINER_NAME,
  renderGlassesMenu,
  setGlassesHeaderText,
  setGlassesToastText,
} from "./ui/glasses";
import {
  getSelectedDomains,
  initWebUi,
  renderCommandButtons,
  renderFavoritePicker,
  renderLampSelect,
  renderRoomSelect,
  setBusy as setBusyUi,
  setHealthState as setHealthStateUi,
  setSelectedDomains,
  setSetupStateVisible,
  setStatus as setStatusUi,
  showWebToast as showWebToastUi,
  writeLog as writeLogUi,
} from "./ui/webControls";
import "./style.css";

const isLoopbackHost = window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost";
// Use Vite proxy whenever served by dev server (:3000), including phone access via LAN IP.
const useHaProxy = window.location.port === "3000";

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("Missing #app element");

const dom = initWebUi(app);
const state = createInitialState();

let bridge: EvenAppBridge | null = null;
let isBusy = false;
let headerToastTimer: number | null = null;
let uiRefreshTimer: number | null = null;
let currentToastText = "";
let bridgeStorageHydrated = false;
let emptyHeaderStatus = t("header.rooms.none");
let bridgeReachability: "ok" | "bad" | "unknown" = "unknown";
let glassesReachability: "ok" | "bad" | "unknown" = "unknown";
let haReachability: "ok" | "bad" | "unknown" = "unknown";
// The last room load failed: the glasses show saved states, say so, and retry on their own.
let haOffline = false;
let offlineRetryTimer: number | null = null;
let suppressCommandSelectionUntilTs = 0;
let suppressListEventUntilTs = 0;
let lastKnownListIndex = 0;
let lastListIndexChangeTs = 0;
let lastUndefinedClickDispatchTs = 0;
let pendingConfirm: { key: string; untilTs: number } | null = null;
let menuPage = 0;
// Entity ids of the devices on the Favorites list, in the order they were ticked.
let favoriteIds: string[] = loadFavoriteIds();

// Music Assistant: its players (kept between runs), the one open on the glasses, and what it shows.
let musicPlayers: MusicPlayer[] = loadSavedMusicPlayers();
let musicPlayerId = "";
let musicPlayerState: { state: string; attributes: Record<string, unknown> } | null = null;
let musicPlayerStates: Record<string, { state: string; attributes: Record<string, unknown> }> = {};
let musicView: LibraryView | null = null;
let musicItems: MusicItem[] = [];
let musicTransferSources: MusicPlayer[] = [];
let musicPollTimer: number | null = null;
let musicPollInFlight = false;
// The player-screen rows as last drawn: clicks resolve against these, because the rows depend on
// the player's state, which can change between drawing the list and the click.
let musicShownActions: MusicAction[] = [];
let musicShownCandidates: MusicPlayer[] = [];
// Bumped on every screen change, so a slow request can tell that the person has moved on.
let menuSeq = 0;

function setMenuLevel(level: MenuLevel): void {
  if (state.glassesMenuLevel !== level) menuPage = 0;
  menuSeq += 1;
  state.glassesMenuLevel = level;
  pendingConfirm = null;
  if (level !== "music_player") stopMusicPoll();
}

function getVisibleMenu() {
  const paged = pageMenuItems(getMenuItems(), menuPage, { prev: t("menu.prevPage"), next: t("menu.nextPage") });
  menuPage = paged.page;
  return paged;
}

// Wait briefly for fresh states so the next screen is accurate, but never let a slow
// connection block navigation; the refresh keeps running and the WebSocket fills in the rest.
async function refreshVisibleStatesBriefly(): Promise<void> {
  const refresh = refreshVisibleLampStates(false).catch((error) => writeLog(`state refresh failed: ${toErrorText(error)}`));
  await Promise.race([refresh, new Promise((resolve) => window.setTimeout(resolve, 1200))]);
}

dom.baseUrlInput.value = BOOTSTRAP_BASE_URL || localStorage.getItem(BASE_URL_STORAGE_KEY) || DEFAULT_BASE_URL;
dom.tokenInput.value =
  BOOTSTRAP_HA_TOKEN ||
  sessionStorage.getItem(HA_TOKEN_SESSION_STORAGE_KEY) ||
  localStorage.getItem(HA_TOKEN_STORAGE_KEY) ||
  DEFAULT_HA_TOKEN;
dom.baseUrlInput.placeholder = "e.g. https://abc123.ui.nabu.casa";
dom.includeScenesEl.checked = localStorage.getItem(INCLUDE_SCENES_STORAGE_KEY) !== "0";
dom.includeMusicEl.checked = localStorage.getItem(INCLUDE_MUSIC_STORAGE_KEY) !== "0";
setSelectedDomains(dom, loadSelectedDomains());

function loadSelectedDomains(): EntityDomain[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DOMAINS_STORAGE_KEY) ?? "null");
    if (Array.isArray(parsed)) return parsed.filter(isEntityDomain);
  } catch {
    // fall through to defaults
  }
  return DEFAULT_DEVICE_DOMAINS;
}
if (BOOTSTRAP_BASE_URL || BOOTSTRAP_HA_TOKEN) {
  saveConfigToBrowserStorage(dom.baseUrlInput.value, dom.tokenInput.value);
}

function getBaseUrl(): string {
  return normalizeBaseUrl(dom.baseUrlInput.value);
}

function getToken(): string {
  return normalizeToken(dom.tokenInput.value);
}

function hasBaseUrl(): boolean {
  return getBaseUrl().length > 0;
}

function hasToken(): boolean {
  return getToken().length > 0;
}

let lastSyncedConfig = "";

function persistConfigDraft(): void {
  // Persist eagerly so URL/token survive reloads even if user does not press the save button.
  saveConfigToBrowserStorage(getBaseUrl(), getToken());
  void mirrorToBridgeStorage(BASE_URL_STORAGE_KEY, getBaseUrl());
  void mirrorToBridgeStorage(HA_TOKEN_STORAGE_KEY, getToken());
  // A live WebSocket keeps using the old URL/token until it is reopened.
  const config = `${getBaseUrl()}\n${getToken()}`;
  if (config !== lastSyncedConfig) stateSync.restart();
  lastSyncedConfig = config;
}

// Device-type choices live in the WebView's storage, which the Even app may clear, so keep a copy
// in the SDK storage like the URL and token.
function persistLoadOptions(): void {
  const includeScenes = dom.includeScenesEl.checked ? "1" : "0";
  const domains = JSON.stringify(getSelectedDomains(dom));
  const includeMusic = dom.includeMusicEl.checked ? "1" : "0";
  localStorage.setItem(INCLUDE_SCENES_STORAGE_KEY, includeScenes);
  localStorage.setItem(INCLUDE_MUSIC_STORAGE_KEY, includeMusic);
  localStorage.setItem(DOMAINS_STORAGE_KEY, domains);
  void mirrorToBridgeStorage(INCLUDE_SCENES_STORAGE_KEY, includeScenes);
  void mirrorToBridgeStorage(INCLUDE_MUSIC_STORAGE_KEY, includeMusic);
  void mirrorToBridgeStorage(DOMAINS_STORAGE_KEY, domains);
}

async function mirrorToBridgeStorage(key: string, value: string): Promise<void> {
  // Keep SDK host storage in sync with browser storage for simulator/device persistence.
  if (!bridge) return;
  try {
    await bridge.setLocalStorage(key, value);
  } catch (error) {
    writeLog(`Bridge storage write failed for ${key}: ${toErrorText(error)}`);
  }
}

async function hydrateStorageFromBridge(): Promise<void> {
  if (!bridge || bridgeStorageHydrated) return;
  // One-time hydration avoids late async reads overriding values while user is already editing fields.
  bridgeStorageHydrated = true;
  try {
    const [storedBaseUrl, storedToken, storedAppState, storedScenes, storedDomains, storedMusic, storedPlayers] =
      await Promise.all([
        bridge.getLocalStorage(BASE_URL_STORAGE_KEY),
        bridge.getLocalStorage(HA_TOKEN_STORAGE_KEY),
        bridge.getLocalStorage(APP_STATE_STORAGE_KEY),
        bridge.getLocalStorage(INCLUDE_SCENES_STORAGE_KEY),
        bridge.getLocalStorage(DOMAINS_STORAGE_KEY),
        bridge.getLocalStorage(INCLUDE_MUSIC_STORAGE_KEY),
        bridge.getLocalStorage(MUSIC_PLAYERS_STORAGE_KEY),
      ]);
    const storedFavorites = await bridge.getLocalStorage(FAVORITES_STORAGE_KEY);
    if (typeof storedFavorites === "string" && storedFavorites && favoriteIds.length === 0) {
      localStorage.setItem(FAVORITES_STORAGE_KEY, storedFavorites);
      favoriteIds = loadFavoriteIds();
      rebuildFavoritesRoom();
      syncSelectors();
      // The first screen may already be on the glasses without the Favorites row; every row
      // below it moves down by one, so redraw before a click lands on the wrong room.
      if (state.glassesUiCreated && state.glassesMenuLevel === "rooms") void runNav(renderGlassesMenuUi);
    }

    if (typeof storedMusic === "string" && storedMusic) {
      dom.includeMusicEl.checked = storedMusic !== "0";
      localStorage.setItem(INCLUDE_MUSIC_STORAGE_KEY, storedMusic);
    }
    if (typeof storedPlayers === "string" && storedPlayers && musicPlayers.length === 0) {
      localStorage.setItem(MUSIC_PLAYERS_STORAGE_KEY, storedPlayers);
      musicPlayers = loadSavedMusicPlayers();
    }

    if (typeof storedScenes === "string" && storedScenes) {
      dom.includeScenesEl.checked = storedScenes !== "0";
      localStorage.setItem(INCLUDE_SCENES_STORAGE_KEY, storedScenes);
    }
    if (typeof storedDomains === "string" && storedDomains) {
      localStorage.setItem(DOMAINS_STORAGE_KEY, storedDomains);
      setSelectedDomains(dom, loadSelectedDomains());
    }

    if (typeof storedBaseUrl === "string" && storedBaseUrl.trim()) {
      dom.baseUrlInput.value = storedBaseUrl.trim().replace(/\/+$/, "");
      localStorage.setItem(BASE_URL_STORAGE_KEY, dom.baseUrlInput.value);
    } else if (getBaseUrl()) {
      await mirrorToBridgeStorage(BASE_URL_STORAGE_KEY, getBaseUrl());
    }
    if (typeof storedToken === "string" && storedToken.trim()) {
      dom.tokenInput.value = storedToken.trim();
      sessionStorage.setItem(HA_TOKEN_SESSION_STORAGE_KEY, dom.tokenInput.value);
      localStorage.setItem(HA_TOKEN_STORAGE_KEY, dom.tokenInput.value);
    } else if (getToken()) {
      await mirrorToBridgeStorage(HA_TOKEN_STORAGE_KEY, getToken());
    }
    if (typeof storedAppState === "string" && storedAppState.trim()) {
      localStorage.setItem(APP_STATE_STORAGE_KEY, storedAppState);
      // Restore immediately when nothing is loaded yet, so first deploy works without manual HA import.
      if (!hasRooms(state)) {
        const restored = restoreAppState();
        if (restored) {
          applyRooms(restored.rooms, { roomId: restored.selectedRoomId, lampId: restored.selectedLampId });
          writeLog(`Restored state from bridge storage: ${state.rooms.length} rooms`);
          setStatus(t("status.savedStateLoaded"));
        }
      }
    } else if (localStorage.getItem(APP_STATE_STORAGE_KEY)) {
      await mirrorToBridgeStorage(APP_STATE_STORAGE_KEY, localStorage.getItem(APP_STATE_STORAGE_KEY) ?? "");
    }
  } catch (error) {
    writeLog(`Bridge storage read failed: ${toErrorText(error)}`);
  }
}

let saveAppStateTimer: number | null = null;

// State events can arrive in bursts (one per entity on connect), so batch the writes.
function saveAppState(): void {
  if (saveAppStateTimer !== null) return;
  saveAppStateTimer = window.setTimeout(() => {
    saveAppStateTimer = null;
    const serialized = saveAppStateToStorage(state, APP_STATE_STORAGE_KEY);
    // Mirror app state to SDK storage so it can be recovered in host-driven environments.
    void mirrorToBridgeStorage(APP_STATE_STORAGE_KEY, serialized);
  }, 400);
}

function restoreAppState(): { rooms: Room[]; selectedRoomId: string; selectedLampId: string } | null {
  return restoreAppStateFromStorage(state, APP_STATE_STORAGE_KEY);
}

function setStatus(text: string): void {
  setStatusUi(dom, text);
}

function writeLog(message: string): void {
  writeLogUi(dom, message);
}

function setBusy(value: boolean): void {
  isBusy = value;
  setBusyUi(dom, value);
}

function showWebFeedback(text: string, durationMs = 1800): void {
  showWebToastUi(dom, text, durationMs);
}

function refreshWebCommandButtons(): void {
  const commands = getEntityCommands(getSelectedLamp(state));
  renderCommandButtons(dom, commands, (cmd) => {
    void run(async () => executeSelectedCommand(cmd, "web"));
  });
}

function updateHealthState(): void {
  const roomCount = state.rooms.length;
  setHealthStateUi(dom, {
    bridge: {
      text:
        bridgeReachability === "ok"
          ? t("health.bridge.ok")
          : bridgeReachability === "bad"
            ? t("health.bridge.bad")
            : t("health.bridge.unknown"),
      level: bridgeReachability,
    },
    glasses: {
      text:
        glassesReachability === "ok"
          ? t("health.glasses.ok")
          : glassesReachability === "bad"
            ? t("health.glasses.bad")
            : t("health.glasses.unknown"),
      level: glassesReachability,
    },
    ha: {
      text:
        haReachability === "ok" ? t("health.ha.ok") : haReachability === "bad" ? t("health.ha.bad") : t("health.ha.unknown"),
      level: haReachability,
    },
    token: {
      text: hasToken() ? t("health.token.ok") : t("health.token.bad"),
      level: hasToken() ? "ok" : "bad",
    },
    rooms: {
      text: String(roomCount),
      level: roomCount > 0 ? "ok" : "unknown",
    },
  });
}

function syncSelectors(): void {
  renderRoomSelect(dom, state.favoritesRoom ? [state.favoritesRoom, ...state.rooms] : state.rooms, state.selectedRoomId);
  renderFavoritePicker(dom, state.rooms, favoriteIds, t("label.favoritesMissing"));
  renderLampSelect(dom, getSelectedRoom(state), state.selectedLampId);
  refreshWebCommandButtons();
  setSetupStateVisible(dom, !hasRooms(state));
  updateHealthState();
}

function getLampDomain(lamp: Lamp): EntityDomain {
  return lamp.domain ?? "light";
}

function getEntityCommands(lamp: Lamp | undefined): LampCommand[] {
  if (!lamp) return [];
  const domain = getLampDomain(lamp);
  return ENTITY_COMMANDS.filter(
    (cmd) => (!cmd.domains || cmd.domains.includes(domain)) && isCommandSupported(lamp, cmd)
  ).map((cmd) => ({
    ...cmd,
    label: localizeCommandLabel(cmd.id, cmd.label),
  }));
}

function getRoomCommands(room: Room | undefined): LampCommand[] {
  // Room-wide light actions would act on an arbitrary mix of favorites, so the list has none.
  if (!room || room.id === FAVORITES_ROOM_ID) return [];
  const domains = new Set(room.lamps.map((lamp) => getLampDomain(lamp)));
  return ROOM_COMMANDS.filter((cmd) => {
    if (!cmd.domains || cmd.domains.length === 0) return true;
    return cmd.domains.some((domain) => domains.has(domain));
  }).map((cmd) => ({
    ...cmd,
    label: localizeCommandLabel(cmd.id, cmd.label),
  }));
}

function hasLightRooms(): boolean {
  return state.rooms.some((room) => room.lamps.some((lamp) => getLampDomain(lamp) === "light"));
}

function isActionDomain(domain: EntityDomain): boolean {
  return ACTION_DOMAINS.includes(domain);
}

function isSceneRoom(room: Room | undefined): boolean {
  if (!room || room.lamps.length === 0) return false;
  return room.lamps.every((lamp) => isActionDomain(getLampDomain(lamp)));
}

function isLampUnavailable(lamp: Lamp): boolean {
  return getLampStateLabel(state, lamp) === "UNAVAILABLE";
}

// A fresh import from HA replaces the cached states (else rows show the last session's states
// until the room is opened); saved rooms only fill in states the cache doesn't have.
function mergeInitialEntityStates(rooms: Room[], fresh: boolean): void {
  for (const room of rooms) {
    for (const lamp of room.lamps) {
      if (!lamp.initialState) continue;
      const pending = state.pendingExpectedState[lamp.pathPrefix];
      if (fresh ? !pending || Date.now() > pending.untilTs : !state.lampStateCache[lamp.pathPrefix]) {
        state.lampStateCache[lamp.pathPrefix] = lamp.initialState;
      }
    }
  }
}

async function notifyUser(statusText: string, logText: string, toastText: string, durationMs = 1800): Promise<void> {
  setStatus(statusText);
  writeLog(logText);
  await showHeaderToast(toastText, durationMs);
}

function applyPreferredSelection(preferredRoomId: string, preferredLampId: string): void {
  const room =
    preferredRoomId === FAVORITES_ROOM_ID ? (state.favoritesRoom ?? undefined) : state.rooms.find((x) => x.id === preferredRoomId);
  if (!room) {
    // The room (or the whole Favorites list) the glasses were in is gone: back to the first screen.
    if (state.glassesMenuLevel === "lamps" || state.glassesMenuLevel === "commands") setMenuLevel("rooms");
    return;
  }
  state.selectedRoomId = room.id;
  const lamp = room.lamps.find((x) => x.id === preferredLampId);
  state.selectedLampId = lamp?.id ?? room.lamps[0]?.id ?? "";
  // The device the glasses showed commands for is gone: don't let them act on another one.
  if (!lamp && state.glassesMenuLevel === "commands") setMenuLevel(room.lamps.length > 1 ? "lamps" : "rooms");
}

function pruneLampCaches(): void {
  const valid = allLampEntityIds();
  state.lampStateCache = Object.fromEntries(Object.entries(state.lampStateCache).filter(([entityId]) => valid.has(entityId)));
  state.pendingExpectedState = Object.fromEntries(
    Object.entries(state.pendingExpectedState).filter(([entityId]) => valid.has(entityId))
  );
}

function getHeaderText(): string {
  if (isMusicLevel()) return getMusicHeaderText();
  if (!hasRooms(state)) return emptyHeaderStatus;
  if (state.glassesMenuLevel === "rooms") {
    if (haOffline) return t("header.rooms.offline");
    const lights = state.rooms.flatMap((room) => room.lamps.filter((lamp) => getLampDomain(lamp) === "light"));
    if (lights.length === 0) return t("header.rooms.home");
    const on = lights.filter((lamp) => isOnLabel(getLampStateLabel(state, lamp))).length;
    return on > 0 ? t("header.rooms.lightsOn", { count: on }) : t("header.rooms.lightsOff");
  }
  if (state.glassesMenuLevel === "lamps") {
    const room = getSelectedRoom(state);
    const summary = room ? getRoomLampSummary(room) : "";
    return truncateItem(`${room?.label ?? "-"}${summary ? ` | ${summary}` : ""}`, 58);
  }
  const selectedLamp = getSelectedLamp(state);
  if (selectedLamp && isActionDomain(getLampDomain(selectedLamp))) return t("header.commands.forScene", { lamp: selectedLamp.label });
  return t("header.commands.forLamp", {
    state: getSelectedLampStateLabel(state),
    lamp: selectedLamp?.label ?? "-",
  });
}

function setEmptyHeaderStatus(text: string): void {
  emptyHeaderStatus = text;
  if (state.glassesMenuLevel === "rooms" && !hasRooms(state)) {
    void renderHeaderStatus();
  }
}

function clearHeaderToast(): void {
  if (headerToastTimer !== null) {
    window.clearTimeout(headerToastTimer);
    headerToastTimer = null;
  }
  currentToastText = "";
  void setGlassesToastText(bridge, "");
}

function isHeaderToastActive(): boolean {
  return headerToastTimer !== null;
}

async function renderHeaderStatus(): Promise<void> {
  await setGlassesHeaderText(bridge, getHeaderText());
}

async function showHeaderToast(text: string, durationMs = 800): Promise<void> {
  clearHeaderToast();
  // Rebuild resets text containers; keep the current toast so it can be reapplied after rebuild.
  currentToastText = text;
  if (!bridge) {
    try {
      await ensureBridge({ silent: true });
    } catch {
      return;
    }
  }
  await setGlassesToastText(bridge, text);
  headerToastTimer = window.setTimeout(() => {
    clearHeaderToast();
  }, durationMs);
}

function applyOptimisticLampState(lamp: Lamp, cmd: LampCommand): void {
  const expected = cmd.optimisticState;
  if (!expected) return;
  state.lampStateCache[lamp.pathPrefix] = expected;
  state.pendingExpectedState[lamp.pathPrefix] = { expected, untilTs: Date.now() + 2500 };
  saveAppState();
}

function applyLampStateSample(entityId: string, normalizedState: string): boolean {
  const pending = state.pendingExpectedState[entityId];
  if (!pending) {
    state.lampStateCache[entityId] = normalizedState;
    saveAppState();
    return true;
  }

  if (Date.now() > pending.untilTs) {
    delete state.pendingExpectedState[entityId];
    state.lampStateCache[entityId] = normalizedState;
    saveAppState();
    return true;
  }

  if (normalizedState === pending.expected || normalizedState.startsWith(`${pending.expected} `)) {
    delete state.pendingExpectedState[entityId];
    state.lampStateCache[entityId] = normalizedState;
    saveAppState();
    return true;
  }

  return false;
}

async function refreshSelectedLampState(updateHeader = false): Promise<void> {
  const lamp = getSelectedLamp(state);
  if (!lamp) return;
  const next = await fetchLampState(getBaseUrl(), getToken(), useHaProxy, lamp);
  if (next) applyLampStateSample(lamp.pathPrefix, next);
  if (updateHeader && state.glassesMenuLevel === "commands") {
    await renderHeaderStatus();
  }
}

async function refreshRoomLampStates(): Promise<void> {
  const room = getSelectedRoom(state);
  if (!room) return;
  await Promise.all(
    room.lamps.map(async (lamp) => {
      const next = await fetchLampState(getBaseUrl(), getToken(), useHaProxy, lamp);
      if (next) applyLampStateSample(lamp.pathPrefix, next);
    })
  );
}

async function refreshVisibleLampStates(updateUi = false): Promise<void> {
  if (state.glassesMenuLevel === "lamps") {
    await refreshRoomLampStates();
    // Avoid list rebuild while user is in lamp list; rebuild resets selection to first item on host side.
    return;
  }
  if (state.glassesMenuLevel === "commands") {
    await refreshSelectedLampState(false);
    if (updateUi && !isHeaderToastActive()) {
      await renderHeaderStatus();
    }
  }
}

async function testHomeAssistantConnection(): Promise<void> {
  if (!hasBaseUrl()) {
    await notifyUser(
      t("status.homeAssistantUrlMissing"),
      t("status.homeAssistantUrlMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantUrlMissing") }),
      1600
    );
    haReachability = "bad";
    updateHealthState();
    return;
  }
  if (!hasToken()) {
    await notifyUser(
      t("status.homeAssistantTokenMissing"),
      t("status.homeAssistantTokenMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantTokenMissing") }),
      1600
    );
    haReachability = "bad";
    updateHealthState();
    return;
  }

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(haApiUrl(getBaseUrl(), useHaProxy, "/api/"), {
      method: "GET",
      headers: { Authorization: `Bearer ${getToken()}` },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(await describeHttpError(response));
    haReachability = "ok";
    updateHealthState();
    await notifyUser(t("status.haConnectionOk"), t("log.connectionTestOk"), t("toast.haReachable"), 1300);
  } catch (error) {
    const reason = toErrorText(error);
    const friendly = mapHaErrorToUserMessage(reason);
    haReachability = "bad";
    updateHealthState();
    await notifyUser(
      t("status.haConnectionFail"),
      `${t("status.haConnectionFail")}: ${reason}`,
      t("toast.errorPrefix", { text: friendly }),
      2000
    );
  } finally {
    window.clearTimeout(timeout);
  }
}

async function confirmLampStateAfterCommand(lamp: Lamp): Promise<void> {
  const waits = [250, 450, 700];
  for (const waitMs of waits) {
    await new Promise((resolve) => window.setTimeout(resolve, waitMs));
    const sample = await fetchLampState(getBaseUrl(), getToken(), useHaProxy, lamp);
    if (!sample) continue;
    const applied = applyLampStateSample(lamp.pathPrefix, sample);
    if (applied && state.glassesMenuLevel === "commands") {
      await renderHeaderStatus();
    }
  }
}

function allLampEntityIds(): Set<string> {
  const ids = new Set<string>();
  for (const room of state.rooms) {
    for (const lamp of room.lamps) ids.add(lamp.pathPrefix);
  }
  return ids;
}

function scheduleUiRefreshFromStateEvent(entityId: string): void {
  if (!hasRooms(state) || state.glassesMenuLevel === "rooms") return;
  if (state.glassesMenuLevel === "lamps") {
    const room = getSelectedRoom(state);
    if (!room || !room.lamps.some((x) => x.pathPrefix === entityId)) return;
  }
  if (state.glassesMenuLevel === "commands") {
    const current = getSelectedLamp(state);
    if (!current || current.pathPrefix !== entityId) return;
  }
  if (uiRefreshTimer !== null) return;
  uiRefreshTimer = window.setTimeout(() => {
    uiRefreshTimer = null;
    // Rebuilding the device list would move the cursor to the top: update the header's summary only.
    if ((state.glassesMenuLevel === "lamps" || state.glassesMenuLevel === "commands") && !isHeaderToastActive()) {
      void renderHeaderStatus();
    }
  }, 120);
}

const stateSync = createHaStateSync({
  getBaseUrl,
  getToken,
  getEntityIds: allLampEntityIds,
  onStateChanged: (entityId, normalizedState) => {
    const applied = applyLampStateSample(entityId, normalizedState);
    if (applied) scheduleUiRefreshFromStateEvent(entityId);
  },
  onFallbackPoll: async () => {
    await refreshVisibleLampStates(true);
  },
  onLog: writeLog,
});

function startStateSync(): void {
  stateSync.start();
}

function stopStateSync(): void {
  clearHeaderToast();
  stateSync.stop();
  if (uiRefreshTimer !== null) {
    window.clearTimeout(uiRefreshTimer);
    uiRefreshTimer = null;
  }
}

async function ensureBridge(options?: { silent?: boolean }): Promise<EvenAppBridge> {
  if (bridge) return bridge;
  const silent = options?.silent === true;

  if (!silent) setStatus(t("status.connectingBridge"));
  bridge = await waitForEvenAppBridge();
  bridgeReachability = "ok";
  updateHealthState();
  // Pull persisted values from SDK storage before wiring UI interactions.
  await hydrateStorageFromBridge();
  if (!silent) {
    setStatus(t("status.bridgeConnected"));
    writeLog(t("log.bridgeReady"));
  }

  bridge.onDeviceStatusChanged((status) => {
    const connected = status.connectType === DeviceConnectType.Connected;
    glassesReachability = connected ? "ok" : "bad";
    updateHealthState();
    const battery = status.batteryLevel ?? "n/a";
    setStatus(t("status.deviceInfo", { connectType: String(status.connectType), battery: String(battery) }));
    writeLog(`deviceStatusChanged (connected=${connected}, battery=${battery})`);
  });

  bridge.onEvenHubEvent((event) => {
    if (event.sysEvent) {
      const sysType = String(event.sysEvent.eventType ?? "").toUpperCase();
      writeLog(`glasses sysEvent: type=${sysType || "-"}`);
      if (sysType === "DOUBLE_CLICK_EVENT" || sysType === "DOUBLECLICK_EVENT" || sysType === "3") {
        handleDoubleClick();
        return;
      }
    }

    if (!event.listEvent) return;
    if (!state.glassesUiCreated) return;
    const index = event.listEvent.currentSelectItemIndex ?? -1;
    const itemNameRaw = (event.listEvent.currentSelectItemName ?? "").trim();
    const itemName = itemNameRaw === "-" ? "" : itemNameRaw;
    const containerId = event.listEvent.containerID;
    const containerName = String(event.listEvent.containerName ?? "").trim();
    // Some simulator builds report inconsistent container IDs; prefer strict name match when available.
    if (containerId !== undefined && containerId !== APP_LIST_CONTAINER_ID && !containerName) return;
    if (containerName && containerName !== APP_LIST_CONTAINER_NAME) return;
    const eventType = event.listEvent.eventType;
    if (index >= 0 && index !== lastKnownListIndex) {
      lastKnownListIndex = index;
      lastListIndexChangeTs = Date.now();
    } else if (index >= 0) {
      lastKnownListIndex = index;
    }
    if ((eventType === undefined || eventType === null) && Date.now() < suppressListEventUntilTs) return;
    writeLog(`glasses listEvent: index=${index}, item=${itemName || "-"}, type=${String(eventType ?? "undefined")}`);

    if (
      eventType === OsEventTypeList.DOUBLE_CLICK_EVENT ||
      String(eventType ?? "").toUpperCase() === "DOUBLE_CLICK_EVENT" ||
      String(eventType ?? "") === "3"
    ) {
      handleDoubleClick();
      return;
    }

    const eventTypeText = String(eventType ?? "");
    const isClickLike =
      eventType === OsEventTypeList.CLICK_EVENT || eventTypeText === "CLICK_EVENT" || eventTypeText === "0";
    // Some runtimes emit undefined event types for click.
    if (eventType === undefined || eventType === null) {
      const fallbackIndex = index >= 0 ? index : 0;
      if (isLoopbackHost) {
        void run(async () => handleGlassesSelection(fallbackIndex, itemName));
        return;
      }
      const now = Date.now();
      const isStableIndex = now - lastListIndexChangeTs >= 140;
      const cooldownOk = now - lastUndefinedClickDispatchTs >= 280;
      const hasNamedItem = itemName.length > 0;
      if ((hasNamedItem || isStableIndex) && cooldownOk && fallbackIndex >= 0) {
        lastUndefinedClickDispatchTs = now;
        void run(async () => handleGlassesSelection(fallbackIndex, itemName));
      }
      return;
    }
    if (!isClickLike) return;
    void run(async () => handleGlassesSelection(index, itemName));
  });

  try {
    const [user, device] = await Promise.all([bridge.getUserInfo(), bridge.getDeviceInfo()]);
    writeLog(`user: ${user.name} (${user.uid})`);
    writeLog(`device: ${device?.model ?? "unknown"} / ${device?.sn ?? "n/a"}`);
  } catch (error) {
    writeLog(`initial metadata fetch failed: ${String(error)}`);
  }

  return bridge;
}

let lastDoubleClickTs = 0;
let navBusy = false;

// Some hosts report one double-click as both a sys event and a list event; act on it once.
// Back/exit must also work while a command is still waiting on a slow connection, so it
// doesn't go through run()'s busy lock.
function handleDoubleClick(): void {
  const now = Date.now();
  if (now - lastDoubleClickTs < 400) return;
  lastDoubleClickTs = now;
  void runNav(async () => {
    if (state.glassesMenuLevel === "rooms") {
      await shutdownPageFromGesture();
      return;
    }
    await goBackOneLevel();
  });
}

async function runNav(action: () => Promise<void>): Promise<void> {
  if (navBusy) return;
  navBusy = true;
  try {
    await action();
  } catch (error) {
    writeLog(`navigation error: ${toErrorText(error)}`);
  } finally {
    navBusy = false;
  }
}

async function ensureBridgeSilent(): Promise<void> {
  try {
    await ensureBridge({ silent: true });
  } catch (error) {
    bridgeReachability = "bad";
    updateHealthState();
    writeLog(`bridge init skipped: ${toErrorText(error)}`);
  }
}

async function autoStartupFlow(): Promise<void> {
  await ensureBridgeSilent();

  // Only auto-discover in dev: a packaged app can reach only its whitelisted (remote) URL anyway.
  if (!hasBaseUrl() && useHaProxy) {
    const url = await discoverHomeAssistant(useHaProxy);
    if (url) {
      dom.baseUrlInput.value = url;
      persistConfigDraft();
      updateHealthState();
      writeLog(`Auto-discovered HA: ${url}`);
    }
  }

  const restoredFromStorage = hasRooms(state) || visibleMusicPlayers().length > 0;
  if (!restoredFromStorage && hasBaseUrl() && hasToken()) {
    await loadRoomsFromHomeAssistantAction();
  }

  // Deploy even with nothing loaded: the glasses then say what is missing and offer a retry,
  // instead of staying blank.
  if (!hasBaseUrl() || !hasToken()) setEmptyHeaderStatus(t("header.setup"));
  if (bridgeReachability === "ok") await deployLampUi();

  // Saved rooms show instantly; then pick up devices renamed, added or removed in HA since last time.
  if (restoredFromStorage && hasBaseUrl() && hasToken()) {
    await loadRoomsFromHomeAssistantAction({ silent: true });
  }
}

// What a room row says after its name: lights on, the state of a room's only device, or how many
// devices are on. Unavailable devices don't count, and a room where all are unavailable says so.
function getRoomLampSummary(room: Room): string {
  if (isSceneRoom(room)) return String(room.lamps.length);
  const reachable = room.lamps.filter((lamp) => !isLampUnavailable(lamp));
  if (reachable.length === 0) return t("summary.unavailable");
  const lightLamps = reachable.filter((lamp) => getLampDomain(lamp) === "light");
  if (lightLamps.length > 0) {
    const on = lightLamps.filter((lamp) => isOnLabel(getLampStateLabel(state, lamp))).length;
    return t("summary.lightsOn", { on, total: lightLamps.length });
  }
  const labels = reachable.map((lamp) => getLampStateLabel(state, lamp));
  if (labels.length === 1) return labels[0] === "UNKNOWN" ? "" : labels[0].replace(/ \(.*\)$/, "").toLowerCase();
  const active = labels.filter((x) => isOnLabel(x) || /^(OPEN|UNLOCKED|PLAYING)/.test(x)).length;
  return active > 0 ? t("summary.active", { count: active }) : t("summary.allOff");
}

// The rows after the rooms on the first screen, in order; "Reload HA data" always comes last.
function getRootTail(): ("music" | "all_off" | "refresh")[] {
  const tail: ("music" | "all_off" | "refresh")[] = [];
  if (visibleMusicPlayers().length > 0) tail.push("music");
  if (hasLightRooms()) tail.push("all_off");
  tail.push("refresh");
  return tail;
}

function getMenuItems(): string[] {
  if (isMusicLevel()) return getMusicMenuItems();
  const selectedLamp = getSelectedLamp(state);
  const selectedRoom = getSelectedRoom(state);
  const globalActions = getRootTail()
    .filter((x) => x !== "refresh")
    .map((x) => (x === "music" ? musicRowLabel() : t("menu.allOff")));
  const items = buildMenuItems(
    state.rooms,
    state.glassesMenuLevel,
    selectedRoom,
    (lamp) => (isActionDomain(getLampDomain(lamp)) ? "" : getLampStateLabel(state, lamp)),
    getEntityCommands(selectedLamp).map((x) => x.label),
    getRoomCommands(selectedRoom).map((x) => x.label),
    t("menu.refreshHa"),
    getRoomLampSummary,
    globalActions
  );
  // Favorites lead the first screen, so the most used devices are one click away.
  if (state.glassesMenuLevel === "rooms" && state.favoritesRoom) {
    items.unshift(`${t("menu.favorites")} (${state.favoritesRoom.lamps.length})`);
  }
  // Offline, a retry goes first: a redraw puts the cursor there, so retrying again is one click.
  if (state.glassesMenuLevel === "rooms" && haOffline) {
    if (hasRooms(state)) items.unshift(t("menu.retry"));
    else items[0] = t("menu.retry"); // in place of "No rooms loaded"; a click there retries too
  }
  return items;
}

async function renderGlassesMenuUi(): Promise<void> {
  const b = await ensureBridge();
  if (state.glassesMenuLevel === "music_player") musicShownActions = getMusicPlayerActions();
  if (state.glassesMenuLevel === "music_group") musicShownCandidates = groupCandidates();
  const created = await renderGlassesMenu(
    b,
    getHeaderText(),
    getVisibleMenu().visible,
    state.glassesUiCreated,
    currentToastText
  );
  if (!state.glassesUiCreated && !created) {
    writeLog(t("log.startupContainerFailed"));
    setStatus(t("status.uiBuildFailed"));
    return;
  }
  state.glassesUiCreated = created;
  // Ignore host list-events briefly after rebuild to avoid stale carry-over events from previous menu level.
  suppressListEventUntilTs = Date.now() + 260;
}

async function executeSelectedCommand(cmd: LampCommand, source: "web" | "glasses"): Promise<void> {
  const room = getSelectedRoom(state);
  const lamp = getSelectedLamp(state);
  if (!room || !lamp) {
    await notifyUser(t("status.noLampSelected"), t("status.noLampSelected"), t("toast.noLamp"));
    return;
  }
  if (isLampUnavailable(lamp)) {
    await notifyUser(t("status.lampOffline"), `${lamp.label} ${t("status.lampOffline")}`, t("toast.lampOffline"), 1500);
    return;
  }

  if (!hasBaseUrl()) {
    haReachability = "bad";
    updateHealthState();
    await notifyUser(
      t("status.homeAssistantUrlMissing"),
      t("status.homeAssistantUrlMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantUrlMissing") }),
      1600
    );
    return;
  }

  const token = getToken();
  if (!token) {
    haReachability = "bad";
    updateHealthState();
    await notifyUser(
      t("status.homeAssistantTokenMissing"),
      t("status.homeAssistantTokenMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantTokenMissing") }),
      1600
    );
    return;
  }

  let extra: Record<string, unknown> | undefined;
  if (cmd.temperatureStep !== undefined) {
    // HA has no relative temperature service, so read the current target first.
    const current = await fetchEntityState(getBaseUrl(), token, useHaProxy, lamp.pathPrefix).catch(() => null);
    extra = current ? climateStepData(current.attributes, cmd.temperatureStep) : undefined;
    if (!extra) {
      await notifyUser(t("status.noTargetTemp"), `${lamp.label}: ${t("status.noTargetTemp")}`, t("status.noTargetTemp"), 1600);
      return;
    }
  }

  const request = buildHaRequest(getBaseUrl(), useHaProxy, lamp, cmd, extra);
  const title = `${room.label} / ${lamp.label} / ${cmd.label}`;
  writeLog(`trigger[${source}] ${title} -> ${request.url}`);
  setStatus(t("status.sending", { title }));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });
    const stateText = response.ok ? "OK" : mapHaErrorToUserMessage(await describeHttpError(response));
    const result = `${lamp.label}: ${cmd.label} -> ${stateText}`;
    writeLog(result);
    setStatus(result);
    if (response.ok) {
      haReachability = "ok";
      updateHealthState();
      applyOptimisticLampState(lamp, cmd);
      await renderHeaderStatus();
      void confirmLampStateAfterCommand(lamp).catch((error) => writeLog(`state check failed: ${toErrorText(error)}`));
    } else {
      haReachability = "bad";
      updateHealthState();
    }
    showWebFeedback(`${cmd.label}: ${stateText}`, 1800);
    await showHeaderToast(`${cmd.label}: ${stateText}`, 1200);
  } catch (error) {
    const reason = toErrorText(error);
    const friendly = mapHaErrorToUserMessage(reason);
    haReachability = "bad";
    updateHealthState();
    const result = `${lamp.label}: ${cmd.label} -> ${friendly}`;
    writeLog(`${result} (${reason})`);
    setStatus(result);
    showWebFeedback(`${cmd.label}: ${friendly}`, 2200);
    await showHeaderToast(`${cmd.label}: ${friendly}`, 1600);
    void refreshSelectedLampState(true).catch(() => undefined);
  } finally {
    clearTimeout(timeout);
  }
}

// HA has no relative temperature service: shift the single target, or both ends of a heat/cool range,
// and keep the result inside the device's min/max.
function climateStepData(attributes: Record<string, unknown>, step: number): Record<string, unknown> | undefined {
  const min = typeof attributes.min_temp === "number" ? attributes.min_temp : -Infinity;
  const max = typeof attributes.max_temp === "number" ? attributes.max_temp : Infinity;
  const clamp = (value: number) => Math.min(max, Math.max(min, value));
  const target = attributes.temperature;
  if (typeof target === "number") return { temperature: clamp(target + step) };
  const low = attributes.target_temp_low;
  const high = attributes.target_temp_high;
  if (typeof low === "number" && typeof high === "number") {
    return { target_temp_low: clamp(low + step), target_temp_high: clamp(high + step) };
  }
  return undefined;
}

async function executeRoomCommand(cmd: LampCommand, source: "web" | "glasses"): Promise<void> {
  const room = getSelectedRoom(state);
  if (!room) return;
  if (!hasBaseUrl()) {
    haReachability = "bad";
    updateHealthState();
    await notifyUser(
      t("status.homeAssistantUrlMissing"),
      t("status.homeAssistantUrlMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantUrlMissing") }),
      1600
    );
    return;
  }
  if (!hasToken()) {
    haReachability = "bad";
    updateHealthState();
    await notifyUser(
      t("status.homeAssistantTokenMissing"),
      t("status.homeAssistantTokenMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantTokenMissing") }),
      1600
    );
    return;
  }

  const activeEntities = room.lamps.filter((lamp) => !isLampUnavailable(lamp));
  const targeted = activeEntities.filter((lamp) => {
    if (!cmd.domains || cmd.domains.length === 0) return true;
    return cmd.domains.includes(getLampDomain(lamp));
  });
  if (targeted.length === 0) {
    await notifyUser(t("status.noMatchingDevices"), t("status.noMatchingDevices"), t("toast.noTargets"), 1500);
    return;
  }

  const byDomain = new Map<string, Lamp[]>();
  for (const lamp of targeted) {
    const key = getLampDomain(lamp);
    byDomain.set(key, [...(byDomain.get(key) ?? []), lamp]);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const token = getToken();
    const requests = Array.from(byDomain.entries()).map(async ([domain, lamps]) => {
      const request = buildHaRequestForEntityIds(
        getBaseUrl(),
        useHaProxy,
        domain as EntityDomain,
        lamps.map((x) => x.pathPrefix),
        cmd
      );
      const response = await fetch(request.url, {
        method: request.method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request.body),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(await describeHttpError(response));
      return lamps;
    });
    const groups = await Promise.all(requests);
    haReachability = "ok";
    updateHealthState();
    // Dimming can switch a light off, so only plain on/off and "brighter" are safe to predict.
    const predicted =
      cmd.service === "turn_off" ? "OFF" : cmd.service === "turn_on" && (cmd.brightnessStepPct ?? 0) >= 0 ? "ON" : null;
    if (predicted) {
      for (const lamps of groups) {
        for (const lamp of lamps) {
          state.lampStateCache[lamp.pathPrefix] = predicted;
        }
      }
      saveAppState();
      await renderHeaderStatus();
    }
    showWebFeedback(`${cmd.label}: OK`, 1800);
    await showHeaderToast(`${cmd.label}: OK`, 1200);
    writeLog(`trigger[${source}] ${room.label} / ${cmd.label} -> OK (${targeted.length} entities)`);
    setStatus(`${room.label}: ${cmd.label} -> OK`);
  } catch (error) {
    const reason = toErrorText(error);
    const friendly = mapHaErrorToUserMessage(reason);
    haReachability = "bad";
    updateHealthState();
    await notifyUser(
      t("status.roomCommandFailed"),
      `${room.label}: ${cmd.label} (${reason})`,
      t("toast.errorPrefix", { text: friendly }),
      2000
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function executeGlobalAllOff(): Promise<void> {
  if (!hasBaseUrl() || !hasToken()) return;
  const allLights = state.rooms.flatMap((room) =>
    room.lamps.filter((lamp) => getLampDomain(lamp) === "light" && !isLampUnavailable(lamp))
  );
  if (allLights.length === 0) return;
  const entityIds = allLights.map((lamp) => lamp.pathPrefix);
  const cmd: LampCommand = { id: "all_off", label: t("menu.allOff"), service: "turn_off" };
  const request = buildHaRequestForEntityIds(getBaseUrl(), useHaProxy, "light", entityIds, cmd);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (response.ok) {
      for (const lamp of allLights) state.lampStateCache[lamp.pathPrefix] = "OFF";
      haReachability = "ok";
      saveAppState();
      updateHealthState();
      await renderHeaderStatus();
      showWebFeedback(t("toast.allOff"), 1800);
      await showHeaderToast(t("toast.allOff"), 1200);
      writeLog(`trigger[glasses] ${t("menu.allOff")} -> OK (${allLights.length} entities)`);
      setStatus(`${t("menu.allOff")} -> OK`);
    } else {
      throw new Error(await describeHttpError(response));
    }
  } catch (error) {
    clearTimeout(timeout);
    const reason = toErrorText(error);
    const friendly = mapHaErrorToUserMessage(reason);
    haReachability = "bad";
    updateHealthState();
    await notifyUser(t("status.roomCommandFailed"), `${t("menu.allOff")} (${reason})`, t("toast.errorPrefix", { text: friendly }), 2000);
  }
}

async function goBackOneLevel(): Promise<void> {
  if (isMusicLevel()) {
    await musicGoBack();
    return;
  }
  if (!hasRooms(state)) return;
  if (state.glassesMenuLevel === "commands") {
    const room = getSelectedRoom(state);
    if (!room) return;
    if (room.lamps.length <= 1) {
      setMenuLevel("rooms");
      stopStateSync();
    } else {
      setMenuLevel("lamps");
      startStateSync();
      await refreshVisibleStatesBriefly();
    }
    await renderGlassesMenuUi();
    return;
  }
  if (state.glassesMenuLevel === "lamps") {
    stopStateSync();
    setMenuLevel("rooms");
    await renderGlassesMenuUi();
  }
}

// For risky actions: the first click only arms the action (and says so); a second click within 4 s runs it.
async function needsSecondClick(key: string, label: string): Promise<boolean> {
  if (pendingConfirm?.key === key && Date.now() <= pendingConfirm.untilTs) {
    pendingConfirm = null;
    return false;
  }
  pendingConfirm = { key, untilTs: Date.now() + 4000 };
  await showHeaderToast(t("toast.clickToConfirm", { action: label }), 4000);
  return true;
}

async function handleGlassesSelection(rawIndex: number, itemName: string): Promise<void> {
  if (rawIndex < 0 && !itemName) return;
  const normalizedItemName = itemName === "-" ? "" : itemName;
  const menuItems = getMenuItems();
  const { visible, slots } = getVisibleMenu();
  const visibleIdx = resolveMenuIndexFromEvent(rawIndex, normalizedItemName, visible);
  const slot = slots[visibleIdx];
  writeLog(`resolved menu index: raw=${rawIndex}, resolved=${visibleIdx} (${String(slot)}), level=${state.glassesMenuLevel}`);
  if (slot === undefined) return;
  if (slot === "prev" || slot === "next") {
    menuPage += slot === "next" ? 1 : -1;
    await renderGlassesMenuUi();
    return;
  }
  const idx = slot;

  if (isMusicLevel()) {
    await handleMusicSelection(idx);
    return;
  }

  if (state.glassesMenuLevel === "rooms") {
    const tail = getRootTail();
    const tailAction = idx >= menuItems.length - tail.length ? tail[idx - (menuItems.length - tail.length)] : undefined;
    if (tailAction === "refresh") {
      writeLog(t("log.refreshFromMenu"));
      await loadRoomsFromHomeAssistantAction();
      setMenuLevel("rooms");
      await renderGlassesMenuUi();
      return;
    }
    if (tailAction === "all_off") {
      // Switching off every light in the house is one stray click away, so ask twice.
      if (await needsSecondClick("all_off", t("menu.allOff"))) return;
      await executeGlobalAllOff();
      return;
    }
    if (tailAction === "music") {
      await openMusic();
      return;
    }
    const retryRow = haOffline && hasRooms(state);
    if (retryRow && idx === 0) {
      await loadRoomsFromHomeAssistantAction();
      await renderGlassesMenuUi();
      return;
    }
    const head = (retryRow ? 1 : 0) + (state.favoritesRoom ? 1 : 0);
    const room = state.favoritesRoom && idx === head - 1 ? state.favoritesRoom : state.rooms[idx - head];
    if (!room) {
      // The "No rooms loaded" row: retry, like the row below it.
      if (hasRooms(state)) return;
      await loadRoomsFromHomeAssistantAction();
      await renderGlassesMenuUi();
      return;
    }
    state.selectedRoomId = room.id;
    state.selectedLampId = room.lamps[0]?.id ?? "";
    syncSelectors();
    saveAppState();
    if (room.lamps.length <= 1 && !isSceneRoom(room)) {
      setMenuLevel("commands");
      suppressCommandSelectionUntilTs = Date.now() + 400;
      startStateSync();
      await refreshVisibleStatesBriefly();
    } else {
      setMenuLevel("lamps");
      startStateSync();
      await refreshVisibleStatesBriefly();
    }
    await renderGlassesMenuUi();
    return;
  }

  if (state.glassesMenuLevel === "lamps") {
    const room = getSelectedRoom(state);
    if (!room) return;
    const roomCommands = getRoomCommands(room);
    if (idx < roomCommands.length) {
      const roomCmd = roomCommands[idx];
      if (!roomCmd) return;
      await executeRoomCommand(roomCmd, "glasses");
      return;
    }
    const lamp = room.lamps[idx - roomCommands.length];
    if (!lamp) return;
    state.selectedLampId = lamp.id;
    syncSelectors();
    saveAppState();
    // Scenes and scripts have a single action, so run it straight from the list.
    if (isActionDomain(getLampDomain(lamp))) {
      const [action] = getEntityCommands(lamp);
      if (action) await executeSelectedCommand(action, "glasses");
      return;
    }
    setMenuLevel("commands");
    suppressCommandSelectionUntilTs = Date.now() + 400;
    startStateSync();
    await refreshVisibleStatesBriefly();
    await renderGlassesMenuUi();
    return;
  }

  if (Date.now() < suppressCommandSelectionUntilTs) {
    writeLog("ignored command selection during transition guard window");
    return;
  }
  const cmd = getEntityCommands(getSelectedLamp(state))[idx];
  if (!cmd) return;
  if (cmd.confirm && (await needsSecondClick(`${state.selectedLampId}:${cmd.id}`, cmd.label))) return;
  await executeSelectedCommand(cmd, "glasses");
}

// ---- Music Assistant ----

function loadSavedMusicPlayers(): MusicPlayer[] {
  try {
    return parseMusicPlayers(localStorage.getItem(MUSIC_PLAYERS_STORAGE_KEY) ?? "[]");
  } catch {
    return [];
  }
}

function saveMusicPlayers(): void {
  const serialized = JSON.stringify(
    musicPlayers.map((p) => ({ entity_id: p.entityId, name: p.name, area: p.area, entry: p.entry }))
  );
  localStorage.setItem(MUSIC_PLAYERS_STORAGE_KEY, serialized);
  void mirrorToBridgeStorage(MUSIC_PLAYERS_STORAGE_KEY, serialized);
}

// "Music (1 playing)" once a speaker is known to play, else the number of speakers.
function musicRowLabel(): string {
  const players = visibleMusicPlayers();
  const playing = players.filter((p) => (musicPlayerStates[p.entityId]?.state ?? p.state) === "playing").length;
  return `${t("menu.music")} (${playing > 0 ? t("music.playingCount", { count: playing }) : players.length})`;
}

function visibleMusicPlayers(): MusicPlayer[] {
  return dom.includeMusicEl.checked ? musicPlayers : [];
}

function isMusicLevel(level: MenuLevel = state.glassesMenuLevel): boolean {
  return level.startsWith("music_");
}

function getMusicPlayer(): MusicPlayer | undefined {
  return musicPlayers.find((p) => p.entityId === musicPlayerId);
}

function musicConn() {
  return { baseUrl: getBaseUrl(), token: getToken(), isLocalDev: useHaProxy };
}

function musicViewLabel(view: LibraryView): string {
  return t(`music.view.${view.id}` as Parameters<typeof t>[0]);
}

// Loading players never fails the room import: without Music Assistant (or with an older HA)
// the Music row simply stays away, and a failed run keeps the last known players.
async function refreshMusicPlayers(token: string): Promise<void> {
  if (!dom.includeMusicEl.checked) return;
  try {
    musicPlayers = await loadMusicPlayers({ baseUrl: getBaseUrl(), token, isLocalDev: useHaProxy });
    const ids = new Set(musicPlayers.map((p) => p.entityId));
    musicPlayerStates = Object.fromEntries(Object.entries(musicPlayerStates).filter(([id]) => ids.has(id)));
    saveMusicPlayers();
    writeLog(`Music Assistant players: ${musicPlayers.length}`);
  } catch (error) {
    writeLog(`Music Assistant players not loaded: ${toErrorText(error)}`);
  }
}

type MusicAction = { id: string; label: string };

// Fixed rows, so a volume or shuffle change doesn't rebuild the list and move the cursor;
// what changes (track, volume, shuffle) is in the header.
function getMusicPlayerActions(): MusicAction[] {
  const attrs = musicPlayerState?.attributes ?? {};
  const can = (bits: number) => supportsAny(attrs, bits);
  const actions: MusicAction[] = [];
  if (can(MEDIA_FEATURE.pause | MEDIA_FEATURE.play)) actions.push({ id: "play_pause", label: t("music.playPause") });
  if (can(MEDIA_FEATURE.next)) actions.push({ id: "next", label: t("music.next") });
  if (can(MEDIA_FEATURE.previous)) actions.push({ id: "previous", label: t("music.previous") });
  if (can(MEDIA_FEATURE.volumeSet | MEDIA_FEATURE.volumeStep)) {
    actions.push({ id: "volume_up", label: t("music.volumeUp") }, { id: "volume_down", label: t("music.volumeDown") });
  }
  if (can(MEDIA_FEATURE.shuffle)) actions.push({ id: "shuffle", label: t("music.shuffle") });
  for (const view of LIBRARY_VIEWS) actions.push({ id: `view:${view.id}`, label: musicViewLabel(view) });
  if (musicPlayers.length > 1) actions.push({ id: "move_here", label: t("music.moveHere") });
  if (musicPlayers.length > 1 && canGroup(attrs)) actions.push({ id: "group", label: t("music.group") });
  // Shown only while grouped, so its row comes last and doesn't shift the rows above.
  if (isGrouped(musicPlayerId, attrs)) {
    const leads = groupLeader(musicPlayerId, attrs) === musicPlayerId;
    actions.push({ id: "leave_group", label: t(leads ? "music.ungroup" : "music.leaveGroup") });
  }
  return actions;
}

function musicStateLabel(entityId: string): string {
  const s = musicPlayerStates[entityId];
  if (!s) return "";
  const lower = s.state.toLowerCase();
  return lower === "unknown" ? "" : lower.toUpperCase().replace(/_/g, " ");
}

function getMusicMenuItems(): string[] {
  switch (state.glassesMenuLevel) {
    case "music_players":
      return visibleMusicPlayers().map((p) => {
        const label = musicStateLabel(p.entityId);
        if (!label) return p.name;
        return fitRow(p.name, ` [${label}]`);
      });
    case "music_player":
      return musicShownActions.map((a) => a.label);
    case "music_library":
      return musicItems.length > 0 ? musicItems.map(musicItemLabel) : [t("music.empty")];
    case "music_transfer":
      return musicTransferSources.map((p) => {
        const s = musicPlayerStates[p.entityId];
        return s ? `${p.name}: ${nowPlayingLabel(s.state, s.attributes)}` : p.name;
      });
    case "music_group": {
      const members = currentGroupMembers();
      return musicShownCandidates.map((p) => {
        const off = musicPlayerStates[p.entityId]?.state === "unavailable" ? ` (${t("music.unavailable")})` : "";
        return `${members.includes(p.entityId) ? "[x]" : "[ ]"} ${p.name}${off}`;
      });
    }
    default:
      return [];
  }
}

function getMusicHeaderText(): string {
  const player = getMusicPlayer();
  let text: string;
  switch (state.glassesMenuLevel) {
    case "music_players":
      text = t("header.music.players", { count: visibleMusicPlayers().length });
      break;
    case "music_player": {
      const attrs = musicPlayerState?.attributes ?? {};
      const volume = volumePercent(attrs);
      const grouped = groupMembers(attrs).filter((m) => m !== musicPlayerId).length;
      const extras = [
        grouped > 0 ? t("music.groupedShort", { count: grouped }) : "",
        volume === undefined ? "" : `${volume}%`,
        attrs.shuffle === true ? t("music.shuffleShort") : "",
      ].filter(Boolean);
      const now = musicPlayerState ? nowPlayingLabel(musicPlayerState.state, attrs) : "";
      text = `${player?.name ?? "-"}${extras.length ? ` (${extras.join(", ")})` : ""}${now ? ` | ${now}` : ""}`;
      break;
    }
    case "music_library":
      text = `${player?.name ?? "-"} | ${musicView ? musicViewLabel(musicView) : ""}`;
      break;
    case "music_transfer":
      text = `${t("music.moveHere")}: ${player?.name ?? "-"}`;
      break;
    case "music_group":
      text = t("music.groupHeader", { player: player?.name ?? "-" });
      break;
    default:
      text = "";
  }
  // The header is one line about 56 Latin characters wide; past that it is clipped mid-letter.
  return truncateItem(text, 58);
}

// The speakers in the open speaker's group, read from the group leader (members can lag behind).
function currentGroupMembers(): string[] {
  const attrs = musicPlayerState?.attributes ?? {};
  const leader = groupLeader(musicPlayerId, attrs);
  const leaderAttrs = musicPlayerStates[leader]?.attributes ?? attrs;
  const members = groupMembers(leaderAttrs);
  return members.length > 0 ? members : groupMembers(attrs);
}

// The other speakers that can join a group (or are in this one already).
function groupCandidates(): MusicPlayer[] {
  const members = currentGroupMembers();
  return musicPlayers.filter(
    (p) => p.entityId !== musicPlayerId && (members.includes(p.entityId) || canGroup(musicPlayerStates[p.entityId]?.attributes ?? {}))
  );
}

async function fetchMusicState(entityId: string): Promise<void> {
  const result = await fetchEntityState(getBaseUrl(), getToken(), useHaProxy, entityId);
  if (!result) return;
  musicPlayerStates[entityId] = result;
  if (entityId === musicPlayerId) musicPlayerState = result;
}

// Never let a slow link hold up the screen: wait at most 1.2 s, the rest fills in later.
async function fetchMusicStatesBriefly(entityIds: string[]): Promise<void> {
  const all = Promise.all(entityIds.map((id) => fetchMusicState(id).catch(() => undefined)));
  await Promise.race([all, new Promise((resolve) => window.setTimeout(resolve, 1200))]);
}

function stopMusicPoll(): void {
  if (musicPollTimer !== null) {
    window.clearInterval(musicPollTimer);
    musicPollTimer = null;
  }
}

// The header follows the track while the player screen is open.
function startMusicPoll(): void {
  stopMusicPoll();
  musicPollTimer = window.setInterval(() => {
    if (state.glassesMenuLevel !== "music_player" || !musicPlayerId) return stopMusicPoll();
    // On a slow link a read can take longer than the interval; don't pile them up.
    if (musicPollInFlight) return;
    musicPollInFlight = true;
    const before = getMusicHeaderText();
    void fetchMusicState(musicPlayerId)
      .then(async () => {
        if (state.glassesMenuLevel !== "music_player") return;
        // Grouped elsewhere, or the player now reports what it can do: the rows changed.
        if (!sameActions(getMusicPlayerActions(), musicShownActions)) {
          await runNav(renderGlassesMenuUi);
          return;
        }
        if (!isHeaderToastActive() && getMusicHeaderText() !== before) await renderHeaderStatus();
      })
      .catch(() => undefined)
      .finally(() => {
        musicPollInFlight = false;
      });
  }, 4000);
}

function sameActions(a: MusicAction[], b: MusicAction[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i].id && x.label === b[i].label);
}

// Changes take a moment to show up in HA, so read the player again a little later.
function refreshMusicHeaderLater(entityId: string, delayMs: number): void {
  window.setTimeout(() => {
    void fetchMusicState(entityId)
      .then(() => (state.glassesMenuLevel === "music_player" && !isHeaderToastActive() ? renderHeaderStatus() : undefined))
      .catch(() => undefined);
  }, delayMs);
}

async function openMusic(): Promise<void> {
  const players = visibleMusicPlayers();
  if (players.length === 0) return;
  stopStateSync();
  if (players.length === 1) {
    await openMusicPlayer(players[0]);
    return;
  }
  setMenuLevel("music_players");
  await showMusicPlayersList();
}

// Draws the speaker list now (with whatever states arrived within 1.2 s) and again once the
// slower ones are in, as long as the list is still open.
async function showMusicPlayersList(): Promise<void> {
  const seq = menuSeq;
  const ids = visibleMusicPlayers().map((p) => p.entityId);
  const all = Promise.all(ids.map((id) => fetchMusicState(id).catch(() => undefined)));
  await Promise.race([all, new Promise((resolve) => window.setTimeout(resolve, 1200))]);
  if (seq !== menuSeq) return;
  const drawn = JSON.stringify(getMenuItems());
  await renderGlassesMenuUi();
  void all.then(() => {
    if (seq === menuSeq && JSON.stringify(getMenuItems()) !== drawn) void runNav(renderGlassesMenuUi);
  });
}

async function openMusicPlayer(player: MusicPlayer): Promise<void> {
  musicPlayerId = player.entityId;
  musicPlayerState = musicPlayerStates[player.entityId] ?? null;
  setMenuLevel("music_player");
  const seq = menuSeq;
  suppressCommandSelectionUntilTs = Date.now() + 400;
  await fetchMusicStatesBriefly([player.entityId]);
  if (seq !== menuSeq) return;
  await renderGlassesMenuUi();
  startMusicPoll();
}

async function backToMusicPlayer(): Promise<void> {
  setMenuLevel("music_player");
  await renderGlassesMenuUi();
  startMusicPoll();
}

async function musicGoBack(): Promise<void> {
  switch (state.glassesMenuLevel) {
    case "music_library":
    case "music_transfer":
    case "music_group":
      await backToMusicPlayer();
      return;
    case "music_player":
      if (visibleMusicPlayers().length > 1) {
        setMenuLevel("music_players");
        await showMusicPlayersList();
        return;
      }
      setMenuLevel("rooms");
      await renderGlassesMenuUi();
      return;
    default:
      setMenuLevel("rooms");
      await renderGlassesMenuUi();
  }
}

async function showMusicError(label: string, error: unknown): Promise<void> {
  const reason = toErrorText(error);
  const friendly = mapHaErrorToUserMessage(reason);
  haReachability = "bad";
  updateHealthState();
  writeLog(`music ${label} failed: ${reason}`);
  setStatus(`${label}: ${friendly}`);
  await showHeaderToast(`${label}: ${friendly}`, 2000);
}

async function runMusicPlayerAction(action: MusicAction): Promise<void> {
  const player = getMusicPlayer();
  if (!player) return;
  const conn = musicConn();
  const entity = { entity_id: player.entityId };
  const attrs = musicPlayerState?.attributes ?? {};
  const seq = menuSeq;

  if (action.id.startsWith("view:")) {
    const view = LIBRARY_VIEWS.find((v) => `view:${v.id}` === action.id);
    if (!view) return;
    if (!player.entry) {
      await showHeaderToast(t("music.noEntry"), 2000);
      return;
    }
    await showHeaderToast(t("music.loading", { view: musicViewLabel(view) }), 20000);
    try {
      const items = await fetchLibrary(conn, player.entry, view);
      // Went back (or elsewhere) while it loaded: don't jump into the list.
      if (seq !== menuSeq) {
        clearHeaderToast();
        return;
      }
      musicItems = items;
      musicView = view;
      haReachability = "ok";
      updateHealthState();
      clearHeaderToast();
      setMenuLevel("music_library");
      suppressCommandSelectionUntilTs = Date.now() + 400;
      await renderGlassesMenuUi();
    } catch (error) {
      if (seq !== menuSeq) clearHeaderToast();
      else await showMusicError(musicViewLabel(view), error);
    }
    return;
  }

  if (action.id === "move_here") {
    const others = musicPlayers.filter((p) => p.entityId !== player.entityId);
    await fetchMusicStatesBriefly(others.map((p) => p.entityId));
    if (seq !== menuSeq) return;
    // Speakers already playing together with this one play the same thing: nothing to move.
    const sameGroup = new Set(currentGroupMembers());
    musicTransferSources = others.filter((p) => {
      const s = musicPlayerStates[p.entityId]?.state.toLowerCase();
      return (s === "playing" || s === "paused") && !sameGroup.has(p.entityId);
    });
    // A group plays one queue: list only its leader, not each of its speakers.
    const listed = new Set(musicTransferSources.map((p) => p.entityId));
    musicTransferSources = musicTransferSources.filter((p) => {
      const leader = groupLeader(p.entityId, musicPlayerStates[p.entityId]?.attributes ?? {});
      return leader === p.entityId || !listed.has(leader);
    });
    if (musicTransferSources.length === 0) {
      await showHeaderToast(t("music.noOtherPlayers"), 1800);
      return;
    }
    setMenuLevel("music_transfer");
    suppressCommandSelectionUntilTs = Date.now() + 400;
    await renderGlassesMenuUi();
    return;
  }

  if (action.id === "group") {
    await fetchMusicStatesBriefly(musicPlayers.map((p) => p.entityId));
    if (seq !== menuSeq) return;
    setMenuLevel("music_group");
    suppressCommandSelectionUntilTs = Date.now() + 400;
    await renderGlassesMenuUi();
    return;
  }

  let service: string;
  let data: Record<string, unknown> = entity;
  switch (action.id) {
    case "leave_group":
      service = "unjoin";
      // The leader leaving would leave its members playing on their own: ungroup them all instead.
      if (groupLeader(player.entityId, attrs) === player.entityId) {
        data = { entity_id: groupMembers(attrs).filter((m) => m !== player.entityId) };
      }
      break;
    case "play_pause":
      service = "media_play_pause";
      break;
    case "next":
      service = "media_next_track";
      break;
    case "previous":
      service = "media_previous_track";
      break;
    case "volume_up":
    case "volume_down": {
      // Fine 5% steps from the current level; players that don't report a level get HA's own step.
      const step = volumeStepData(attrs, action.id === "volume_up" ? 0.05 : -0.05);
      service = step ? "volume_set" : action.id;
      data = step ? { ...entity, ...step } : entity;
      break;
    }
    case "shuffle":
      service = "shuffle_set";
      data = { ...entity, shuffle: attrs.shuffle !== true };
      break;
    default:
      return;
  }

  try {
    await callAction(conn, "media_player", service, data);
    haReachability = "ok";
    updateHealthState();
    // Show the change at once; the next state read corrects it.
    if (musicPlayerState) {
      const next = { state: musicPlayerState.state, attributes: { ...musicPlayerState.attributes } };
      if (service === "media_play_pause") next.state = next.state === "playing" ? "paused" : "playing";
      if (service === "volume_set") next.attributes.volume_level = data.volume_level;
      if (service === "shuffle_set") next.attributes.shuffle = data.shuffle;
      musicPlayerState = next;
    }
    writeLog(`music ${player.name}: ${action.label} -> OK`);
    let toast = action.label;
    if (service === "shuffle_set") toast = data.shuffle ? t("music.shuffleOn") : t("music.shuffleOff");
    if (service === "volume_set") toast = `${action.label}: ${Math.round(Number(data.volume_level) * 100)}%`;
    if (service === "unjoin") {
      // The Leave group row goes away, so redraw the list rather than only the header.
      await fetchMusicStatesBriefly([player.entityId]);
      await renderGlassesMenuUi();
      await showHeaderToast(Array.isArray(data.entity_id) ? action.label : t("music.left", { player: player.name }), 1500);
      return;
    }
    await renderHeaderStatus();
    await showHeaderToast(toast, 900);
    refreshMusicHeaderLater(player.entityId, 1200);
  } catch (error) {
    await showMusicError(action.label, error);
  }
}

// Adds a speaker to the open speaker's group, or takes it out if it is already in it.
async function toggleGroupMember(player: MusicPlayer, other: MusicPlayer): Promise<void> {
  const inGroup = currentGroupMembers().includes(other.entityId);
  const attrs = musicPlayerState?.attributes ?? {};
  const leader = groupLeader(player.entityId, attrs);
  try {
    if (inGroup) {
      // Unticking the group's leader means this speaker leaves its group.
      const leaving = other.entityId === leader && leader !== player.entityId ? player.entityId : other.entityId;
      await callAction(musicConn(), "media_player", "unjoin", { entity_id: leaving });
    } else {
      await callAction(musicConn(), "media_player", "join", joinRequest(leader, [...currentGroupMembers(), player.entityId, other.entityId]));
    }
    haReachability = "ok";
    updateHealthState();
    writeLog(`music group: ${other.entityId} ${inGroup ? "left" : "joined"} ${leader}`);
    // HA updates group_members once the speakers report back; read them again before redrawing.
    await new Promise((resolve) => window.setTimeout(resolve, 600));
    await fetchMusicStatesBriefly(musicPlayers.map((p) => p.entityId));
    if (state.glassesMenuLevel !== "music_group") return;
    await renderGlassesMenuUi();
    await showHeaderToast(t(inGroup ? "music.left" : "music.joined", { player: other.name }), 1500);
  } catch (error) {
    await showMusicError(t("music.group"), error);
  }
}

async function handleMusicSelection(idx: number): Promise<void> {
  const level = state.glassesMenuLevel;
  if (level === "music_players") {
    const player = visibleMusicPlayers()[idx];
    if (player) await openMusicPlayer(player);
    return;
  }
  if (Date.now() < suppressCommandSelectionUntilTs) {
    writeLog("ignored music selection during transition guard window");
    return;
  }
  if (level === "music_player") {
    const action = musicShownActions[idx];
    if (action) await runMusicPlayerAction(action);
    return;
  }
  const player = getMusicPlayer();
  if (!player) return;
  const seq = menuSeq;
  // After a slow call, go back to the player screen only if the person is still on this list.
  const returnToPlayer = async () => {
    if (seq === menuSeq) await backToMusicPlayer();
  };
  if (level === "music_library") {
    const item = musicItems[idx];
    if (!item) return;
    try {
      await callAction(musicConn(), "music_assistant", "play_media", playRequest(player.entityId, item), false, 15000);
      haReachability = "ok";
      updateHealthState();
      writeLog(`music ${player.name}: play ${item.uri}`);
      await returnToPlayer();
      await showHeaderToast(t("music.playing", { name: item.name }), 1500);
      refreshMusicHeaderLater(player.entityId, 1800);
    } catch (error) {
      await showMusicError(item.name, error);
    }
    return;
  }
  if (level === "music_group") {
    const other = musicShownCandidates[idx];
    if (!other) return;
    if (musicPlayerStates[other.entityId]?.state === "unavailable" && !currentGroupMembers().includes(other.entityId)) {
      await showHeaderToast(`${other.name}: ${t("music.unavailable")}`, 1500);
      return;
    }
    await toggleGroupMember(player, other);
    return;
  }
  if (level === "music_transfer") {
    const source = musicTransferSources[idx];
    if (!source) return;
    try {
      await callAction(musicConn(), "music_assistant", "transfer_queue", transferRequest(source.entityId, player.entityId), false, 15000);
      haReachability = "ok";
      updateHealthState();
      writeLog(`music: moved ${source.entityId} -> ${player.entityId}`);
      await returnToPlayer();
      await showHeaderToast(t("music.moved"), 1500);
      refreshMusicHeaderLater(player.entityId, 1800);
    } catch (error) {
      await showMusicError(t("music.moveHere"), error);
    }
  }
}

// ---- Favorites ----

function loadFavoriteIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(FAVORITES_STORAGE_KEY) ?? "[]");
    return Array.isArray(parsed) ? [...new Set(parsed.filter((x): x is string => typeof x === "string"))] : [];
  } catch {
    return [];
  }
}

function saveFavoriteIds(): void {
  const serialized = JSON.stringify(favoriteIds);
  localStorage.setItem(FAVORITES_STORAGE_KEY, serialized);
  void mirrorToBridgeStorage(FAVORITES_STORAGE_KEY, serialized);
}

// Rebuild the Favorites list from the loaded rooms. Favorites that HA no longer has are skipped
// (but kept, so they come back if the device does). If the glasses were showing a favorite that
// is gone, step back so a click never lands on a different device.
function rebuildFavoritesRoom(): void {
  const byEntity = new Map<string, { lamp: Lamp; room: Room }>();
  for (const room of state.rooms) for (const lamp of room.lamps) byEntity.set(lamp.pathPrefix, { lamp, room });
  const found = favoriteIds.map((id) => byEntity.get(id)).filter((x): x is { lamp: Lamp; room: Room } => !!x);
  // Out of their rooms, two "Ceiling light"s can't be told apart: add the room to repeated names.
  const counts = new Map<string, number>();
  for (const { lamp } of found) counts.set(lamp.label, (counts.get(lamp.label) ?? 0) + 1);
  const lamps = found.map(({ lamp, room }) =>
    (counts.get(lamp.label) ?? 0) > 1 ? { ...lamp, label: `${lamp.label} (${room.label})` } : lamp
  );
  state.favoritesRoom = lamps.length > 0 ? { id: FAVORITES_ROOM_ID, label: t("menu.favorites"), lamps } : null;
  if (state.selectedRoomId !== FAVORITES_ROOM_ID) return;
  if (!state.favoritesRoom) {
    state.selectedRoomId = state.rooms[0]?.id ?? "";
    state.selectedLampId = state.rooms[0]?.lamps[0]?.id ?? "";
    if (!isMusicLevel() && state.glassesMenuLevel !== "rooms") setMenuLevel("rooms");
    return;
  }
  if (!lamps.some((x) => x.id === state.selectedLampId)) {
    state.selectedLampId = lamps[0].id;
    if (state.glassesMenuLevel === "commands") setMenuLevel("lamps");
  }
}

function applyRooms(nextRooms: Room[], preferredSelection?: { roomId: string; lampId: string }, fresh = false): void {
  const supportedRooms = nextRooms
    .map((room) => ({
      ...room,
      lamps: room.lamps.filter((lamp) => isEntityDomain(getLampDomain(lamp))),
    }))
    .filter((room) => room.lamps.length > 0);
  setRoomsState(state, supportedRooms);
  mergeInitialEntityStates(supportedRooms, fresh);
  rebuildFavoritesRoom();
  if (preferredSelection) {
    applyPreferredSelection(preferredSelection.roomId, preferredSelection.lampId);
  }
  pruneLampCaches();
  syncSelectors();
  if (!hasRooms(state)) {
    stopStateSync();
  }
  saveAppState();
}

async function loadRoomsFromHomeAssistantAction(options?: { silent?: boolean }): Promise<void> {
  if (!hasBaseUrl()) {
    haReachability = "bad";
    updateHealthState();
    setEmptyHeaderStatus(t("toast.errorPrefix", { text: t("status.homeAssistantUrlMissing") }));
    await notifyUser(
      t("status.homeAssistantUrlMissing"),
      t("status.homeAssistantUrlMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantUrlMissing") }),
      1600
    );
    return;
  }

  const token = getToken();
  if (!token) {
    haReachability = "bad";
    updateHealthState();
    setEmptyHeaderStatus(t("toast.errorPrefix", { text: t("status.homeAssistantTokenMissing") }));
    await notifyUser(
      t("status.homeAssistantTokenMissing"),
      t("status.homeAssistantTokenMissing"),
      t("toast.errorPrefix", { text: t("status.homeAssistantTokenMissing") }),
      1600
    );
    return;
  }

  try {
    persistLoadOptions();
    const menuBefore = state.glassesUiCreated ? JSON.stringify(getMenuItems()) : "";
    const importedRooms = await loadRoomsFromHomeAssistantApi(getBaseUrl(), token, useHaProxy, {
      domains: getSelectedDomains(dom),
      includeScenes: dom.includeScenesEl.checked,
      scenesGroupLabel: t("menu.scenesGroup"),
      scriptsGroupLabel: t("menu.scriptsGroup"),
      noAreaLabel: t("menu.noArea"),
    });
    applyRooms(importedRooms, { roomId: state.selectedRoomId, lampId: state.selectedLampId }, true);
    await refreshMusicPlayers(token);
    setOffline(false);
    haReachability = "ok";
    updateHealthState();
    // The glasses still show the old list; selecting from it would hit the wrong device.
    if (state.glassesUiCreated) {
      const stillThere =
        state.glassesMenuLevel === "music_players"
          ? visibleMusicPlayers().length > 0
          : isMusicLevel()
            ? !!getMusicPlayer() && dom.includeMusicEl.checked
            : hasRooms(state) && !!getSelectedRoom(state);
      if (!stillThere) setMenuLevel("rooms");
      if (JSON.stringify(getMenuItems()) !== menuBefore) await renderGlassesMenuUi();
    }
    // The entity list changed, so the WebSocket subscription has to be renewed.
    stateSync.restart();
    const lampCount = importedRooms.reduce((sum, room) => sum + room.lamps.length, 0);
    writeLog(t("log.importedFromHa", { rooms: importedRooms.length, entities: lampCount }));
    if (lampCount === 0 && visibleMusicPlayers().length === 0) {
      setEmptyHeaderStatus(t("header.rooms.noLamps"));
      await notifyUser(t("menu.noLampsInHa"), t("menu.noLampsInHa"), t("toast.noLampsFound"), 1600);
      return;
    }
    setEmptyHeaderStatus(t("header.rooms.none"));
    if (!options?.silent) await showHeaderToast(t("status.roomsImported"), 1200);
    setStatus(t("status.roomsImported"));
  } catch (error) {
    const reason = toErrorText(error);
    const friendly = mapHaErrorToUserMessage(reason);
    haReachability = "bad";
    updateHealthState();
    const wasOffline = haOffline;
    setEmptyHeaderStatus(t("toast.errorPrefix", { text: friendly }));
    writeLog(`HA import failed: ${reason}`);
    setStatus(t("status.haLoadFailed"));
    setOffline(true);
    // A background retry that fails again has nothing new to say.
    if (!wasOffline || !options?.silent) await showHeaderToast(t("toast.errorPrefix", { text: friendly }), 2200);
  }
}

// While HA can't be reached, the first screen says so and leads with a "Retry connection" row,
// and the app tries again every 30 s until a load works.
function setOffline(offline: boolean): void {
  if (offlineRetryTimer !== null) window.clearTimeout(offlineRetryTimer);
  offlineRetryTimer = null;
  const changed = haOffline !== offline;
  haOffline = offline;
  if (offline) {
    offlineRetryTimer = window.setTimeout(() => {
      offlineRetryTimer = null;
      if (!haOffline) return;
      // Busy with something else: try again next round rather than dropping the retries.
      if (isBusy) setOffline(true);
      else void run(() => loadRoomsFromHomeAssistantAction({ silent: true }));
    }, 30000);
  }
  if (changed && state.glassesUiCreated && state.glassesMenuLevel === "rooms") void runNav(renderGlassesMenuUi);
}

async function deployLampUi(): Promise<void> {
  await ensureBridge();
  stopStateSync();
  state.glassesUiCreated = false;
  setMenuLevel("rooms");
  await renderGlassesMenuUi();
  if (!hasRooms(state) && visibleMusicPlayers().length === 0) {
    writeLog(t("log.noRoomsLoaded"));
    setStatus(t("status.noRoomsLoaded"));
    return;
  }
  writeLog(t("log.menuDeployed"));
  setStatus(t("status.lampMenuDeployed"));
}

async function shutdownPage(): Promise<void> {
  if (!window.confirm(t("prompt.shutdownConfirm"))) {
    return;
  }
  await shutdownPageFromGesture();
}

async function shutdownPageFromGesture(): Promise<void> {
  stopStateSync();
  stopMusicPoll();
  const b = await ensureBridge();
  const ok = await b.shutDownPageContainer(0);
  writeLog(`shutDownPageContainer: ${ok ? "ok" : "failed"}`);
}

async function run(action: () => Promise<void>): Promise<void> {
  if (isBusy) return;
  setBusy(true);
  try {
    await action();
  } catch (error) {
    const reason = toErrorText(error);
    const friendly = mapHaErrorToUserMessage(reason);
    writeLog(`error: ${reason}`);
    setStatus(t("status.operationFailed"));
    await showHeaderToast(t("toast.errorPrefix", { text: friendly }), 1800);
  } finally {
    setBusy(false);
  }
}

dom.roomSelectEl.addEventListener("change", () => {
  state.selectedRoomId = dom.roomSelectEl.value;
  const room = getSelectedRoom(state);
  state.selectedLampId = room?.lamps[0]?.id ?? "";
  syncSelectors();
  saveAppState();
  rerenderGlassesAfterWebSelection();
});

dom.lampSelectEl.addEventListener("change", () => {
  state.selectedLampId = dom.lampSelectEl.value;
  refreshWebCommandButtons();
  saveAppState();
  rerenderGlassesAfterWebSelection();
});

// The web controls and the glasses share one selection. If the glasses show a room or device
// list, redraw it so a click on the glasses acts on what is actually displayed.
function rerenderGlassesAfterWebSelection(): void {
  if (!state.glassesUiCreated || state.glassesMenuLevel === "rooms" || isMusicLevel()) return;
  menuPage = 0;
  void runNav(renderGlassesMenuUi);
}

dom.baseUrlInput.addEventListener("blur", () => {
  dom.baseUrlInput.value = getBaseUrl();
  persistConfigDraft();
  updateHealthState();
});

dom.tokenInput.addEventListener("blur", () => {
  dom.tokenInput.value = getToken();
  persistConfigDraft();
  updateHealthState();
});

dom.baseUrlInput.addEventListener("input", () => {
  updateHealthState();
});

dom.tokenInput.addEventListener("input", () => {
  updateHealthState();
});

dom.includeScenesEl.addEventListener("change", persistLoadOptions);
dom.favoriteChecksEl.addEventListener("change", (event) => {
  const box = event.target as HTMLInputElement;
  const id = box.dataset.entity;
  if (!id) return;
  favoriteIds = box.checked ? [...favoriteIds.filter((x) => x !== id), id] : favoriteIds.filter((x) => x !== id);
  saveFavoriteIds();
  rebuildFavoritesRoom();
  renderRoomSelect(dom, state.favoritesRoom ? [state.favoritesRoom, ...state.rooms] : state.rooms, state.selectedRoomId);
  renderLampSelect(dom, getSelectedRoom(state), state.selectedLampId);
  refreshWebCommandButtons();
  saveAppState();
  if (!state.glassesUiCreated || isMusicLevel()) return;
  // The glasses show the first screen or the Favorites list: redraw it so rows match what a click does.
  if (state.glassesMenuLevel === "rooms" || state.selectedRoomId === FAVORITES_ROOM_ID) void runNav(renderGlassesMenuUi);
});
dom.includeMusicEl.addEventListener("change", () => {
  persistLoadOptions();
  if (!state.glassesUiCreated) return;
  // The Music row appears or goes away; leave the music screens when it is switched off.
  if (isMusicLevel() || state.glassesMenuLevel === "rooms") {
    if (!dom.includeMusicEl.checked) setMenuLevel("rooms");
    void runNav(renderGlassesMenuUi);
  }
  if (dom.includeMusicEl.checked && musicPlayers.length === 0 && hasBaseUrl() && hasToken()) {
    void run(async () => {
      await refreshMusicPlayers(getToken());
      if (state.glassesMenuLevel === "rooms") await renderGlassesMenuUi();
    });
  }
});
dom.domainChecksEl.addEventListener("change", persistLoadOptions);

dom.deployBtn.addEventListener("click", () => run(deployLampUi));
dom.shutdownBtn.addEventListener("click", () => run(shutdownPage));
dom.saveBaseBtn.addEventListener("click", () =>
  run(async () => {
    persistConfigDraft();
    writeLog(t("log.connectionPersisted", { baseUrl: getBaseUrl() || "-" }));
    await testHomeAssistantConnection();
  })
);
dom.discoverBtn.addEventListener("click", () =>
  run(async () => {
    setStatus(t("status.discovering"));
    writeLog(t("status.discovering"));
    const url = await discoverHomeAssistant(useHaProxy, writeLog);
    if (url) {
      dom.baseUrlInput.value = url;
      persistConfigDraft();
      updateHealthState();
      writeLog(t("status.discovered", { url }));
      setStatus(t("status.discovered", { url }));
      await testHomeAssistantConnection();
    } else {
      writeLog(t("status.discoverFailed"));
      setStatus(t("status.discoverFailed"));
    }
  })
);
dom.loadHaBtn.addEventListener("click", () => run(loadRoomsFromHomeAssistantAction));
dom.loadHaEmptyBtn.addEventListener("click", () => run(loadRoomsFromHomeAssistantAction));

// LAN discovery only helps on the dev server; a packaged app can only reach its whitelisted URL.
dom.discoverBtn.hidden = !useHaProxy;
lastSyncedConfig = `${getBaseUrl()}\n${getToken()}`;

const restoredState = restoreAppState();
if (restoredState) {
  applyRooms(restoredState.rooms, { roomId: restoredState.selectedRoomId, lampId: restoredState.selectedLampId });
  writeLog(`Restored saved state: ${state.rooms.length} rooms`);
  setStatus(t("status.savedStateLoaded"));
} else {
  syncSelectors();
  setStatus(t("status.missingConfig"));
  writeLog(t("log.firstRun"));
}

writeLog(t("log.ready"));
void autoStartupFlow();
