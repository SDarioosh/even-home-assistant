import type { Lamp, MenuLevel, Room } from "../models";

// The Favorites list behaves like a room on the glasses; it is built from the real rooms.
export const FAVORITES_ROOM_ID = "__favorites__";

export type AppState = {
  glassesMenuLevel: MenuLevel;
  rooms: Room[];
  selectedRoomId: string;
  selectedLampId: string;
  glassesUiCreated: boolean;
  lampStateCache: Record<string, string>;
  pendingExpectedState: Record<string, { expected: string; untilTs: number }>;
  favoritesRoom: Room | null;
};

export function createInitialState(): AppState {
  return {
    glassesMenuLevel: "rooms",
    rooms: [],
    selectedRoomId: "",
    selectedLampId: "",
    glassesUiCreated: false,
    lampStateCache: {},
    pendingExpectedState: {},
    favoritesRoom: null,
  };
}

export function hasRooms(state: AppState): boolean {
  return state.rooms.length > 0;
}

export function getSelectedRoom(state: AppState): Room | undefined {
  if (!hasRooms(state)) return undefined;
  if (state.selectedRoomId === FAVORITES_ROOM_ID && state.favoritesRoom) return state.favoritesRoom;
  return state.rooms.find((x) => x.id === state.selectedRoomId) ?? state.rooms[0];
}

export function getSelectedLamp(state: AppState): Lamp | undefined {
  const room = getSelectedRoom(state);
  if (!room) return undefined;
  return room.lamps.find((x) => x.id === state.selectedLampId) ?? room.lamps[0];
}

export function getLampStateLabel(state: AppState, lamp: Lamp): string {
  return state.lampStateCache[lamp.pathPrefix] ?? "UNKNOWN";
}

export function getSelectedLampStateLabel(state: AppState): string {
  const lamp = getSelectedLamp(state);
  if (!lamp) return "UNKNOWN";
  return state.lampStateCache[lamp.pathPrefix] ?? "UNKNOWN";
}

export function setRooms(state: AppState, nextRooms: Room[]): void {
  state.rooms = nextRooms.filter((room) => room.lamps.length > 0);
  if (!hasRooms(state)) {
    state.selectedRoomId = "";
    state.selectedLampId = "";
    state.glassesMenuLevel = "rooms";
    return;
  }
  state.selectedRoomId = state.rooms[0].id;
  state.selectedLampId = state.rooms[0].lamps[0].id;
}
