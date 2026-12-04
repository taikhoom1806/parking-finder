# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Parking Finder (project and module name `ParkingFinder`; the in-app heading is deliberately "Where's My Car?", while the launcher, menu footer and About use "Parking Finder") is a bare React Native 0.85 app in TypeScript, made with `@react-native-community/cli` (not Expo). With one tap it saves the phone's GPS position as the parking spot. It shows the saved time, a reverse-geocoded address and a static map thumbnail, and lets the user add a floor and a parking number. Tapping the map opens the spot in the device's maps app. New Architecture and Hermes are on (`android/gradle.properties`). Android is the main target: minSdk 24, target/compile SDK 36.

## Layout quirk

The real project is this folder (`ParkingFinder/ParkingFinder/`). The parent folder `ParkingFinder/` has its own `package.json` and `node_modules`. They list `react-native-maps` and `react-native-countdown-component`, which the app does **not** use or depend on. Run every npm, gradle and pod command from **this** folder, and add dependencies to this folder's `package.json`.

## Commands

Run these from this folder (Node >= 22.11):

```powershell
npm start                      # Metro bundler
npm run android                # build + install on emulator/device (needs Metro running)
npm run ios                    # iOS (macOS only; first: bundle install && cd ios && bundle exec pod install)
npm run lint                   # ESLint (@react-native config)
npm test                       # Jest (@react-native/jest-preset)
npx jest __tests__/App.test.tsx            # single test file
npx jest -t "renders correctly"            # single test by name
npx tsc --noEmit               # type-check (no script defined)
```

Prettier is set to single quotes, trailing commas and `arrowParens: avoid`. `App.tsx` does not follow it right now: it has no semicolons and puts spaces in `style = {...}`.

Jest notes: `react-native-geolocation-service` ships untranspiled ESM, so it is listed in `transformIgnorePatterns` in `jest.config.js`. When you add a native module that breaks Jest with "Cannot use import statement outside a module", add it to that pattern too. `jest.setup.js` mocks AsyncStorage (using the package's own mock), the geolocation module and react-native-safe-area-context; add mocks for new native modules there.

## Architecture

All app logic and styles are in **`App.tsx`**, a single component plus module-level helpers. `index.js` only registers it. Other folders hold no source code.

Save flow (`saveLocation`):
1. No confirmation prompt. A `savingRef` guard ignores taps while a save is running; the button shows "LOCATING..." (no fixed cooldown), then "SAVED" briefly, plus a hint after 6 s.
2. `requestLocationPermissions()`: Android uses `requestMultiple([FINE, COARSE])` and accepts either (Android 12+ "approximate" grants). iOS uses `Geolocation.requestAuthorization('whenInUse')`. Denials show a short-title `Alert`; "never ask again" offers Open Settings.
3. `getCoordinates()` wraps `getCurrentPosition` (high accuracy, 25 s timeout) and also returns `accuracy` in metres.
4. The spot is stored immediately with `address: null`, so saving never waits on the network. `resolveAddress()` then reverse-geocodes in the background via `lookupAddress()` (OpenStreetMap **Nominatim**, identifying User-Agent, ≥1.1 s between requests, 8 s timeout). It returns `found | none | failed | offline`; a sequence counter drops stale results.
5. `Location` is `{latitude, longitude, time, date, floor, parkingNo, address, savedAt, accuracy}` in **AsyncStorage** under `@parking_location` (current spot); `loadLocation()` validates and fills missing new fields with `null`.

State and persistence:
- On mount the stored spot is loaded; if it has no address a lookup is started.
- History: a replaced spot is pushed to `@parking_history` (newest first, max 20, deduped by `sameSpot`). The History page restores an entry (swapping it with the current spot, undoable). Undo puts the undone spot into history so nothing is lost. On the History page each entry has a remove ✕; CLEAR HISTORY (with a confirm alert) empties the list but keeps the current spot.
- `prevLocation` is one undo level. Undo is persisted. The undo button fades in/out with an `Animated` colour interpolation.
- Floor / parking-number edits are debounced (500 ms) and flushed on background, unmount, save and undo.
- Offline: a network failure (lookup `offline` or map `Image` `onError`) sets `offline`, which shows a banner. The map card shows a fallback with coordinates and still opens the maps app. While the address or map is missing, it retries every 20 s and when the app returns to the foreground.
- `deleteLocation` exists, but its button is intentionally not shown.

External services:
- The map thumbnail is a **Geoapify** static-map URL. `GEOAPIFY_KEY` is imported from `config.ts`, which is gitignored and must exist before the app or Jest will run: copy `config.example.ts` to `config.ts` and add a key. The key is built into the APK on purpose, so shared builds and the portfolio demo work without setup. It stays out of git only. Don't move it to a runtime or user-supplied setting. `config.ts` may also export an optional `NOMINATIM_CONTACT` email, appended to the Nominatim User-Agent (read via `import * as config`, so it can be absent; `@example.com` values are ignored).
- "Open in maps" uses `buildMapsUrl()`: a `geo:` URI on Android, `http://maps.apple.com/?ll=…` on iOS.

UI structure and theming:
- `App` wraps `ParkingFinder` in `SafeAreaProvider` (so it can use `useSafeAreaInsets`). There is no navigation library: a top-right ☰ button (three bars, no box) opens a side drawer. The drawer is an absolute-positioned overlay, not a Modal: it slides in from the right (`drawerAnim`, `translateX`) over a dimmed backdrop, and the backdrop, ✕ or Android Back close it. Its items, "Location history" and "Settings", open full-screen slide-up `Modal` pages (`page` state). Restoring a history entry closes the page.
- Layout stability: nothing under the save button may change height when async state changes. The address line has a fixed height (`fixedLine`). The offline notice and the "Approx. ±X m" accuracy appear as chips over the map (`mapChips`), not as extra lines. The slow-GPS hint shows inside the save button (`saveHint`). Keep new status text in fixed-height slots like these.
- Settings live in AsyncStorage under `@settings`, validated field by field in `loadSettings()` (unknown/old fields such as the removed `theme` are ignored): `mergeNearby` (saving within `MERGE_RADIUS_M` = 30 m of the current spot replaces it without a history entry), `historyLimit` (10/20/50; lowering it asks before trimming), `mapStyle` (Geoapify style id in the static-map URL), `mapsApp` (`buildMapsUrl`: default geo:/Apple Maps, Google Maps walking directions, or Waze), `clock24` and `showSeconds` (`formatSpotTime` formats from `savedAt`; old spots without it show their stored `time` text). Settings also has an About section.
- Dark is the only theme (light mode was removed on purpose). Colours come from the `DARK` object; `styles = makeStyles(DARK)` is built once at the bottom of the file, after which the module-level `Segment` and `SwitchRow` settings controls are defined. Buttons/toggles use `theme.surface` (`#1c1c1c`, a neutral very dark gray with no blue/green tint) on the `#111111` background. Keep grays neutral (equal R, G, B).

There is no global state library and no backend.

## Native config to keep in sync

When you add a native capability (permissions, location modes), update both:
- `android/app/src/main/AndroidManifest.xml`, which currently declares `INTERNET`, `ACCESS_COARSE_LOCATION` and `ACCESS_FINE_LOCATION`
- `ios/ParkingFinder/Info.plist`, plus `ios/Podfile` / `pod install` for native modules
