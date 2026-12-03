import type { Lamp, MenuLevel, Room } from "./models";
import { t } from "./i18n";

function formatRoomListItem(label: string, summary: string): string {
  if (!summary) return label;
  const maxChars = 24;
  const safeSummary = summary.slice(0, 9);
  const maxLabelChars = Math.max(6, maxChars - safeSummary.length - 3);
  const shortLabel = label.length > maxLabelChars ? `${label.slice(0, maxLabelChars - 3)}...` : label;
  return `${shortLabel} (${safeSummary})`;
}

export function getGlassesMenuItems(
  rooms: Room[],
  level: MenuLevel,
  selectedRoom: Room | undefined,
  lampStateLabel: (lamp: Lamp) => string,
  commandLabels: string[],
  roomCommandLabels: string[] = [],
  refreshLabel = t("menu.refreshHa"),
  roomSummaryLabel?: (room: Room) => string,
  globalActions: string[] = []
): string[] {
  if (level === "rooms") {
    const items = rooms.map((room) => formatRoomListItem(room.label, roomSummaryLabel?.(room) ?? ""));
    if (rooms.length === 0) {
      items.push(t("menu.noRooms"));
    }
    for (const action of globalActions) items.push(action);
    items.push(refreshLabel);
    return items;
  }
  if (rooms.length === 0) return [t("menu.noLampsInHa")];
  if (level === "lamps") {
    if (!selectedRoom) return [t("menu.noLampsInHa")];
    const roomActions = roomCommandLabels.map((x) => `[${x}]`);
    const lampItems = selectedRoom.lamps.map((x) => {
      const state = lampStateLabel(x).trim();
      if (!state) return x.label;
      // Shorten the name, not the state, when the row is too long.
      const suffix = ` [${state}]`;
      return `${truncateItem(x.label, 63 - utf8.encode(suffix).length)}${suffix}`;
    });
    return [...roomActions, ...lampItems];
  }
  return commandLabels;
}

function normalizeLabel(value: string): string {
  return value
    .toLowerCase()
    .replace("<-", "")
    .replace(/\s+/g, " ")
    .trim();
}

// The host reports the selected row's index and/or its text (index 0 is often omitted).
// Prefer the index when the text agrees or is missing; fall back to a unique text match.
export function resolveMenuIndex(rawIndex: number, itemName: string, menuItems: string[]): number {
  const wanted = normalizeLabel(itemName);
  if (wanted) {
    const matches = menuItems.flatMap((x, i) => (normalizeLabel(x) === wanted ? [i] : []));
    if (matches.includes(rawIndex)) return rawIndex;
    if (matches.length === 1) return matches[0];
  }
  if (rawIndex >= 0 && rawIndex < menuItems.length) return rawIndex;
  // Some runtimes report 1-based indices.
  if (rawIndex === menuItems.length && rawIndex > 0) return rawIndex - 1;
  return -1;
}

// Glasses lists hold at most 20 rows of at most 63 UTF-8 bytes each (larger pages are rejected).
export const MAX_LIST_ITEMS = 20;
const PAGE_SIZE = 18;
const MAX_ITEM_BYTES = 63;
const utf8 = new TextEncoder();

export function truncateItem(text: string, maxBytes = MAX_ITEM_BYTES): string {
  if (utf8.encode(text).length <= maxBytes) return text;
  const chars = Array.from(text);
  while (chars.length > 0 && utf8.encode(`${chars.join("")}…`).length > maxBytes) chars.pop();
  return `${chars.join("").trimEnd()}…`;
}

export type MenuSlot = number | "prev" | "next";

export function pageMenuItems(
  items: string[],
  page: number,
  labels: { prev: string; next: string }
): { visible: string[]; slots: MenuSlot[]; page: number } {
  if (items.length <= MAX_LIST_ITEMS) {
    return { visible: items.map((x) => truncateItem(x)), slots: items.map((_, i) => i), page: 0 };
  }
  const pageCount = Math.ceil(items.length / PAGE_SIZE);
  const current = Math.min(Math.max(page, 0), pageCount - 1);
  const start = current * PAGE_SIZE;
  const slots: MenuSlot[] = [];
  if (current > 0) slots.push("prev");
  for (let i = start; i < Math.min(start + PAGE_SIZE, items.length); i++) slots.push(i);
  if (current < pageCount - 1) slots.push("next");
  const visible = slots.map((slot) =>
    slot === "prev"
      ? labels.prev
      : slot === "next"
        ? labels.next.replace("{page}", `${current + 2}/${pageCount}`)
        : truncateItem(items[slot])
  );
  return { visible, slots, page: current };
}
