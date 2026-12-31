# prpl3 by capscwnt

A lightweight Android music player for your own audio files. (No self-hosting thats illegal without consent lol)

## Overall features:

 Library & playback
  - Audio import: MP3, WAV, OGG/Opus, M4A/AAC, FLAC, AIFF, AMR
  - Metadata reading (title, artist, album, cover art), filename as title fallback
  - Offline-first IndexedDB storage (prpl3-library v4), no server dependency
  - Playlists, favorites, and queue persisted between launches
  - Library sort: recently added, title, artist, album, most played, favorites first
  - Shuffle, repeat, editable A–B loop points (basically loopy loop just like in spicetify) (saved per track)
  - Gapless transitions, optional crossfade, sleep timer, dynamic volume compression 
  - Restore last track and paused position on relaunch
  - Android background playback + media controls (Media Session plugin); portrait lock

  Metadata editing
  - Edit title, artist, album, cover art per track
  - Artist/album name suggestions from existing library entries
  - Multiple credited artists (comma or semicolon separated)
  - Original files left untouched — edits saved as library data only

  Online (optional, opt-in)
  - iTunes Search API metadata lookup (exact title match only; nothing uploaded)
  - Listening time tracked by day, artist, album; monthly/yearly totals

  Accounts & security (v3.0.0)
  - Multiple offline accounts, each isolated: settings, playlists, queue, playback position
  - Optional per-account passwords — Web Crypto PBKDF2-SHA-256 (210k iterations, per-account 16-byte random salt)
  - Zero plaintext password storage anywhere
  - Unlock-and-switch flow: password prompt before entering a protected account
  - Set / change password controls in Settings

  Backup & restore
  - JSON export/import of songs, covers, playlists, listening history
  - Chunked, validated restore for large backups

  UI & accessibility
  - English + Turkish (auto-detects device language)
  - Theme colors (purple, blue, teal, rose), interface scale, compact track list
  - Reduce motion, high contrast toggles
  - Scrollable track menu, swipe-to-dismiss
  - Toast notifications for actions and errors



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

for the devs:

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

Manually by capscwnt.
