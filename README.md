# prpl3

A lightweight, mobile-friendly home for your own music. Import MP3s, play them in your browser, search your collection, and edit track details and artwork.

## What it does

- Reads title, artist, album, and embedded cover art from MP3 ID3 tags.
- Saves imported audio and your library edits locally in IndexedDB.
- Lets you change a track's title, artist, album, and cover art.
- Plays tracks with a compact player and keeps your collection searchable.
- Keeps the original MP3 untouched. Edited details are saved as prpl3 library data in the current browser.

Your library is stored in the browser on this device. Clearing site data or using a different browser/device removes or won't include that library.

## Run locally

Requires Node.js 20.19+.

```sh
npm install
npm run dev
```

To check types and create a production build:

```sh
npm run build
```

## Browser support

Use a modern browser with IndexedDB and audio playback support. Importing and playing audio happens locally in the browser; this first version does not upload files or provide cloud sync.
