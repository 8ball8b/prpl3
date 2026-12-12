import { read as readMediaTags } from "jsmediatags/build2/jsmediatags.js";
import "./style.css";

type Track = {
  id: string;
  title: string;
  artist: string;
  album: string;
  fileName: string;
  audio: Blob;
  cover: Blob | null;
  addedAt: number;
  loopStart: number | null;
  loopEnd: number | null;
};

type ListeningBucket = {
  id: string;
  trackId: string;
  day: string;
  artist: string;
  album: string;
  milliseconds: number;
};

type RustCore = {
  clampLoopPoint: (point: number, duration: number) => number;
  loopTarget: (currentTime: number, start: number, end: number, enabled: number) => number;
  creditedMilliseconds: (previousTime: number, currentTime: number, elapsedMilliseconds: number) => number;
};

type ParsedTags = {
  title?: string;
  artist?: string;
  album?: string;
  picture?: {
    format: string;
    data: number[];
  };
};

const databaseName = "prpl3-library";
const databaseVersion = 2;
const trackStoreName = "tracks";
const listeningStoreName = "listening";
const app = document.querySelector<HTMLDivElement>("#app")!;
const grid = document.querySelector<HTMLDivElement>("#track-grid")!;
const player = document.querySelector<HTMLElement>("#player")!;
const toast = document.querySelector<HTMLDivElement>("#toast")!;
const audioInput = document.querySelector<HTMLInputElement>("#audio-input")!;
const coverInput = document.querySelector<HTMLInputElement>("#cover-input")!;
const searchInput = document.querySelector<HTMLInputElement>("#search-input")!;
const nowPlayingOverlay = document.querySelector<HTMLDivElement>("#now-playing-overlay")!;
const statsOverlay = document.querySelector<HTMLDivElement>("#stats-overlay")!;
const audio = new Audio();

let tracks: Track[] = [];
let currentTrackId: string | null = null;
let currentAudioUrl: string | null = null;
let coverUrls = new Map<string, { blob: Blob; url: string }>();
let rustCore: RustCore | null = null;
let shuffleEnabled = false;
let repeatTrack = false;
let segmentRepeatEnabled = false;
let statsPeriod: "month" | "year" = "month";
let lastListenSample: { trackId: string; mediaTime: number; wallTime: number } | null = null;
const pendingListening = new Map<string, ListeningBucket>();
let toastTimer = 0;
let listeningFlushTimer = 0;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, databaseVersion);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(trackStoreName)) {
        database.createObjectStore(trackStoreName, { keyPath: "id" });
      }
      if (!database.objectStoreNames.contains(listeningStoreName)) {
        database.createObjectStore(listeningStoreName, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the local music library."));
  });
}

function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDatabase().then((database) => new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = action(transaction.objectStore(storeName));
    let result: { value: T } | undefined;
    request.onsuccess = () => {
      result = { value: request.result };
    };
    request.onerror = () => reject(request.error ?? new Error("Could not access the local music library."));
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("The library update was interrupted."));
    };
    transaction.oncomplete = () => {
      database.close();
      if (result) resolve(result.value);
      else reject(new Error("The library transaction completed without a result."));
    };
    transaction.onerror = () => reject(transaction.error ?? new Error("The library update failed."));
  }));
}

function getAllTracks(): Promise<Track[]> {
  return withStore(trackStoreName, "readonly", (store) => store.getAll());
}

function saveTrack(track: Track): Promise<IDBValidKey> {
  return withStore(trackStoreName, "readwrite", (store) => store.put(track));
}

function removeTrackFromDatabase(id: string): Promise<undefined> {
  return withStore(trackStoreName, "readwrite", (store) => store.delete(id));
}

function getAllListening(): Promise<ListeningBucket[]> {
  return withStore(listeningStoreName, "readonly", (store) => store.getAll());
}

