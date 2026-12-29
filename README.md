# prpl3

A lightweight Android music player for your own audio files. (No self-hosting thats illegal without consent lol)

## What it does

- Imports audio files only, including MP3, WAV, OGG/Opus, M4A/AAC, FLAC, AIFF, and AMR.
- Reads available title, artist, album, and embedded cover-art tags; uses the filename as the title when no title tag is available.
- When online, optionally looks up missing title, artist, or album metadata through Apple's iTunes Search API. It only applies an exact title match, leaves existing metadata untouched, and keeps all details editable. The lookup sends the track title and known artist as search terms; audio files and cover images are never uploaded.
- Tracks listening time by day, artist, and album; see totals for this month or year. Past listening follows each track's current artist and album while it remains in your library.
- Treats tracks with no album as individual singles in album stats. Editing a track later to add an album automatically groups its existing listening history under that album.
- Saves imported audio, listening history, and library edits locally in IndexedDB.
- Lets you change a track's title, artist, album, and cover art.
- Suggests artist and album names already used in your library while editing track details.
- Supports multiple credited artists separated by commas or semicolons. Each listed artist receives the full listening duration in artist stats; collaborator totals can therefore overlap.
- Keeps each track's play control immediately before its favorite star.
- Supports English and Turkish; the first launch follows the device language when it is Turkish and otherwise uses English.
- Organizes songs into playlists, favorites, and a queue that is saved between launches.
- Sorts the library and provides shuffle, repeat, and editable A-B loop points, with an in-app explanation of loop controls.
- Keeps the expanded Track menu scrollable and lets you dismiss it with a downward swipe from the top.
- Supports gapless transitions, optional crossfade, a sleep timer, and dynamic volume compression.
- Saves A and B loop points independently per track, and can restore the last track and position paused.
- Provides Settings for accent color, interface scale, library defaults, playback preferences, and accessibility.
- Protects accounts with optional passwords hashed locally via Web Crypto PBKDF2-SHA-256 (210k iterations, per-account random salt); no plaintext password is ever stored.
- Exports and restores a JSON backup of songs, covers, playlists, and listening history.
- Provides Android background playback and media controls when built with the included Media Session plugin.
- Locks the Android app to portrait orientation.
- Keeps the original MP3 untouched. Edited details are saved as prpl3 library data in the current browser.

## Architecture

- **Offline-first IndexedDB storage.** Everything lives in a local IndexedDB database (`prpl3-library`, version 4) with stores for tracks, listening history, playlists, and accounts. The app opens a single persistent connection and reuses it across transactions instead of opening and closing the database on every call, so reads and writes stay fast and the library works fully offline with no server dependency.
- **Batched listening-time flush.** Listening time is sampled at most once per second and flushed to IndexedDB as a single batched upsert per track (one `getAll` snapshot, then one `put` per track), avoiding the per-item read-plus-write N+1 problem. Flushes still fire immediately on pause, seek, track end, and page hide.
- **Web Audio crossfades with Rust/WASM playback math.** Gapless transitions and optional crossfade use Web Audio `GainNode` nodes (`linearRampToValueAtTime`) instead of a polling loop, so crossfades are sample-accurate and kinder to the main thread. The Rust/WASM core (`prpl3_core.wasm`) is still responsible for credited listening-time milliseconds, playback-loop boundaries, loop-target clamping, and equal-power crossfade gain calculations.
- **Chunked backup restore.** Backups export tracks, covers, playlists, and listening history as a JSON file. On restore, each record is validated beyond the format/version/array shape (field types, finite non-negative numbers, base64 audio data, existing track references) and written to IndexedDB in chunks of 50 per transaction so large backups never block a single transaction or hit per-transaction byte limits.
- **Local account system.** Accounts isolate settings, playlists, queue, and playback position. Switching accounts clones only scalar settings and playback position, never tracks-with-Blobs, keeping account switches fast and memory-bounded.

Your library and listening history stay on this device. Clearing app data removes them. Online metadata lookup is optional and only runs when the device is online and imported details are missing. The volume option uses a Web Audio dynamics compressor; it does not read or write ReplayGain metadata.

Listening totals for tracks still in the library are grouped using their current artist and album details, so editing metadata updates historical grouping. If a track is removed, its saved artist and album names continue to be used for its listening history.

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
npm run test:rust      # builds the Rust WASM core and runs its sanity checks
npm run build          # wasm build + TypeScript typecheck + Vite production build
npm run typecheck      # tsc --noEmit
npm run lint           # ESLint over src TypeScript files
npm run format         # Prettier over source, index.html, and README.md
```

Rust handles playback-loop boundaries and credited listening-time calculations; the TypeScript UI and IndexedDB handle the app experience and local history.
Rust also calculates the equal-power gains used for crossfades. Browser audio playback and Android integration use the platform APIs.

## Releases

Every push to `origin/main` runs `.github/workflows/build-apk.yml`, which builds the Android APK (Node 24, JDK 21, Rust `wasm32-unknown-unknown`) and publishes it as a release asset on the GitHub Releases page, tagged `v0.2.5-build-{run_number}`.
