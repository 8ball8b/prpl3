# prpl3

A lightweight Android music player for your own MP3s.

## What it does

- Reads title, artist, album, and embedded cover art from MP3 ID3 tags.
- Tracks listening time by day, artist, and album; see totals for this month or year.
- Saves imported audio, listening history, and library edits locally in IndexedDB.
- Lets you change a track's title, artist, album, and cover art.
- Organizes songs into playlists, favorites, and a queue that is saved between launches.
- Sorts the library and provides shuffle, repeat, and editable A-B loop points.
- Supports gapless transitions, optional crossfade, a sleep timer, and dynamic volume compression.
- Saves A and B loop points independently per track, and can restore the last track and position paused.
- Provides Settings for accent color, interface scale, library defaults, playback preferences, and accessibility.
- Exports and restores a JSON backup of songs, covers, playlists, and listening history.
- Provides Android background playback and media controls when built with the included Media Session plugin.
- Keeps the original MP3 untouched. Edited details are saved as prpl3 library data in the current browser.

Your library and listening history stay on this device. Clearing app data removes them. The volume option uses a Web Audio dynamics compressor; it does not read or write ReplayGain metadata.

## Requirements

- Node.js 24+
- Rust stable with the `wasm32-unknown-unknown` target
- JDK 21 and Android SDK (platform 37, build-tools 36)

## Run in a browser

```sh
npm install
npm run dev
```

## Build the Android app

```sh
rustup target add wasm32-unknown-unknown
npm install
npx cap add android
npm run android:sync
```

Run `npx cap add android` once to create the native project. Open it in Android Studio, or build a debug APK from the command line:

```sh
cd android
.\gradlew.bat assembleDebug
```

The installable debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`.

## Checks

```sh
npm run test:rust
npm run build
```

Rust handles playback-loop boundaries and credited listening-time calculations; the TypeScript UI and IndexedDB handle the app experience and local history.
Rust also calculates the equal-power gains used for crossfades. Browser audio playback and Android integration use the platform APIs.