function localDay(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function persistListeningBatch(batch: ListeningBucket[]): Promise<void> {
  return openDatabase().then((database) => new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(listeningStoreName, "readwrite");
    const store = transaction.objectStore(listeningStoreName);
    for (const update of batch) {
      const request = store.get(update.id) as IDBRequest<ListeningBucket | undefined>;
      request.onsuccess = () => {
        const existing = request.result;
        store.put({ ...update, milliseconds: update.milliseconds + (existing?.milliseconds ?? 0) });
      };
    }
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Listening history could not be saved."));
    };
    transaction.onerror = () => reject(transaction.error ?? new Error("Listening history could not be saved."));
  }));
}

function queueListeningTime(trackId: string, milliseconds: number): void {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return;
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;
  const day = localDay(Date.now());
  const id = `${day}:${trackId}`;
  const existing = pendingListening.get(id);
  pendingListening.set(id, {
    id,
    trackId,
    day,
    artist: track.artist,
    album: track.album,
    milliseconds: milliseconds + (existing?.milliseconds ?? 0),
  });
  if (!listeningFlushTimer) {
    listeningFlushTimer = window.setTimeout(() => {
      listeningFlushTimer = 0;
      void flushListening();
    }, 12000);
  }
}

let listeningFlush: Promise<void> | null = null;

function flushListening(): Promise<void> {
  if (listeningFlush) return listeningFlush;
  const batch = [...pendingListening.values()];
  if (!batch.length) return Promise.resolve();
  for (const item of batch) pendingListening.delete(item.id);

  listeningFlush = persistListeningBatch(batch)
    .then(() => {
      if (!statsOverlay.hidden) return refreshStats();
      return undefined;
    })
    .catch((error: unknown) => {
      for (const item of batch) {
        const queued = pendingListening.get(item.id);
        pendingListening.set(item.id, {
          ...item,
          milliseconds: item.milliseconds + (queued?.milliseconds ?? 0),
        });
      }
      showToast(`Couldn't save listening history: ${error instanceof Error ? error.message : "storage error"}`, true);
    })
    .finally(() => {
      listeningFlush = null;
    });
  return listeningFlush;
}

function sampleListeningTime(includePauseBoundary = false): void {
  const trackId = currentTrackId;
  const mediaTime = audio.currentTime;
  const wallTime = performance.now();
  if (!trackId || (!includePauseBoundary && audio.paused) || audio.seeking || !Number.isFinite(mediaTime)) {
    lastListenSample = null;
    return;
  }

  const previous = lastListenSample;
  lastListenSample = { trackId, mediaTime, wallTime };
  if (previous?.trackId !== trackId || !rustCore) return;
  queueListeningTime(
    trackId,
    rustCore.creditedMilliseconds(previous.mediaTime, mediaTime, wallTime - previous.wallTime),
  );
}

function getWasmFunction(exports: WebAssembly.Exports, name: string): (...values: number[]) => number {
  const value = exports[name];
  if (typeof value !== "function") throw new Error(`Rust core is missing ${name}.`);
  return value as (...values: number[]) => number;
}

async function loadRustCore(): Promise<RustCore> {
  const response = await fetch(`${import.meta.env.BASE_URL}prpl3_core.wasm`);
  if (!response.ok) throw new Error("The Rust playback core could not be loaded.");
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  return {
    clampLoopPoint: getWasmFunction(instance.exports, "prpl3_clamp_loop_point"),
    loopTarget: getWasmFunction(instance.exports, "prpl3_loop_target"),
    creditedMilliseconds: getWasmFunction(instance.exports, "prpl3_credited_milliseconds"),
  };
}

function readTags(file: File): Promise<ParsedTags> {
  return new Promise((resolve, reject) => {
    readMediaTags(file, {
      onSuccess: ({ tags }) => resolve(tags),
      onError: (error) => reject(error),
    });
  });
}

function fallbackTitle(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim() || "Untitled track";
}

