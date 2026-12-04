# Even Home Assistant

Control your **Home Assistant** smart home from **Even Realities G2** glasses, including from away from home through **Nabu Casa** (Home Assistant Cloud).

The app runs as an Even Hub web app inside the Even phone app. It shows your Home Assistant rooms on the glasses, lets you pick a device and run a command, and keeps states live over the Home Assistant WebSocket API.

Forked from [maik353-debug/even-home-assistant](https://github.com/maik353-debug/even-home-assistant), which built the original rooms → lamps → commands menu for lights and scenes on a home network.

| Rooms | Room | Thermostat | Unlock asks twice |
|---|---|---|---|
| ![Rooms](docs/sim/01-rooms.png) | ![Bedroom](docs/sim/02-bedroom.png) | ![Thermostat](docs/sim/29-thermostat-room-temp.png) | ![Unlock](docs/sim/09-unlock-confirm.png) |

_Captured in the Even Hub simulator against the bundled mock Home Assistant._

## Features

- Glasses menu: **Rooms → Devices → Commands**. Rooms come from your Home Assistant areas; devices without an area go under "No room".
- **Favorites:** tick devices (scenes and scripts too) under *Favorites* in the phone settings, and a **Favorites (n)** row leads the first screen on the glasses. It lists those devices with their state; a click opens a device's commands, or runs a scene or script straight away. Favorites are saved on the phone, kept when a device disappears from Home Assistant (listed under *Not loaded* in the settings, so you can still untick them) and shown again when it comes back. Favorites with the same name get their room added, for example "Ceiling light (Kitchen)".
- Device types (pick which ones to load in the phone settings):
  - Lights: on, off, toggle, brighter, dimmer
  - Switches and on/off helpers: on, off, toggle
  - Fans: on, off, toggle, faster, slower
  - Covers (blinds, garage doors): open, close, stop
  - Locks: lock, unlock (unlock needs a second click within 4 seconds)
  - Thermostats: warmer/cooler by one degree, heat, cool, auto, off
  - Media players: play/pause, next track, volume up/down, off
  - Scenes and scripts: listed in their own groups, and a click runs them
- Room actions for lights (all on, all off, brighter, dimmer) and a global **All lights off** (asks for a second click).
- States at a glance: the first screen's header says how many lights are on, and each room row says how many of its lights are on (`Bedroom (1/2 on)`), the state of its only device (`Entrance (locked)`), or how many devices are on. Dimmed lights show their brightness (`ON 35%`) and thermostats show the room temperature next to the target (`HEAT 21° (20.5°)`). The Music row says how many speakers are playing.
- Live state through the Home Assistant WebSocket, with polling as a fallback.
- **Offline:** if Home Assistant can't be reached, the header reads "Offline | showing saved states", a **Retry connection** row comes first, and the app retries on its own every 30 seconds. Saved states stay on screen instead of turning into UNKNOWN. With nothing saved yet (first run), the glasses show the error and a retry row rather than a blank screen; without a URL or token they say to set them in the Even app.
- Hidden entities (hidden in Home Assistant's entity settings) and light groups are skipped.
- **Music Assistant** (see below): a **Music** row on the first screen.

Glasses controls: scroll up/down to move, click to select, double-click to go back (or close the app from the room list).
Lists longer than 20 rows (the glasses' limit) are split into pages with "More ›" and "‹ Previous" rows. Long names are shortened so that a row's state always stays visible.

Commands a device can't do are hidden, based on what Home Assistant reports (for example, no Brighter on an on/off-only light, only the thermostat modes it supports). Thermostat steps stay inside its min/max and also work in heat/cool range mode.

## Music Assistant

If Home Assistant has the [Music Assistant integration](https://www.home-assistant.io/integrations/music_assistant) (Music Assistant server 2.4 or later), the first screen gets a **Music (n)** row. It goes through Home Assistant, so it works over Nabu Casa like everything else.

- **Players:** every Music Assistant speaker, with what it is doing. With only one speaker the app goes straight to it.
- **Player screen:** the header shows the speaker, volume, shuffle and the current track. Rows: Play/Pause, Next track, Previous track, Volume up/down (5% steps), Shuffle on/off, then the library.
- **Library:** Favorites (playlists, albums, radio, artists and tracks you marked as favorite), Playlists, Albums, Artists, Radio and Recently played. Click an item to play it on the speaker; the app goes back to the player screen.
- **Move music here:** lists the other speakers that are playing or paused; click one to move its queue to this speaker.
- **Group speakers:** lists the other speakers with `[x]` for those playing together with this one; click to add or remove a speaker (Home Assistant's `media_player.join` / `unjoin`). The header shows `+n` while grouped. **Leave group** takes this speaker out; on the group's leader it reads **Ungroup all** and splits the whole group.

Rows a speaker can't do (from Home Assistant's `supported_features`) are left out, for example no Next track on a radio-only player. Speakers that can't group, or are unavailable, can't be added to a group.

The Music row needs the token's user to be an administrator, because the app finds the speakers with Home Assistant's template API (like the room import). Turn it off with *Load Music Assistant players* in the phone settings.

## Setup with Nabu Casa

1. **Your remote URL.** In Home Assistant open *Settings → Home Assistant Cloud* and copy the remote URL, which looks like `https://abc123.ui.nabu.casa`.
2. **A token.** Open your profile, then *Security → Long-lived access tokens → Create token*. A dedicated Home Assistant user with only the access you want is safer than your admin account.
3. **Allow the app in CORS.** The phone settings page shows the app's origin under "App origin". Add it to `configuration.yaml` and restart Home Assistant:

   ```yaml
   http:
     cors_allowed_origins:
       - <origin shown in the app>
   ```

   This step is not needed while running from the dev server (see below), because the dev server proxies requests to Home Assistant.
4. **Enter the URL and token** in the app's phone settings, press *Test connection*, then *Load rooms from HA* and *Deploy to glasses*.

The token is stored only on your phone (Even app storage). It is never written into the build.

## Getting it onto your glasses

**From a dev server (quickest).** Run the dev server on a computer your phone can reach. With Tailscale on the phone, use the computer's Tailscale address:

```bash
npm install
echo "HA_PROXY_TARGET=https://abc123.ui.nabu.casa" > .env.local
npm run dev
npx evenhub qr --url http://<computer-tailscale-ip>:3000
```

Scan the QR code in the Even app. In this mode Home Assistant calls go through the dev server's `/ha` proxy, so no CORS setup is needed.

**As a package.** Even Hub only lets a packaged app reach origins listed in its manifest, with no wildcards, so the package is built for your URL:

```bash
npm run pack -- https://abc123.ui.nabu.casa
```

This writes `app.local.json` (gitignored) with your HTTPS and WSS origins and builds `home-assistant.ehpk`. Install it through your Even Hub developer account (`npx evenhub upload home-assistant.ehpk`). The pack script refuses to run if `VITE_HA_TOKEN` is set, so a token can't end up inside the package.

## Development

```bash
npm install
npm run mock-ha     # fake Home Assistant on http://127.0.0.1:8123 with sample rooms and devices
MOCK_HA_FIXTURE=edge npm run mock-ha   # adds a 25-device room, long/non-Latin/duplicate names, a heat/cool thermostat
MOCK_HA_NO_MUSIC=1 npm run mock-ha     # without Music Assistant (the mock has three speakers and a library by default)
MOCK_HA_MA_DELAY_MS=4000 npm run mock-ha  # slow Music Assistant actions (the edge fixture also adds a limited and an unavailable speaker)
npm run dev         # Vite on :3000
npm run sim         # Even Hub simulator with automation API on :9898
npm run sim:drive -- shot rooms        # save docs/sim/rooms.png
npm run sim:drive -- input down        # click | double_click | up | down
npm run typecheck
```

For the mock, put this in `.env.local`:

```env
VITE_HA_BASE_URL=http://127.0.0.1:8123
VITE_HA_TOKEN=mock-token
HA_PROXY_TARGET=http://127.0.0.1:8123
```

(`VITE_*` values are for local development only.) On Linux the simulator needs `libwebkit2gtk-4.1-0` and a display; `xvfb-run -a npm run sim` works headless.

## Project structure

```text
src/
  main.ts            app flow, glasses events, command execution
  haApi.ts           Home Assistant REST calls and room import (template API)
  entityState.ts     raw HA state -> short label shown on the glasses
  stateSync.ts       HA WebSocket state_changed sync with polling fallback
  models.ts          device types and their commands
  menu.ts            glasses menu items
  music.ts           Music Assistant players, library and play calls
  i18n.ts            English and German text
  ui/glasses.ts      Even SDK containers
  ui/webControls.ts  phone settings page
scripts/
  mock-ha.mjs        fake Home Assistant for development
  sim-drive.mjs      simulator automation (screenshots, gestures)
  pack.mjs           build a package for your Home Assistant URL
```