function pictureToBlob(picture: ParsedTags["picture"]): Blob | null {
  if (!picture?.data.length) return null;
  return new Blob([new Uint8Array(picture.data)], { type: picture.format || "image/jpeg" });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function initials(title: string): string {
  const words = title.trim().split(/\s+/).filter(Boolean);
  return escapeHtml(words.slice(0, 2).map((word) => word[0]).join("").toUpperCase() || "♪");
}

function getCoverUrl(track: Track): string | null {
  if (!track.cover) return null;
  let cover = coverUrls.get(track.id);
  if (cover?.blob !== track.cover) {
    if (cover) URL.revokeObjectURL(cover.url);
    cover = { blob: track.cover, url: URL.createObjectURL(track.cover) };
    coverUrls.set(track.id, cover);
  }
  return cover.url;
}

function coverMarkup(track: Track, className: string): string {
  const coverUrl = getCoverUrl(track);
  if (coverUrl) {
    return `<div class="${className} cover-art"><img src="${escapeHtml(coverUrl)}" alt="" /></div>`;
  }
  return `<div class="${className} cover-art cover-placeholder" aria-hidden="true"><span>${initials(track.title)}</span><i></i></div>`;
}

function showToast(message: string, isError = false): void {
  window.clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.toggle("toast-error", isError);
  toast.classList.add("toast-visible");
  toastTimer = window.setTimeout(() => toast.classList.remove("toast-visible"), 3600);
}

function selectedTrack(): Track | undefined {
  return tracks.find((track) => track.id === currentTrackId);
}

function renderLibrary(): void {
  const query = searchInput.value.trim().toLocaleLowerCase();
  const filteredTracks = [...tracks]
    .sort((a, b) => b.addedAt - a.addedAt)
    .filter((track) => `${track.title} ${track.artist} ${track.album}`.toLocaleLowerCase().includes(query));

  document.querySelector("#track-count")!.textContent = `${tracks.length} ${tracks.length === 1 ? "track" : "tracks"}`;
  document.querySelector("#empty-state")!.classList.toggle("empty-state-visible", tracks.length === 0);
  document.querySelector("#no-results")!.toggleAttribute("hidden", tracks.length === 0 || filteredTracks.length !== 0);

  grid.innerHTML = filteredTracks.map((track, index) => `
    <article class="track-card ${track.id === currentTrackId ? "track-card-current" : ""}">
      <button class="track-card-main" type="button" data-action="play" data-id="${escapeHtml(track.id)}" aria-label="Play ${escapeHtml(track.title)} by ${escapeHtml(track.artist)}">
        <span class="track-number">${String(index + 1).padStart(2, "0")}</span>
        ${coverMarkup(track, "track-cover")}
        <span class="track-copy">
          <span class="track-title">${escapeHtml(track.title)}</span>
          <span class="track-artist">${escapeHtml(track.artist)}</span>
        </span>
        <span class="track-play" aria-hidden="true">${track.id === currentTrackId && !audio.paused ? "Ⅱ" : "▶"}</span>
      </button>
      <span class="track-album">${escapeHtml(track.album || "—")}</span>
    </article>
  `).join("");
}

function renderPlayer(): void {
  const track = selectedTrack();
  if (!track) {
    player.innerHTML = `<span class="player-empty">Nothing playing</span>`;
    renderNowPlaying();
    return;
  }

  player.innerHTML = `
    <button class="player-open" type="button" data-action="open-player" aria-label="Open now playing">
      ${coverMarkup(track, "player-cover")}
      <span class="player-track-copy">
        <span class="player-title">${escapeHtml(track.title)}</span>
        <span class="player-artist">${escapeHtml(track.artist)}</span>
      </span>
    </button>
    <button class="player-toggle" type="button" data-action="toggle-play" aria-label="${audio.paused ? "Play" : "Pause"}">
      ${audio.paused ? "▶" : "Ⅱ"}
    </button>
  `;
  renderNowPlaying();
}

function renderNowPlaying(): void {
  const content = document.querySelector<HTMLDivElement>("#now-playing-content")!;
  const track = selectedTrack();
  if (!track) {
    content.innerHTML = "";
    return;
  }

  const hasLoopPoints = track.loopStart !== null && track.loopEnd !== null && track.loopEnd > track.loopStart;
  content.innerHTML = `
    ${coverMarkup(track, "now-playing-cover")}
    <div class="now-playing-meta">
      <h1 class="now-playing-title" id="now-playing-title">${escapeHtml(track.title)}</h1>
      <p class="now-playing-artist">${escapeHtml(track.artist)}</p>
    </div>
    <div class="now-playing-timeline">
      <span id="expanded-current-time">${formatTime(audio.currentTime)}</span>
      <input id="expanded-seek" type="range" min="0" max="1000" value="0" aria-label="Seek through track" />
      <span id="expanded-duration">${formatTime(audio.duration)}</span>
    </div>
    <div class="now-playing-controls">
      <button class="mode-button" type="button" data-action="toggle-shuffle" aria-label="Shuffle" aria-pressed="${shuffleEnabled}">
        <span aria-hidden="true">⤨</span><small>Shuffle</small>
      </button>
      <button class="transport-button" type="button" data-action="previous-track" aria-label="Previous track">|◀</button>
      <button class="transport-button transport-button-primary" type="button" data-action="toggle-play" aria-label="${audio.paused ? "Play" : "Pause"}">${audio.paused ? "▶" : "Ⅱ"}</button>
      <button class="transport-button" type="button" data-action="next-track" aria-label="Next track">▶|</button>
      <button class="mode-button" type="button" data-action="toggle-repeat" aria-label="Repeat track" aria-pressed="${repeatTrack}">
        <span aria-hidden="true">↻</span><small>Repeat</small>
      </button>
    </div>
    <div class="segment-loop">
      <p class="segment-title">A–B loop</p>
      <div class="segment-controls">
        <button type="button" data-action="set-loop-start">Set A</button>
        <button type="button" data-action="set-loop-end">Set B</button>
        <button type="button" data-action="toggle-segment-loop" aria-pressed="${segmentRepeatEnabled}" ${hasLoopPoints ? "" : "disabled"}>A–B ${segmentRepeatEnabled ? "On" : "Off"}</button>
      </div>
      <p class="segment-readout">A ${track.loopStart === null ? "—:——" : formatTime(track.loopStart)} · B ${track.loopEnd === null ? "—:——" : formatTime(track.loopEnd)}</p>
    </div>
  `;
  updateProgress();
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${remainder}`;
}

function formatListenTime(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60000);
  if (minutes === 0) return milliseconds > 0 ? "<1 min" : "0 min";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

function renderStatGroup(title: string, rows: Map<string, number>): string {
  const entries = [...rows.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return `
    <section class="stats-group">
      <h3>${title}</h3>
      ${entries.length
        ? entries.map(([name, milliseconds]) => `
          <div class="stats-row">
            <span class="stats-row-name">${escapeHtml(name)}</span>
            <span class="stats-row-time">${formatListenTime(milliseconds)}</span>
          </div>
        `).join("")
        : `<p class="stats-empty">No listening time yet.</p>`}
    </section>
  `;
}

async function refreshStats(): Promise<void> {
  const statsContent = document.querySelector<HTMLDivElement>("#stats-content")!;
  const buckets = await getAllListening();
  const now = new Date();
  const year = String(now.getFullYear());
  const month = `${year}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const periodBuckets = buckets.filter((bucket) => bucket.day.startsWith(statsPeriod === "month" ? month : year));
  const artistTotals = new Map<string, number>();
  const albumTotals = new Map<string, number>();
  let totalMilliseconds = 0;

  for (const bucket of periodBuckets) {
    totalMilliseconds += bucket.milliseconds;
    artistTotals.set(bucket.artist, (artistTotals.get(bucket.artist) ?? 0) + bucket.milliseconds);
    const albumName = `${bucket.album} · ${bucket.artist}`;
    albumTotals.set(albumName, (albumTotals.get(albumName) ?? 0) + bucket.milliseconds);
  }

  statsContent.innerHTML = `
    <div class="stats-total">
      <strong>${formatListenTime(totalMilliseconds)}</strong>
      <span>${statsPeriod === "month" ? "listened this month" : "listened this year"}</span>
    </div>
    <div class="stats-lists">
      ${renderStatGroup("Artists", artistTotals)}
      ${renderStatGroup("Albums", albumTotals)}
    </div>
  `;
}

function updateProgress(): void {
  const seekBar = document.querySelector<HTMLInputElement>("#expanded-seek");
  if (!seekBar) return;
  const duration = audio.duration || 0;
  seekBar.value = duration ? String(Math.round((audio.currentTime / duration) * 1000)) : "0";
  document.querySelector("#expanded-current-time")!.textContent = formatTime(audio.currentTime);
  document.querySelector("#expanded-duration")!.textContent = formatTime(duration);
}

function updateCurrentTrack(trackId: string): void {
  if (currentTrackId !== trackId) segmentRepeatEnabled = false;
  currentTrackId = trackId;
  renderLibrary();
  renderPlayer();
  renderDetails();
}

async function playTrack(trackId: string): Promise<void> {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;

  if (track.id === currentTrackId && !audio.paused) {
    audio.pause();
    return;
  }

  if (track.id !== currentTrackId) {
    sampleListeningTime(true);
    lastListenSample = null;
    void flushListening();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
    currentAudioUrl = URL.createObjectURL(track.audio);
    audio.src = currentAudioUrl;
    updateCurrentTrack(track.id);
  }

  try {
    await audio.play();
  } catch (error) {
    showToast(`Couldn't play this track: ${error instanceof Error ? error.message : "audio playback failed"}`, true);
  }
}

async function refreshTracks(): Promise<void> {
  const updatedTracks = (await getAllTracks()).map((track) => ({
    ...track,
    loopStart: typeof track.loopStart === "number" ? track.loopStart : null,
    loopEnd: typeof track.loopEnd === "number" ? track.loopEnd : null,
  }));
  const updatedById = new Map(updatedTracks.map((track) => [track.id, track]));
  for (const [id, cover] of coverUrls) {
    if (updatedById.get(id)?.cover !== cover.blob) {
      URL.revokeObjectURL(cover.url);
      coverUrls.delete(id);
    }
  }
  tracks = updatedTracks;
  if (currentTrackId && !tracks.some((track) => track.id === currentTrackId)) {
    currentTrackId = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
    currentAudioUrl = null;
  }
  renderLibrary();
  renderPlayer();
}

async function importFiles(files: FileList | null): Promise<void> {
  if (!files?.length) return;
  const selectedFiles = Array.from(files);
  let imported = 0;
  let unreadableTags = 0;
  let saveError: string | null = null;

  showToast(`Adding ${selectedFiles.length} ${selectedFiles.length === 1 ? "track" : "tracks"}…`);
  for (const file of selectedFiles) {
    let tags: ParsedTags = {};
    try {
      tags = await readTags(file);
    } catch {
      unreadableTags++;
    }

    const track: Track = {
      id: crypto.randomUUID(),
      title: tags.title?.trim() || fallbackTitle(file.name),
      artist: tags.artist?.trim() || "Unknown artist",
      album: tags.album?.trim() || "Unknown album",
      fileName: file.name,
      audio: file,
      cover: pictureToBlob(tags.picture),
      addedAt: Date.now() + imported,
      loopStart: null,
      loopEnd: null,
    };

    try {
      await saveTrack(track);
      imported++;
    } catch (error) {
      saveError = `Couldn't save ${file.name}: ${error instanceof Error ? error.message : "storage is unavailable"}`;
      break;
    }
  }

  await refreshTracks();
  if (imported > 0) {
    showToast(saveError
      ? `Added ${imported} track${imported === 1 ? "" : "s"}, but ${saveError.toLowerCase()}`
      : unreadableTags > 0
      ? `Added ${imported} track${imported === 1 ? "" : "s"}. Some tags couldn't be read; you can edit them here.`
      : `Added ${imported} track${imported === 1 ? "" : "s"} to your library.`);
  }
  if (saveError && imported === 0) showToast(saveError, true);
}

function renderDetails(): void {
  const track = selectedTrack();
  const panel = document.querySelector<HTMLDivElement>("#details-panel")!;
  if (!track) {
    panel.innerHTML = "";
    return;
  }

  panel.innerHTML = `
    <div class="details-heading"><span class="eyebrow">Track details</span></div>
    ${coverMarkup(track, "details-cover")}
    <form id="details-form" class="details-form">
      <label>Title<input name="title" maxlength="160" required value="${escapeHtml(track.title)}" /></label>
      <label>Artist<input name="artist" maxlength="160" value="${escapeHtml(track.artist)}" /></label>
      <label>Album<input name="album" maxlength="160" value="${escapeHtml(track.album)}" /></label>
      <div class="details-actions">
        <button class="button button-secondary button-small" type="button" data-action="add-cover">Change cover</button>
        <button class="button button-primary button-small" type="submit">Save changes</button>
      </div>
    </form>
    <p class="details-file">Original file <span>${escapeHtml(track.fileName)}</span></p>
    <button class="remove-track" type="button" data-action="remove-track" data-id="${escapeHtml(track.id)}">Remove from library</button>
  `;
}

async function saveDetails(form: HTMLFormElement): Promise<void> {
  const track = selectedTrack();
  if (!track) return;
  const fields = new FormData(form);
  const title = String(fields.get("title") ?? "").trim();
  if (!title) {
    showToast("A track needs a title.", true);
    return;
  }

  const updatedTrack: Track = {
    ...track,
    title,
    artist: String(fields.get("artist") ?? "").trim() || "Unknown artist",
    album: String(fields.get("album") ?? "").trim() || "Unknown album",
  };
  await saveTrack(updatedTrack);
  await refreshTracks();
  renderDetails();
  showToast("Track details saved in your library.");
}

async function changeCover(file: File | undefined): Promise<void> {
  const track = selectedTrack();
  if (!track || !file) return;
  if (!file.type.startsWith("image/")) {
    showToast("Choose an image file for the cover.", true);
    return;
  }
  await saveTrack({ ...track, cover: file });
  await refreshTracks();
  renderDetails();
  showToast("Cover art updated.");
}

async function removeTrack(trackId: string): Promise<void> {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;
  await removeTrackFromDatabase(trackId);
  await refreshTracks();
  renderDetails();
  showToast(`Removed ${track.title} from your library.`);
}

function updateOverlayState(): void {
  document.body.classList.toggle("overlay-open", !nowPlayingOverlay.hidden || !statsOverlay.hidden);
}

function openNowPlaying(): void {
  if (!selectedTrack()) return;
  nowPlayingOverlay.hidden = false;
  updateOverlayState();
  renderNowPlaying();
}

function openStats(): void {
  statsOverlay.hidden = false;
  updateOverlayState();
  void flushListening().then(refreshStats).catch((error: unknown) => {
    showToast(`Couldn't load listening stats: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
}

function closeOverlay(overlay: HTMLElement): void {
  overlay.hidden = true;
  updateOverlayState();
}

async function setLoopPoint(point: "start" | "end"): Promise<void> {
  const track = selectedTrack();
  if (!track) {
    showToast("Choose a track first.", true);
    return;
  }
  if (!Number.isFinite(audio.duration) || audio.duration <= 0 || !rustCore) {
    showToast("Wait for the track to load before setting loop points.", true);
    return;
  }

  const position = rustCore.clampLoopPoint(audio.currentTime, audio.duration);
  if (point === "start") {
    const invalidEnd = track.loopEnd !== null && track.loopEnd <= position;
    await saveTrack({ ...track, loopStart: position, loopEnd: invalidEnd ? null : track.loopEnd });
    if (invalidEnd) segmentRepeatEnabled = false;
  } else {
    if (track.loopStart === null) {
      showToast("Set A before setting B.", true);
      return;
    }
    if (position <= track.loopStart) {
      showToast("Point B must be after point A.", true);
      return;
    }
    await saveTrack({ ...track, loopEnd: position });
  }

  await refreshTracks();
  renderDetails();
  showToast(`Loop point ${point === "start" ? "A" : "B"} set at ${formatTime(position)}.`);
}

function toggleSegmentLoop(): void {
  const track = selectedTrack();
  if (!track || track.loopStart === null || track.loopEnd === null || track.loopEnd <= track.loopStart) {
    showToast("Set valid A and B points first.", true);
    return;
  }
  segmentRepeatEnabled = !segmentRepeatEnabled;
  if (segmentRepeatEnabled && (audio.currentTime < track.loopStart || audio.currentTime >= track.loopEnd)) {
    audio.currentTime = track.loopStart;
  }
  renderNowPlaying();
}

function nextTrack(): void {
  if (!tracks.length) return;
  const orderedTracks = [...tracks].sort((a, b) => a.addedAt - b.addedAt);
  const currentIndex = orderedTracks.findIndex((track) => track.id === currentTrackId);
  let next = orderedTracks[(currentIndex + 1 + orderedTracks.length) % orderedTracks.length];
  if (shuffleEnabled && orderedTracks.length > 1) {
    const choices = orderedTracks.filter((track) => track.id !== currentTrackId);
    next = choices[Math.floor(Math.random() * choices.length)];
  }
  if (next.id === currentTrackId) {
    audio.currentTime = 0;
    if (audio.paused) void audio.play();
    return;
  }
  void playTrack(next.id);
}

function previousTrack(): void {
  if (!tracks.length) return;
  const orderedTracks = [...tracks].sort((a, b) => a.addedAt - b.addedAt);
  const currentIndex = orderedTracks.findIndex((track) => track.id === currentTrackId);
  const previous = orderedTracks[(currentIndex - 1 + orderedTracks.length) % orderedTracks.length];
  if (previous.id === currentTrackId) {
    audio.currentTime = 0;
    if (audio.paused) void audio.play();
    return;
  }
  void playTrack(previous.id);
}

app.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-action]");
  if (!button) return;

  const { action, id } = button.dataset;
  if (action === "open-import") audioInput.click();
  if (action === "open-player") openNowPlaying();
  if (action === "close-player") closeOverlay(nowPlayingOverlay);
  if (action === "open-stats") openStats();
  if (action === "close-stats") closeOverlay(statsOverlay);
  if (action === "play" && id) void playTrack(id);
  if (action === "toggle-play") {
    if (currentTrackId) void playTrack(currentTrackId);
  }
  if (action === "toggle-shuffle") {
    shuffleEnabled = !shuffleEnabled;
    renderNowPlaying();
  }
  if (action === "toggle-repeat") {
    repeatTrack = !repeatTrack;
    renderNowPlaying();
  }
  if (action === "toggle-segment-loop") toggleSegmentLoop();
  if (action === "set-loop-start") void setLoopPoint("start").catch((error: unknown) => {
    showToast(`Couldn't save loop point: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
  if (action === "set-loop-end") void setLoopPoint("end").catch((error: unknown) => {
    showToast(`Couldn't save loop point: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
  if (action === "previous-track") previousTrack();
  if (action === "next-track") nextTrack();
  if (action === "add-cover") coverInput.click();
  if (action === "remove-track" && id) void removeTrack(id).catch((error: unknown) => {
    showToast(`Couldn't remove track: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
});

app.addEventListener("click", (event) => {
  const target = event.target;
  if (target === nowPlayingOverlay) closeOverlay(nowPlayingOverlay);
  if (target === statsOverlay) closeOverlay(statsOverlay);
  const periodButton = (target as HTMLElement).closest<HTMLButtonElement>("[data-period]");
  if (periodButton?.dataset.period === "month" || periodButton?.dataset.period === "year") {
    statsPeriod = periodButton.dataset.period;
    statsOverlay.querySelectorAll<HTMLButtonElement>("[data-period]").forEach((button) => {
      button.classList.toggle("period-active", button.dataset.period === statsPeriod);
    });
    void refreshStats().catch((error: unknown) => {
      showToast(`Couldn't load listening stats: ${error instanceof Error ? error.message : "storage error"}`, true);
    });
  }
});

audioInput.addEventListener("change", () => {
  void importFiles(audioInput.files).catch((error: unknown) => {
    showToast(`Couldn't import music: ${error instanceof Error ? error.message : "storage error"}`, true);
  }).finally(() => {
    audioInput.value = "";
  });
});

coverInput.addEventListener("change", () => {
  void changeCover(coverInput.files?.[0]).catch((error: unknown) => {
    showToast(`Couldn't update cover: ${error instanceof Error ? error.message : "storage error"}`, true);
  }).finally(() => {
    coverInput.value = "";
  });
});

searchInput.addEventListener("input", renderLibrary);

app.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || form.id !== "details-form") return;
  event.preventDefault();
  void saveDetails(form).catch((error: unknown) => {
    showToast(`Couldn't save track details: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
});

nowPlayingOverlay.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.id !== "expanded-seek" || !Number.isFinite(audio.duration)) return;
  audio.currentTime = (Number(input.value) / 1000) * audio.duration;
});

audio.addEventListener("timeupdate", () => {
  sampleListeningTime();
  const track = selectedTrack();
  if (
    segmentRepeatEnabled
    && track
    && track.loopStart !== null
    && track.loopEnd !== null
    && rustCore
  ) {
    const target = rustCore.loopTarget(audio.currentTime, track.loopStart, track.loopEnd, 1);
    if (target >= 0) audio.currentTime = target;
  }
  updateProgress();
});
audio.addEventListener("loadedmetadata", updateProgress);
audio.addEventListener("play", () => {
  sampleListeningTime();
  renderPlayer();
  renderLibrary();
});
audio.addEventListener("pause", () => {
  sampleListeningTime(true);
  lastListenSample = null;
  void flushListening();
  renderPlayer();
  renderLibrary();
});
audio.addEventListener("seeking", () => {
  lastListenSample = null;
});
audio.addEventListener("seeked", () => {
  sampleListeningTime();
});
audio.addEventListener("ended", () => {
  sampleListeningTime(true);
  lastListenSample = null;
  void flushListening();
  if (repeatTrack) {
    audio.currentTime = 0;
    void audio.play();
    return;
  }
  if (tracks.length > 1) nextTrack();
  renderPlayer();
  renderLibrary();
});
audio.addEventListener("error", () => {
  if (currentTrackId) showToast("This audio file couldn't be played in this browser.", true);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "/" && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) {
    event.preventDefault();
    searchInput.focus();
  }
  if (event.key === "Escape") {
    if (!nowPlayingOverlay.hidden) closeOverlay(nowPlayingOverlay);
    else if (!statsOverlay.hidden) closeOverlay(statsOverlay);
    else if (document.activeElement === searchInput) {
      searchInput.value = "";
      renderLibrary();
      searchInput.blur();
    }
  }
});

window.setInterval(() => {
  void flushListening();
}, 12000);
window.addEventListener("pagehide", () => {
  sampleListeningTime(true);
  void flushListening();
});

async function initialize(): Promise<void> {
  try {
    rustCore = await loadRustCore();
    await refreshTracks();
    renderDetails();
  } catch (error) {
    showToast(`Couldn't open your local library: ${error instanceof Error ? error.message : "browser storage is unavailable"}`, true);
  }
}

void initialize();
