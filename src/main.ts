import { Capacitor } from "@capacitor/core";
import { MediaSession } from "@capgo/capacitor-media-session";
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
  favorite: boolean;
  playCount: number;
};

type Playlist = {
  id: string;
  name: string;
  trackIds: string[];
  createdAt: number;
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
  crossfadeOutGain: (progress: number) => number;
  crossfadeInGain: (progress: number) => number;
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
const databaseVersion = 3;
const trackStoreName = "tracks";
const listeningStoreName = "listening";
const playlistStoreName = "playlists";
const queueStorageKey = "prpl3-queue";
const playbackPositionStorageKey = "prpl3-playback-position";
const app = document.querySelector<HTMLDivElement>("#app")!;
const grid = document.querySelector<HTMLDivElement>("#track-grid")!;
const player = document.querySelector<HTMLElement>("#player")!;
const toast = document.querySelector<HTMLDivElement>("#toast")!;
const audioInput = document.querySelector<HTMLInputElement>("#audio-input")!;
const coverInput = document.querySelector<HTMLInputElement>("#cover-input")!;
const searchInput = document.querySelector<HTMLInputElement>("#search-input")!;
const nowPlayingOverlay = document.querySelector<HTMLDivElement>("#now-playing-overlay")!;
const nowPlayingSheet = document.querySelector<HTMLElement>(".now-playing-sheet")!;
const settingsOverlay = document.querySelector<HTMLDivElement>("#settings-overlay")!;
const statsOverlay = document.querySelector<HTMLDivElement>("#stats-overlay")!;
const collectionsOverlay = document.querySelector<HTMLDivElement>("#collections-overlay")!;
const backupInput = document.querySelector<HTMLInputElement>("#backup-input")!;
let audio = new Audio();
let standbyAudio = new Audio();
audio.preload = "auto";
standbyAudio.preload = "auto";

let tracks: Track[] = [];
let playlists: Playlist[] = [];
let queueTrackIds: string[] = [];
let playbackHistory: string[] = [];
let currentTrackId: string | null = null;
let playlistTrackIdToAdd: string | null = null;
let selectedPlaylistId: string | null = null;
let currentAudioUrl: string | null = null;
let standbyAudioUrl: string | null = null;
let coverUrls = new Map<string, { blob: Blob; url: string }>();
let rustCore: RustCore | null = null;
let shuffleEnabled = false;
let repeatTrack = false;
let segmentRepeatEnabled = false;
let loopHelpOpen = false;
let statsPeriod: "month" | "year" = "month";
let sleepTimerId = 0;
let sleepAtTrackEnd = false;
let sleepTimerMinutes = 0;
const savedCrossfadeSeconds = Number(localStorage.getItem("prpl3-crossfade-seconds") ?? "0");
const savedPlaybackVolume = Number(localStorage.getItem("prpl3-playback-volume") ?? "1");
let crossfadeSeconds = [0, 3, 5, 8, 12].includes(savedCrossfadeSeconds) ? savedCrossfadeSeconds : 0;
let playbackVolume = Number.isFinite(savedPlaybackVolume) ? Math.min(1, Math.max(0, savedPlaybackVolume)) : 1;
let normalizationEnabled = localStorage.getItem("prpl3-normalization") === "true";
let gaplessEnabled = localStorage.getItem("prpl3-gapless") !== "false";
const themePalettes = {
  purple: { accent: "#a68aff", dark: "#7255c6", rgb: "166, 138, 255" },
  blue: { accent: "#79a8ff", dark: "#4778d6", rgb: "121, 168, 255" },
  teal: { accent: "#5bd6c2", dark: "#299d90", rgb: "91, 214, 194" },
  rose: { accent: "#ff85b4", dark: "#d84f89", rgb: "255, 133, 180" },
} as const;
type ThemeName = keyof typeof themePalettes;
const storedTheme = localStorage.getItem("prpl3-theme");
let themeName: ThemeName = storedTheme && Object.prototype.hasOwnProperty.call(themePalettes, storedTheme)
  ? storedTheme as ThemeName
  : "purple";
const storedScale = Number(localStorage.getItem("prpl3-ui-scale") ?? "110");
let uiScale = Number.isFinite(storedScale) ? Math.round(Math.min(120, Math.max(90, storedScale)) / 5) * 5 : 110;
let compactLibrary = localStorage.getItem("prpl3-compact-library") === "true";
let rememberLibraryState = localStorage.getItem("prpl3-remember-library") === "true";
let restorePlayback = localStorage.getItem("prpl3-resume-playback") === "true";
let reduceMotion = localStorage.getItem("prpl3-reduce-motion") === "true";
let highContrast = localStorage.getItem("prpl3-high-contrast") === "true";
let lastPositionWrite = 0;
const allowedSorts = ["added", "title", "artist", "album", "most-played", "favorites"];
const storedDefaultSort = localStorage.getItem("prpl3-default-sort");
let defaultSort = storedDefaultSort && allowedSorts.includes(storedDefaultSort) ? storedDefaultSort : "added";
const savedSort = localStorage.getItem("prpl3-sort");
const initialSort = rememberLibraryState && savedSort && allowedSorts.includes(savedSort) ? savedSort : defaultSort;
document.querySelector<HTMLSelectElement>("#sort-select")!.value = initialSort;
if (rememberLibraryState) {
  searchInput.value = localStorage.getItem("prpl3-search") ?? "";
}
let crossfadeStarted = false;
let crossfadeGeneration = 0;
let standbyTrackId: string | null = null;
let lastMediaPositionUpdate = 0;
let audioContext: AudioContext | null = null;
let normalizationCompressor: DynamicsCompressorNode | null = null;
const audioSources = new Map<HTMLAudioElement, MediaElementAudioSourceNode>();
let lastListenSample: { trackId: string; mediaTime: number; wallTime: number } | null = null;
const pendingListening = new Map<string, ListeningBucket>();
let toastTimer = 0;
let listeningFlushTimer = 0;

function loadQueue(): string[] {
  try {
    const savedQueue: unknown = JSON.parse(localStorage.getItem(queueStorageKey) ?? "[]");
    return Array.isArray(savedQueue) ? savedQueue.filter((id): id is string => typeof id === "string") : [];
  } catch {
    showToast("Couldn't restore the saved queue. Starting with an empty queue.", true);
    return [];
  }
}

function persistQueue(): void {
  try {
    localStorage.setItem(queueStorageKey, JSON.stringify(queueTrackIds));
  } catch (error) {
    showToast(`Couldn't save the queue: ${error instanceof Error ? error.message : "storage error"}`, true);
  }
}

queueTrackIds = loadQueue();

function applyAppearanceSettings(): void {
  const palette = themePalettes[themeName];
  const root = document.documentElement;
  root.style.setProperty("--purple", palette.accent);
  root.style.setProperty("--violet", palette.dark);
  root.style.setProperty("--accent", palette.accent);
  root.style.setProperty("--accent-dark", palette.dark);
  root.style.setProperty("--accent-rgb", palette.rgb);
  root.style.zoom = String(uiScale / 100);
  root.style.setProperty("--overlay-height", `${10000 / uiScale}dvh`);
  document.body.classList.toggle("compact-library", compactLibrary);
  document.body.classList.toggle("reduce-motion", reduceMotion);
  document.body.classList.toggle("high-contrast", highContrast);
}

function renderSettings(): void {
  document.querySelector<HTMLSelectElement>("#theme-color-select")!.value = themeName;
  document.querySelector<HTMLInputElement>("#ui-scale")!.value = String(uiScale);
  document.querySelector<HTMLOutputElement>("#ui-scale-value")!.value = `${uiScale}%`;
  document.querySelector<HTMLInputElement>("#compact-library-toggle")!.checked = compactLibrary;
  document.querySelector<HTMLSelectElement>("#settings-sort-select")!.value = defaultSort;
  document.querySelector<HTMLInputElement>("#remember-library-toggle")!.checked = rememberLibraryState;
  document.querySelector<HTMLInputElement>("#resume-playback-toggle")!.checked = restorePlayback;
  document.querySelector<HTMLSelectElement>("#settings-crossfade-select")!.value = String(crossfadeSeconds);
  document.querySelector<HTMLInputElement>("#normalization-toggle")!.checked = normalizationEnabled;
  document.querySelector<HTMLInputElement>("#gapless-toggle")!.checked = gaplessEnabled;
  document.querySelector<HTMLInputElement>("#reduce-motion-toggle")!.checked = reduceMotion;
  document.querySelector<HTMLInputElement>("#high-contrast-toggle")!.checked = highContrast;
}

function persistPlaybackPosition(force = false): void {
  if (!restorePlayback || !currentTrackId || !Number.isFinite(audio.currentTime)) return;
  const now = Date.now();
  if (!force && now - lastPositionWrite < 3000) return;
  try {
    localStorage.setItem(playbackPositionStorageKey, JSON.stringify({
      trackId: currentTrackId,
      position: audio.currentTime,
    }));
    lastPositionWrite = now;
  } catch (error) {
    showToast(`Couldn't save playback position: ${error instanceof Error ? error.message : "storage error"}`, true);
  }
}

async function restorePlaybackPosition(): Promise<void> {
  if (!restorePlayback) return;
  const raw = localStorage.getItem(playbackPositionStorageKey);
  if (!raw) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast("Saved playback position was invalid and has been cleared.", true);
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast("Saved playback position was invalid and has been cleared.", true);
    return;
  }
  const saved = parsed as { trackId?: unknown; position?: unknown };
  if (typeof saved.trackId !== "string" || typeof saved.position !== "number"
    || !Number.isFinite(saved.position) || saved.position < 0) {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast("Saved playback position was invalid and has been cleared.", true);
    return;
  }
  const track = tracks.find((item) => item.id === saved.trackId);
  if (!track) {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast("The saved track is no longer in your library.", true);
    return;
  }

  currentTrackId = track.id;
  currentAudioUrl = URL.createObjectURL(track.audio);
  audio.src = currentAudioUrl;
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        audio.removeEventListener("loadedmetadata", onLoaded);
        audio.removeEventListener("error", onError);
      };
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(audio.error ?? new Error("The saved track could not be loaded."));
      };
      audio.addEventListener("loadedmetadata", onLoaded, { once: true });
      audio.addEventListener("error", onError, { once: true });
      audio.load();
    });
  } catch (error) {
    currentTrackId = null;
    audio.removeAttribute("src");
    audio.load();
    if (currentAudioUrl) URL.revokeObjectURL(currentAudioUrl);
    currentAudioUrl = null;
    throw error;
  }
  const lastPlayableTime = Number.isFinite(audio.duration) ? Math.max(0, audio.duration - 0.1) : saved.position;
  audio.currentTime = Math.min(saved.position, lastPlayableTime);
  lastPositionWrite = Date.now();
  renderLibrary();
  renderPlayer();
  await updateMediaMetadata();
  await updateMediaPlaybackState("paused");
}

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
      if (!database.objectStoreNames.contains(playlistStoreName)) {
        database.createObjectStore(playlistStoreName, { keyPath: "id" });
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

function getAllPlaylists(): Promise<Playlist[]> {
  return withStore(playlistStoreName, "readonly", (store) => store.getAll());
}

function savePlaylist(playlist: Playlist): Promise<IDBValidKey> {
  return withStore(playlistStoreName, "readwrite", (store) => store.put(playlist));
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
    crossfadeOutGain: getWasmFunction(instance.exports, "prpl3_crossfade_out_gain"),
    crossfadeInGain: getWasmFunction(instance.exports, "prpl3_crossfade_in_gain"),
  };
}

async function updateMediaMetadata(): Promise<void> {
  try {
    const track = selectedTrack();
    if (!track) return;
    const artworkSource = track.cover
      ? `data:${track.cover.type || "image/jpeg"};base64,${await blobToBase64(track.cover)}`
      : undefined;
    if (Capacitor.isNativePlatform()) {
      await MediaSession.setMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork: artworkSource ? [{ src: artworkSource, sizes: "512x512", type: track.cover?.type || "image/jpeg" }] : [],
      });
      return;
    }
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork: artworkSource ? [{ src: artworkSource, sizes: "512x512", type: track.cover?.type || "image/jpeg" }] : [],
      });
    }
  } catch (error) {
    showToast(`Couldn't update now-playing metadata: ${error instanceof Error ? error.message : "media session error"}`, true);
  }
}

async function updateMediaPlaybackState(state: "playing" | "paused" | "none"): Promise<void> {
  try {
    if (Capacitor.isNativePlatform()) {
      await MediaSession.setPlaybackState({ playbackState: state });
    } else if ("mediaSession" in navigator) {
      navigator.mediaSession.playbackState = state;
    }
  } catch (error) {
    showToast(`Couldn't update media controls: ${error instanceof Error ? error.message : "media session error"}`, true);
  }
}

function updateMediaPosition(): void {
  if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
  if (Capacitor.isNativePlatform()) {
    const now = performance.now();
    if (now - lastMediaPositionUpdate < 4000) return;
    lastMediaPositionUpdate = now;
    void MediaSession.setPositionState({
      duration: audio.duration,
      position: audio.currentTime,
      playbackRate: audio.playbackRate,
    }).catch((error: unknown) => {
      showToast(`Couldn't update media controls: ${error instanceof Error ? error.message : "media session error"}`, true);
    });
  } else if ("mediaSession" in navigator && navigator.mediaSession.setPositionState) {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      position: audio.currentTime,
      playbackRate: audio.playbackRate,
    });
  }
}

async function registerMediaControls(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    await MediaSession.setActionHandler({ action: "play" }, () => {
      if (currentTrackId) void playTrack(currentTrackId);
    });
    await MediaSession.setActionHandler({ action: "pause" }, () => audio.pause());
    await MediaSession.setActionHandler({ action: "stop" }, () => audio.pause());
    await MediaSession.setActionHandler({ action: "previoustrack" }, previousTrack);
    await MediaSession.setActionHandler({ action: "nexttrack" }, nextTrack);
    await MediaSession.setActionHandler({ action: "seekto" }, ({ seekTime }) => {
      if (seekTime != null) audio.currentTime = seekTime;
    });
    await MediaSession.setActionHandler({ action: "seekbackward" }, () => {
      audio.currentTime = Math.max(0, audio.currentTime - 10);
    });
    await MediaSession.setActionHandler({ action: "seekforward" }, () => {
      audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + 10);
    });
    return;
  }

  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.setActionHandler("play", () => {
    if (currentTrackId) void playTrack(currentTrackId);
  });
  navigator.mediaSession.setActionHandler("pause", () => audio.pause());
  navigator.mediaSession.setActionHandler("stop", () => audio.pause());
  navigator.mediaSession.setActionHandler("previoustrack", previousTrack);
  navigator.mediaSession.setActionHandler("nexttrack", nextTrack);
  navigator.mediaSession.setActionHandler("seekto", (details) => {
    if (details.seekTime !== undefined) audio.currentTime = details.seekTime;
  });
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
  const sortBy = document.querySelector<HTMLSelectElement>("#sort-select")?.value ?? "added";
  const filteredTracks = [...tracks]
    .sort((a, b) => {
      if (sortBy === "favorites" && a.favorite !== b.favorite) return a.favorite ? -1 : 1;
      if (sortBy === "title") return a.title.localeCompare(b.title) || a.artist.localeCompare(b.artist);
      if (sortBy === "artist") return a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title);
      if (sortBy === "album") return a.album.localeCompare(b.album) || a.title.localeCompare(b.title);
      if (sortBy === "most-played") {
        return b.playCount - a.playCount || b.addedAt - a.addedAt;
      }
      return b.addedAt - a.addedAt;
    })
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
      <div class="track-actions">
        <button type="button" class="track-action ${track.favorite ? "track-action-active" : ""}" data-action="toggle-favorite" data-id="${escapeHtml(track.id)}" aria-label="${track.favorite ? "Remove from" : "Add to"} favorites" aria-pressed="${track.favorite}">★</button>
        <button type="button" class="track-action" data-action="enqueue-track" data-id="${escapeHtml(track.id)}" aria-label="Add ${escapeHtml(track.title)} to queue">＋</button>
        <button type="button" class="track-action" data-action="add-to-playlist" data-id="${escapeHtml(track.id)}" aria-label="Add ${escapeHtml(track.title)} to a playlist">≡</button>
      </div>
    </article>
  `).join("");
}

function renderCollections(): void {
  const playlistList = document.querySelector<HTMLDivElement>("#playlist-list")!;
  const queueList = document.querySelector<HTMLDivElement>("#queue-list")!;
  playlistList.innerHTML = playlists.length
    ? playlists.map((playlist) => {
      const selected = playlist.id === selectedPlaylistId;
      const tracksMarkup = selected
        ? `<div class="playlist-tracks">${playlist.trackIds.map((trackId, index) => {
          const track = tracks.find((item) => item.id === trackId);
          if (!track) return "";
          return `<div class="collection-track">
            <span>${escapeHtml(track.title)} <small>${escapeHtml(track.artist)}</small></span>
            <div class="collection-track-actions">
              <button type="button" class="track-action" data-action="remove-from-playlist" data-playlist-id="${escapeHtml(playlist.id)}" data-id="${escapeHtml(track.id)}" aria-label="Remove ${escapeHtml(track.title)} from playlist">×</button>
              <button type="button" class="remove-from-library" data-action="remove-track" data-id="${escapeHtml(track.id)}" aria-label="Remove ${escapeHtml(track.title)} from library">Remove from library</button>
            </div>
          </div>`;
        }).join("")}</div>`
        : "";
      return `<section class="playlist-card">
        <div class="playlist-card-heading">
          <button type="button" class="playlist-name" data-action="select-playlist" data-id="${escapeHtml(playlist.id)}" aria-expanded="${selected}">${escapeHtml(playlist.name)} <small>${playlist.trackIds.length}</small></button>
          <div class="playlist-card-actions">
            ${playlistTrackIdToAdd
              ? `<button type="button" class="text-button" data-action="confirm-add-playlist-track" data-id="${escapeHtml(playlist.id)}">Add here</button>`
              : `<button type="button" class="text-button" data-action="play-playlist" data-id="${escapeHtml(playlist.id)}">Play</button>`}
            <button type="button" class="text-button" data-action="delete-playlist" data-id="${escapeHtml(playlist.id)}">Delete</button>
          </div>
        </div>
        ${tracksMarkup}
      </section>`;
    }).join("")
    : `<p class="collection-empty">No playlists yet.</p>`;

  const queue = queueTrackIds.map((id) => tracks.find((track) => track.id === id)).filter((track): track is Track => Boolean(track));
  queueList.innerHTML = queue.length
    ? queue.map((track, index) => `<div class="collection-track">
        <span>${escapeHtml(track.title)} <small>${escapeHtml(track.artist)}</small></span>
        <div class="queue-actions">
          <button type="button" class="track-action" data-action="move-queue" data-index="${index}" data-direction="-1" aria-label="Move ${escapeHtml(track.title)} up" ${index === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="track-action" data-action="move-queue" data-index="${index}" data-direction="1" aria-label="Move ${escapeHtml(track.title)} down" ${index === queue.length - 1 ? "disabled" : ""}>↓</button>
          <button type="button" class="track-action" data-action="remove-queue-track" data-index="${index}" aria-label="Remove ${escapeHtml(track.title)} from queue">×</button>
          <button type="button" class="remove-from-library" data-action="remove-track" data-id="${escapeHtml(track.id)}" aria-label="Remove ${escapeHtml(track.title)} from library">Remove from library</button>
        </div>
      </div>`).join("")
    : `<p class="collection-empty">Queue is empty.</p>`;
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
      <div class="segment-heading">
        <p class="segment-title">A–B loop</p>
        <button class="segment-info" type="button" data-action="toggle-loop-help" aria-label="About A–B loop" aria-expanded="${loopHelpOpen}">i</button>
      </div>
      <p class="segment-help" ${loopHelpOpen ? "" : "hidden"}>Set A and B to mark a section, then turn on A–B to repeat it. Points are saved for this song.</p>
      <div class="segment-controls">
        <button type="button" data-action="set-loop-start">Set A</button>
        <button type="button" data-action="set-loop-end">Set B</button>
        <button type="button" data-action="toggle-segment-loop" aria-pressed="${segmentRepeatEnabled}" ${hasLoopPoints ? "" : "disabled"}>A–B ${segmentRepeatEnabled ? "On" : "Off"}</button>
      </div>
      <p class="segment-readout">A ${track.loopStart === null ? "—:——" : formatTime(track.loopStart)} · B ${track.loopEnd === null ? "—:——" : formatTime(track.loopEnd)}</p>
    </div>
    <label class="sleep-timer-control">Sleep timer
      <select id="sleep-timer-select" aria-label="Sleep timer">
        <option value="0" ${sleepTimerMinutes === 0 ? "selected" : ""}>Off</option>
        <option value="-1" ${sleepAtTrackEnd ? "selected" : ""}>At end of track</option>
        <option value="5" ${sleepTimerMinutes === 5 ? "selected" : ""}>5 minutes</option>
        <option value="15" ${sleepTimerMinutes === 15 ? "selected" : ""}>15 minutes</option>
        <option value="30" ${sleepTimerMinutes === 30 ? "selected" : ""}>30 minutes</option>
        <option value="60" ${sleepTimerMinutes === 60 ? "selected" : ""}>60 minutes</option>
      </select>
    </label>
    <label class="sleep-timer-control">Volume
      <input id="volume-control" type="range" min="0" max="1" step="0.01" value="${playbackVolume}" aria-label="Playback volume" />
    </label>
    ${renderTrackDetails(track)}
  `;
  updateProgress();
}

function renderTrackDetails(track: Track): string {
  const artists = [...new Set(tracks.map((item) => item.artist.trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  const albums = [...new Set(tracks.map((item) => item.album.trim()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  return `
    <section class="track-details-section" aria-labelledby="track-details-title">
      <h2 id="track-details-title">Track details</h2>
      ${coverMarkup(track, "details-cover")}
      <form id="details-form" class="details-form">
        <label>Title<input name="title" maxlength="160" required value="${escapeHtml(track.title)}" /></label>
        <label>Artist<input name="artist" maxlength="160" list="artist-suggestions" value="${escapeHtml(track.artist)}" /></label>
        <datalist id="artist-suggestions">${artists.map((artist) => `<option value="${escapeHtml(artist)}"></option>`).join("")}</datalist>
        <label>Album<input name="album" maxlength="160" list="album-suggestions" value="${escapeHtml(track.album)}" /></label>
        <datalist id="album-suggestions">${albums.map((album) => `<option value="${escapeHtml(album)}"></option>`).join("")}</datalist>
        <div class="details-actions">
          <button class="button button-secondary button-small" type="button" data-action="add-cover">Change cover</button>
          <button class="button button-primary button-small" type="submit">Save changes</button>
        </div>
      </form>
      <p class="details-file">Original file <span>${escapeHtml(track.fileName)}</span></p>
    </section>
  `;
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
  const tracksById = new Map(tracks.map((track) => [track.id, track]));
  let totalMilliseconds = 0;

  for (const bucket of periodBuckets) {
    const track = tracksById.get(bucket.trackId);
    const artist = track?.artist ?? bucket.artist;
    const album = track?.album ?? bucket.album;
    totalMilliseconds += bucket.milliseconds;
    artistTotals.set(artist, (artistTotals.get(artist) ?? 0) + bucket.milliseconds);
    const albumName = `${album} · ${artist}`;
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
  persistPlaybackPosition(true);
  renderLibrary();
  renderPlayer();
}

function recordTrackPlay(trackId: string): void {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;
  const updatedTrack = { ...track, playCount: track.playCount + 1 };
  tracks = tracks.map((item) => item.id === trackId ? updatedTrack : item);
  renderLibrary();
  void saveTrack(updatedTrack).catch((error: unknown) => {
    showToast(`Couldn't save play count: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
}

function connectAudioElement(element: HTMLAudioElement): void {
  if (!audioContext) return;
  let source = audioSources.get(element);
  if (!source) {
    source = audioContext.createMediaElementSource(element);
    audioSources.set(element, source);
  }
  source.disconnect();
  if (normalizationEnabled && normalizationCompressor) {
    source.connect(normalizationCompressor);
    normalizationCompressor.connect(audioContext.destination);
  } else {
    source.connect(audioContext.destination);
  }
}

async function prepareAudioContext(element: HTMLAudioElement): Promise<void> {
  if (!audioContext) {
    audioContext = new AudioContext();
    normalizationCompressor = audioContext.createDynamicsCompressor();
    normalizationCompressor.threshold.value = -18;
    normalizationCompressor.knee.value = 18;
    normalizationCompressor.ratio.value = 3;
    normalizationCompressor.attack.value = 0.003;
    normalizationCompressor.release.value = 0.25;
  }
  connectAudioElement(element);
  await audioContext.resume();
}

function nextTrackCandidate(): Track | undefined {
  const queuedId = queueTrackIds.find((id) => tracks.some((track) => track.id === id));
  if (queuedId) return tracks.find((track) => track.id === queuedId);
  if (standbyTrackId) {
    const preloadedTrack = tracks.find((track) => track.id === standbyTrackId);
    if (preloadedTrack && preloadedTrack.id !== currentTrackId) return preloadedTrack;
  }
  const ordered = [...tracks].sort((a, b) => a.addedAt - b.addedAt);
  if (shuffleEnabled && ordered.length > 1) {
    const candidates = ordered.filter((track) => track.id !== currentTrackId);
    return candidates[Math.floor(Math.random() * candidates.length)];
  }
  const index = ordered.findIndex((track) => track.id === currentTrackId);
  return ordered[(index + 1 + ordered.length) % ordered.length];
}

function clearStandbyTrack(): void {
  standbyAudio.pause();
  standbyAudio.removeAttribute("src");
  standbyAudio.load();
  standbyAudio.volume = 0;
  if (standbyAudioUrl) URL.revokeObjectURL(standbyAudioUrl);
  standbyAudioUrl = null;
  standbyTrackId = null;
}

function cancelCrossfade(): void {
  if (crossfadeStarted) {
    crossfadeGeneration++;
    crossfadeStarted = false;
    audio.volume = playbackVolume;
    clearStandbyTrack();
  }
}

function prepareStandbyTrack(): void {
  if (crossfadeStarted) return;
  const next = nextTrackCandidate();
  if (!next || next.id === currentTrackId) {
    clearStandbyTrack();
    return;
  }
  if (standbyTrackId === next.id && standbyAudio.src) return;
  clearStandbyTrack();
  standbyTrackId = next.id;
  standbyAudioUrl = URL.createObjectURL(next.audio);
  standbyAudio.src = standbyAudioUrl;
  standbyAudio.volume = 0;
  standbyAudio.load();
}

async function startCrossfade(): Promise<void> {
  const next = nextTrackCandidate();
  if (!next || next.id === currentTrackId || !rustCore || crossfadeSeconds <= 0
    || segmentRepeatEnabled || sleepAtTrackEnd || repeatTrack || crossfadeStarted) return;
  if (standbyTrackId !== next.id) prepareStandbyTrack();
  if (standbyTrackId !== next.id) return;

  crossfadeStarted = true;
  const generation = ++crossfadeGeneration;
  const previousTrackId = currentTrackId;
  try {
    await prepareAudioContext(standbyAudio);
    standbyAudio.volume = 0;
    await standbyAudio.play();
    const start = performance.now();
    const durationMilliseconds = crossfadeSeconds * 1000;
    while (true) {
      if (generation !== crossfadeGeneration) return;
      const progress = Math.min(1, (performance.now() - start) / durationMilliseconds);
      audio.volume = playbackVolume * rustCore.crossfadeOutGain(progress);
      standbyAudio.volume = playbackVolume * rustCore.crossfadeInGain(progress);
      if (progress >= 1) break;
      await new Promise((resolve) => window.setTimeout(resolve, 24));
    }

    const finishedTrackId = next.id;
    const oldAudio = audio;
    const oldUrl = currentAudioUrl;
    oldAudio.pause();
    audio = standbyAudio;
    currentAudioUrl = standbyAudioUrl;
    standbyAudio = oldAudio;
    standbyAudioUrl = null;
    standbyTrackId = null;
    standbyAudio.volume = 0;
    standbyAudio.removeAttribute("src");
    standbyAudio.load();
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    if (previousTrackId) playbackHistory.push(previousTrackId);
    if (queueTrackIds[0] === finishedTrackId) queueTrackIds.shift();
    persistQueue();
    crossfadeStarted = false;
    updateCurrentTrack(finishedTrackId);
    recordTrackPlay(finishedTrackId);
    void updateMediaMetadata();
    void updateMediaPlaybackState("playing");
    renderCollections();
    audio.volume = playbackVolume;
  } catch (error) {
    if (generation !== crossfadeGeneration) return;
    cancelCrossfade();
    showToast(`Crossfade failed: ${error instanceof Error ? error.message : "audio playback error"}`, true);
  }
}

async function playPreloadedTrack(trackId: string): Promise<void> {
  if (standbyTrackId !== trackId) {
    void playTrack(trackId);
    return;
  }
  if (crossfadeStarted) {
    crossfadeGeneration++;
    crossfadeStarted = false;
    audio.volume = playbackVolume;
    standbyAudio.pause();
    standbyAudio.currentTime = 0;
  }
  try {
    await prepareAudioContext(standbyAudio);
    await standbyAudio.play();
    sampleListeningTime(true);
    lastListenSample = null;
    void flushListening();
    const previousTrackId = currentTrackId;
    const oldAudio = audio;
    const oldUrl = currentAudioUrl;
    audio = standbyAudio;
    currentAudioUrl = standbyAudioUrl;
    standbyAudio = oldAudio;
    standbyAudioUrl = null;
    standbyTrackId = null;
    standbyAudio.pause();
    standbyAudio.removeAttribute("src");
    standbyAudio.load();
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    if (previousTrackId) playbackHistory.push(previousTrackId);
    if (queueTrackIds[0] === trackId) queueTrackIds.shift();
    persistQueue();
    updateCurrentTrack(trackId);
    recordTrackPlay(trackId);
    renderCollections();
    audio.volume = playbackVolume;
    void updateMediaMetadata();
    void updateMediaPlaybackState("playing");
  } catch (error) {
    showToast(`Couldn't play the next track: ${error instanceof Error ? error.message : "audio playback error"}`, true);
  }
}

async function playTrack(trackId: string): Promise<void> {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;

  const startingNewTrack = track.id !== currentTrackId;
  cancelCrossfade();
  clearStandbyTrack();
  if (track.id === currentTrackId && !audio.paused) {
    audio.pause();
    return;
  }

  if (track.id !== currentTrackId) {
    sampleListeningTime(true);
    if (currentTrackId) playbackHistory.push(currentTrackId);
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
    await prepareAudioContext(audio);
    audio.volume = playbackVolume;
    await audio.play();
    if (startingNewTrack) {
      recordTrackPlay(track.id);
      void updateMediaMetadata();
    }
  } catch (error) {
    showToast(`Couldn't play this track: ${error instanceof Error ? error.message : "audio playback failed"}`, true);
  }
}

async function refreshTracks(): Promise<void> {
  const updatedTracks = (await getAllTracks()).map((track) => ({
    ...track,
    loopStart: typeof track.loopStart === "number" ? track.loopStart : null,
    loopEnd: typeof track.loopEnd === "number" ? track.loopEnd : null,
    favorite: track.favorite === true,
    playCount: typeof track.playCount === "number" && Number.isFinite(track.playCount) ? track.playCount : 0,
  }));
  const updatedById = new Map(updatedTracks.map((track) => [track.id, track]));
  for (const [id, cover] of coverUrls) {
    if (updatedById.get(id)?.cover !== cover.blob) {
      URL.revokeObjectURL(cover.url);
      coverUrls.delete(id);
    }
  }
  tracks = updatedTracks;
  playlists = (await getAllPlaylists()).map((playlist) => ({
    ...playlist,
    trackIds: Array.isArray(playlist.trackIds) ? playlist.trackIds.filter((id) => typeof id === "string") : [],
  }));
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
  renderCollections();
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
      favorite: false,
      playCount: 0,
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
    favorite: track.favorite,
  };
  await saveTrack(updatedTrack);
  await refreshTracks();
  renderNowPlaying();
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
  renderNowPlaying();
  showToast("Cover art updated.");
}

async function removeTrack(trackId: string): Promise<void> {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;
  await removeTrackFromDatabase(trackId);
  if (standbyTrackId === trackId) {
    cancelCrossfade();
    clearStandbyTrack();
  }
  if (currentTrackId === trackId) localStorage.removeItem(playbackPositionStorageKey);
  queueTrackIds = queueTrackIds.filter((id) => id !== trackId);
  persistQueue();
  playbackHistory = playbackHistory.filter((id) => id !== trackId);
  playlists = playlists.map((playlist) => ({ ...playlist, trackIds: playlist.trackIds.filter((id) => id !== trackId) }));
  await Promise.all(playlists.map(savePlaylist));
  await refreshTracks();
  showToast(`Removed ${track.title} from your library.`);
}

function blobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
    }
    return btoa(binary);
  });
}

function base64ToBlob(value: { type: string; data: string }): Blob {
  const binary = atob(value.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: value.type || "application/octet-stream" });
}

async function exportBackup(): Promise<void> {
  const [listening, savedPlaylists] = await Promise.all([getAllListening(), getAllPlaylists()]);
  const backupTracks = await Promise.all(tracks.map(async (track) => ({
    ...track,
    audio: { type: track.audio.type, data: await blobToBase64(track.audio) },
    cover: track.cover ? { type: track.cover.type, data: await blobToBase64(track.cover) } : null,
  })));
  const backup = {
    format: "prpl3-backup",
    version: 1,
    createdAt: new Date().toISOString(),
    tracks: backupTracks,
    playlists: savedPlaylists,
    listening,
  };
  const file = new Blob([JSON.stringify(backup)], { type: "application/json" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = `prpl3-backup-${localDay(Date.now())}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Exported backup with ${tracks.length} songs.`);
}

async function restoreBackup(file: File | undefined): Promise<void> {
  if (!file) return;
  const parsed: unknown = JSON.parse(await file.text());
  if (!parsed || typeof parsed !== "object") throw new Error("The backup file is not valid.");
  const data = parsed as Record<string, unknown>;
  if (data.format !== "prpl3-backup" || data.version !== 1 || !Array.isArray(data.tracks)
    || !Array.isArray(data.playlists) || !Array.isArray(data.listening)) {
    throw new Error("This file is not a supported prpl3 backup.");
  }

  const restoredTracks: Track[] = data.tracks.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("The backup contains an invalid song.");
    const item = entry as Record<string, unknown>;
    const audioData = item.audio as { type?: unknown; data?: unknown } | undefined;
    const coverData = item.cover as { type?: unknown; data?: unknown } | null | undefined;
    if (typeof item.id !== "string" || typeof item.title !== "string" || typeof item.artist !== "string"
      || typeof item.album !== "string" || typeof item.fileName !== "string" || typeof item.addedAt !== "number"
      || typeof audioData?.data !== "string") {
      throw new Error("The backup contains an invalid song record.");
    }
    return {
      id: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album,
      fileName: item.fileName,
      addedAt: item.addedAt,
      loopStart: typeof item.loopStart === "number" ? item.loopStart : null,
      loopEnd: typeof item.loopEnd === "number" ? item.loopEnd : null,
      favorite: item.favorite === true,
      playCount: typeof item.playCount === "number" && Number.isFinite(item.playCount) ? item.playCount : 0,
      audio: base64ToBlob({ type: typeof audioData.type === "string" ? audioData.type : "audio/mpeg", data: audioData.data }),
      cover: coverData && typeof coverData.data === "string"
        ? base64ToBlob({ type: typeof coverData.type === "string" ? coverData.type : "image/jpeg", data: coverData.data })
        : null,
    };
  });
  const restoredPlaylists: Playlist[] = data.playlists.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("The backup contains an invalid playlist.");
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.name !== "string" || !Array.isArray(item.trackIds)) {
      throw new Error("The backup contains an invalid playlist record.");
    }
    return {
      id: item.id,
      name: item.name,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : Date.now(),
      trackIds: item.trackIds.filter((id): id is string => typeof id === "string"),
    };
  });
  const restoredListening: ListeningBucket[] = data.listening.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error("The backup contains invalid listening data.");
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.trackId !== "string" || typeof item.day !== "string"
      || typeof item.artist !== "string" || typeof item.album !== "string" || typeof item.milliseconds !== "number"
      || !Number.isFinite(item.milliseconds) || item.milliseconds < 0) {
      throw new Error("The backup contains an invalid listening record.");
    }
    return {
      id: item.id,
      trackId: item.trackId,
      day: item.day,
      artist: item.artist,
      album: item.album,
      milliseconds: item.milliseconds,
    };
  });

  const database = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction([trackStoreName, playlistStoreName, listeningStoreName], "readwrite");
    const trackStore = transaction.objectStore(trackStoreName);
    const playlistStore = transaction.objectStore(playlistStoreName);
    const listeningStore = transaction.objectStore(listeningStoreName);
    restoredTracks.forEach((track) => trackStore.put(track));
    restoredPlaylists.forEach((playlist) => playlistStore.put(playlist));
    for (const bucket of restoredListening) {
      const request = listeningStore.get(bucket.id) as IDBRequest<ListeningBucket | undefined>;
      request.onsuccess = () => {
        const existing = request.result;
        listeningStore.put({
          ...bucket,
          milliseconds: Math.max(bucket.milliseconds, existing?.milliseconds ?? 0),
        });
      };
    }
    transaction.oncomplete = () => {
      database.close();
      resolve();
    };
    transaction.onabort = () => {
      database.close();
      reject(transaction.error ?? new Error("Restoring the backup was interrupted."));
    };
    transaction.onerror = () => reject(transaction.error ?? new Error("The backup could not be restored."));
  });
  await refreshTracks();
  showToast(`Restored ${restoredTracks.length} songs and ${restoredPlaylists.length} playlists.`);
}

function updateOverlayState(): void {
  document.body.classList.toggle(
    "overlay-open",
    !nowPlayingOverlay.hidden || !settingsOverlay.hidden || !statsOverlay.hidden || !collectionsOverlay.hidden,
  );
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

function openSettings(): void {
  renderSettings();
  settingsOverlay.hidden = false;
  updateOverlayState();
}

function openCollections(trackIdToAdd: string | null = null): void {
  playlistTrackIdToAdd = trackIdToAdd;
  collectionsOverlay.hidden = false;
  updateOverlayState();
  renderCollections();
}

function closeOverlay(overlay: HTMLElement): void {
  overlay.hidden = true;
  updateOverlayState();
}

let trackMenuTouchStart: { x: number; y: number; scrollTop: number } | null = null;

nowPlayingSheet.addEventListener("touchstart", (event) => {
  if (event.touches.length !== 1) {
    trackMenuTouchStart = null;
    return;
  }
  const target = event.target;
  if (target instanceof Element && target.closest("button, input, select, textarea, a")) {
    trackMenuTouchStart = null;
    return;
  }
  const touch = event.touches[0];
  trackMenuTouchStart = {
    x: touch.clientX,
    y: touch.clientY,
    scrollTop: nowPlayingSheet.scrollTop,
  };
}, { passive: true });

nowPlayingSheet.addEventListener("touchend", (event) => {
  const start = trackMenuTouchStart;
  trackMenuTouchStart = null;
  const touch = event.changedTouches[0];
  if (!start || !touch) return;
  const deltaY = touch.clientY - start.y;
  const deltaX = touch.clientX - start.x;
  if (start.scrollTop <= 0 && nowPlayingSheet.scrollTop <= 0 && deltaY > 90 && deltaY > Math.abs(deltaX) * 1.25) {
    closeOverlay(nowPlayingOverlay);
  }
}, { passive: true });

nowPlayingSheet.addEventListener("touchcancel", () => {
  trackMenuTouchStart = null;
}, { passive: true });

async function createPlaylist(name: string): Promise<void> {
  const cleanName = name.trim();
  if (!cleanName) {
    showToast("Enter a playlist name.", true);
    return;
  }
  const duplicate = playlists.some((playlist) => playlist.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase());
  if (duplicate) {
    showToast("A playlist with that name already exists.", true);
    return;
  }
  const playlist: Playlist = { id: crypto.randomUUID(), name: cleanName, trackIds: [], createdAt: Date.now() };
  await savePlaylist(playlist);
  await refreshTracks();
  selectedPlaylistId = playlist.id;
  renderCollections();
  showToast(`Created playlist “${cleanName}”.`);
}

async function addTrackToPlaylist(playlistId: string, trackId: string): Promise<void> {
  const playlist = playlists.find((item) => item.id === playlistId);
  const track = tracks.find((item) => item.id === trackId);
  if (!playlist || !track) return;
  if (playlist.trackIds.includes(trackId)) {
    showToast("That song is already in this playlist.");
    return;
  }
  await savePlaylist({ ...playlist, trackIds: [...playlist.trackIds, trackId] });
  playlistTrackIdToAdd = null;
  selectedPlaylistId = playlistId;
  await refreshTracks();
  showToast(`Added ${track.title} to ${playlist.name}.`);
}

async function removeTrackFromPlaylist(playlistId: string, trackId: string): Promise<void> {
  const playlist = playlists.find((item) => item.id === playlistId);
  if (!playlist) return;
  await savePlaylist({ ...playlist, trackIds: playlist.trackIds.filter((id) => id !== trackId) });
  await refreshTracks();
}

async function deletePlaylist(playlistId: string): Promise<void> {
  const playlist = playlists.find((item) => item.id === playlistId);
  if (!playlist) return;
  await withStore(playlistStoreName, "readwrite", (store) => store.delete(playlistId));
  if (selectedPlaylistId === playlistId) selectedPlaylistId = null;
  await refreshTracks();
  showToast(`Deleted playlist “${playlist.name}”.`);
}

async function toggleFavorite(trackId: string): Promise<void> {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;
  await saveTrack({ ...track, favorite: !track.favorite });
  await refreshTracks();
  showToast(track.favorite ? "Removed from favorites." : "Added to favorites.");
}

function enqueueTrack(trackId: string): void {
  if (!tracks.some((track) => track.id === trackId)) return;
  if (trackId === currentTrackId || queueTrackIds.includes(trackId)) {
    showToast("That song is already playing or queued.");
    return;
  }
  cancelCrossfade();
  clearStandbyTrack();
  queueTrackIds.push(trackId);
  persistQueue();
  renderCollections();
  showToast("Added to queue.");
}

function moveQueueItem(index: number, direction: number): void {
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || index >= queueTrackIds.length || nextIndex >= queueTrackIds.length) return;
  cancelCrossfade();
  clearStandbyTrack();
  [queueTrackIds[index], queueTrackIds[nextIndex]] = [queueTrackIds[nextIndex], queueTrackIds[index]];
  persistQueue();
  renderCollections();
}

function playPlaylist(playlistId: string): void {
  const playlist = playlists.find((item) => item.id === playlistId);
  const availableTrackIds = playlist?.trackIds.filter((id) => tracks.some((track) => track.id === id)) ?? [];
  if (!availableTrackIds.length) {
    showToast("This playlist has no available songs.", true);
    return;
  }
  selectedPlaylistId = playlistId;
  cancelCrossfade();
  clearStandbyTrack();
  queueTrackIds = availableTrackIds.slice(1).filter((id) => id !== currentTrackId);
  persistQueue();
  const firstTrack = tracks.find((track) => track.id === availableTrackIds[0]);
  if (firstTrack) void playTrack(firstTrack.id);
  renderCollections();
}

function startSleepTimer(minutes: number): void {
  window.clearTimeout(sleepTimerId);
  sleepTimerId = 0;
  sleepAtTrackEnd = minutes === -1;
  sleepTimerMinutes = minutes > 0 ? minutes : 0;
  if (sleepAtTrackEnd) cancelCrossfade();
  if (minutes > 0) {
    sleepTimerId = window.setTimeout(() => {
      sleepTimerId = 0;
      sleepAtTrackEnd = false;
      sleepTimerMinutes = 0;
      cancelCrossfade();
      audio.pause();
      const selector = document.querySelector<HTMLSelectElement>("#sleep-timer-select");
      if (selector) selector.value = "0";
      showToast("Sleep timer stopped playback.");
    }, minutes * 60_000);
  }
  renderNowPlaying();
  showToast(sleepAtTrackEnd ? "Playback will stop at the end of this track." : minutes > 0 ? `Sleep timer set for ${minutes} minutes.` : "Sleep timer turned off.");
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
    await saveTrack({ ...track, loopStart: position });
  } else {
    await saveTrack({ ...track, loopEnd: position });
  }

  const loopStart = point === "start" ? position : track.loopStart;
  const loopEnd = point === "end" ? position : track.loopEnd;
  if (loopStart !== null && loopEnd !== null && loopEnd <= loopStart) segmentRepeatEnabled = false;
  await refreshTracks();
  showToast(`Loop point ${point === "start" ? "A" : "B"} set at ${formatTime(position)}.`);
}

function toggleSegmentLoop(): void {
  const track = selectedTrack();
  if (!track || track.loopStart === null || track.loopEnd === null || track.loopEnd <= track.loopStart) {
    showToast("Set valid A and B points first.", true);
    return;
  }
  cancelCrossfade();
  clearStandbyTrack();
  segmentRepeatEnabled = !segmentRepeatEnabled;
  if (segmentRepeatEnabled && (audio.currentTime < track.loopStart || audio.currentTime >= track.loopEnd)) {
    audio.currentTime = track.loopStart;
  }
  renderNowPlaying();
}

function nextTrack(): void {
  if (!tracks.length) return;
  while (queueTrackIds.length && !tracks.some((track) => track.id === queueTrackIds[0])) {
    queueTrackIds.shift();
    persistQueue();
  }
  if (queueTrackIds.length) {
    const queuedId = queueTrackIds[0];
    if (standbyTrackId === queuedId) {
      void playPreloadedTrack(queuedId);
      return;
    }
    queueTrackIds.shift();
    persistQueue();
    renderCollections();
    void playTrack(queuedId);
    return;
  }
  const next = nextTrackCandidate();
  if (!next) return;
  if (next.id === currentTrackId) {
    audio.currentTime = 0;
    if (audio.paused) void audio.play();
    return;
  }
  if (standbyTrackId === next.id) {
    void playPreloadedTrack(next.id);
    return;
  }
  void playTrack(next.id);
}

function previousTrack(): void {
  if (!tracks.length) return;
  while (playbackHistory.length && !tracks.some((track) => track.id === playbackHistory[playbackHistory.length - 1])) {
    playbackHistory.pop();
  }
  const previousId = playbackHistory.pop();
  if (previousId) {
    void playTrack(previousId);
    return;
  }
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
  if (action === "open-settings") openSettings();
  if (action === "close-settings") closeOverlay(settingsOverlay);
  if (action === "open-stats") openStats();
  if (action === "close-stats") closeOverlay(statsOverlay);
  if (action === "open-collections") openCollections();
  if (action === "close-collections") closeOverlay(collectionsOverlay);
  if (action === "play" && id) void playTrack(id);
  if (action === "toggle-favorite" && id) void toggleFavorite(id).catch((error: unknown) => {
    showToast(`Couldn't update favorites: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
  if (action === "enqueue-track" && id) enqueueTrack(id);
  if (action === "add-to-playlist" && id) openCollections(id);
  if (action === "select-playlist" && id) {
    selectedPlaylistId = selectedPlaylistId === id ? null : id;
    renderCollections();
  }
  if (action === "confirm-add-playlist-track" && id && playlistTrackIdToAdd) {
    void addTrackToPlaylist(id, playlistTrackIdToAdd).catch((error: unknown) => {
      showToast(`Couldn't update playlist: ${error instanceof Error ? error.message : "storage error"}`, true);
    });
  }
  if (action === "remove-from-playlist" && id && button.dataset.playlistId) {
    void removeTrackFromPlaylist(button.dataset.playlistId, id).catch((error: unknown) => {
      showToast(`Couldn't update playlist: ${error instanceof Error ? error.message : "storage error"}`, true);
    });
  }
  if (action === "delete-playlist" && id) void deletePlaylist(id).catch((error: unknown) => {
    showToast(`Couldn't delete playlist: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
  if (action === "play-playlist" && id) playPlaylist(id);
  if (action === "move-queue" && button.dataset.index && button.dataset.direction) {
    moveQueueItem(Number(button.dataset.index), Number(button.dataset.direction));
  }
  if (action === "remove-queue-track" && button.dataset.index) {
    cancelCrossfade();
    clearStandbyTrack();
    queueTrackIds.splice(Number(button.dataset.index), 1);
    persistQueue();
    renderCollections();
  }
  if (action === "clear-queue") {
    cancelCrossfade();
    clearStandbyTrack();
    queueTrackIds = [];
    persistQueue();
    renderCollections();
  }
  if (action === "export-backup") void exportBackup().catch((error: unknown) => {
    showToast(`Couldn't export backup: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
  if (action === "import-backup") backupInput.click();
  if (action === "toggle-play") {
    if (currentTrackId) void playTrack(currentTrackId);
  }
  if (action === "toggle-shuffle") {
    shuffleEnabled = !shuffleEnabled;
    cancelCrossfade();
    clearStandbyTrack();
    renderNowPlaying();
  }
  if (action === "toggle-repeat") {
    repeatTrack = !repeatTrack;
    cancelCrossfade();
    clearStandbyTrack();
    renderNowPlaying();
  }
  if (action === "toggle-loop-help") {
    loopHelpOpen = !loopHelpOpen;
    const help = document.querySelector<HTMLElement>(".segment-help");
    help?.toggleAttribute("hidden", !loopHelpOpen);
    button.setAttribute("aria-expanded", String(loopHelpOpen));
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
  if (target === settingsOverlay) closeOverlay(settingsOverlay);
  if (target === statsOverlay) closeOverlay(statsOverlay);
  if (target === collectionsOverlay) closeOverlay(collectionsOverlay);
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

searchInput.addEventListener("input", () => {
  if (rememberLibraryState) localStorage.setItem("prpl3-search", searchInput.value);
  renderLibrary();
});
document.querySelector<HTMLSelectElement>("#sort-select")!.addEventListener("change", () => {
  if (rememberLibraryState) localStorage.setItem("prpl3-sort", document.querySelector<HTMLSelectElement>("#sort-select")!.value);
  renderLibrary();
});

settingsOverlay.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.id !== "ui-scale") return;
  uiScale = Number(input.value);
  document.querySelector<HTMLOutputElement>("#ui-scale-value")!.value = `${uiScale}%`;
  localStorage.setItem("prpl3-ui-scale", String(uiScale));
  applyAppearanceSettings();
});

settingsOverlay.addEventListener("change", (event) => {
  const target = event.target;
  if (target instanceof HTMLSelectElement && target.id === "theme-color-select") {
    if (!Object.prototype.hasOwnProperty.call(themePalettes, target.value)) return;
    themeName = target.value as ThemeName;
    localStorage.setItem("prpl3-theme", themeName);
    applyAppearanceSettings();
    showToast(`${target.options[target.selectedIndex].text} theme applied.`);
  }
  if (target instanceof HTMLSelectElement && target.id === "settings-sort-select") {
    defaultSort = target.value;
    localStorage.setItem("prpl3-default-sort", defaultSort);
    if (!rememberLibraryState) {
      document.querySelector<HTMLSelectElement>("#sort-select")!.value = defaultSort;
      renderLibrary();
    }
  }
  if (target instanceof HTMLInputElement && target.id === "compact-library-toggle") {
    compactLibrary = target.checked;
    localStorage.setItem("prpl3-compact-library", String(compactLibrary));
    applyAppearanceSettings();
  }
  if (target instanceof HTMLInputElement && target.id === "remember-library-toggle") {
    rememberLibraryState = target.checked;
    localStorage.setItem("prpl3-remember-library", String(rememberLibraryState));
    if (rememberLibraryState) {
      localStorage.setItem("prpl3-search", searchInput.value);
      localStorage.setItem("prpl3-sort", document.querySelector<HTMLSelectElement>("#sort-select")!.value);
    } else {
      localStorage.removeItem("prpl3-search");
      localStorage.removeItem("prpl3-sort");
    }
  }
  if (target instanceof HTMLInputElement && target.id === "resume-playback-toggle") {
    restorePlayback = target.checked;
    localStorage.setItem("prpl3-resume-playback", String(restorePlayback));
    if (restorePlayback) persistPlaybackPosition(true);
    else localStorage.removeItem(playbackPositionStorageKey);
  }
  if (target instanceof HTMLSelectElement && target.id === "settings-crossfade-select") {
    crossfadeSeconds = [0, 3, 5, 8, 12].includes(Number(target.value)) ? Number(target.value) : 0;
    localStorage.setItem("prpl3-crossfade-seconds", String(crossfadeSeconds));
    cancelCrossfade();
    clearStandbyTrack();
  }
  if (target instanceof HTMLInputElement && target.id === "normalization-toggle") {
    normalizationEnabled = target.checked;
    localStorage.setItem("prpl3-normalization", String(normalizationEnabled));
    for (const element of audioSources.keys()) connectAudioElement(element);
  }
  if (target instanceof HTMLInputElement && target.id === "gapless-toggle") {
    gaplessEnabled = target.checked;
    localStorage.setItem("prpl3-gapless", String(gaplessEnabled));
  }
  if (target instanceof HTMLInputElement && target.id === "reduce-motion-toggle") {
    reduceMotion = target.checked;
    localStorage.setItem("prpl3-reduce-motion", String(reduceMotion));
    applyAppearanceSettings();
  }
  if (target instanceof HTMLInputElement && target.id === "high-contrast-toggle") {
    highContrast = target.checked;
    localStorage.setItem("prpl3-high-contrast", String(highContrast));
    applyAppearanceSettings();
  }
});

app.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  if (form.id === "playlist-form") {
    event.preventDefault();
    const name = new FormData(form).get("name");
    void createPlaylist(String(name ?? "")).catch((error: unknown) => {
      showToast(`Couldn't create playlist: ${error instanceof Error ? error.message : "storage error"}`, true);
    });
    form.reset();
    return;
  }
  if (form.id !== "details-form") return;
  event.preventDefault();
  void saveDetails(form).catch((error: unknown) => {
    showToast(`Couldn't save track details: ${error instanceof Error ? error.message : "storage error"}`, true);
  });

});

backupInput.addEventListener("change", () => {
  void restoreBackup(backupInput.files?.[0]).catch((error: unknown) => {
    showToast(`Couldn't restore backup: ${error instanceof Error ? error.message : "invalid backup"}`, true);
  }).finally(() => {
    backupInput.value = "";
  });
});

nowPlayingOverlay.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  if (input.id === "expanded-seek" && Number.isFinite(audio.duration)) {
    audio.currentTime = (Number(input.value) / 1000) * audio.duration;
  }
  if (input.id === "volume-control") {
    playbackVolume = Number(input.value);
    localStorage.setItem("prpl3-playback-volume", String(playbackVolume));
    if (!crossfadeStarted) audio.volume = playbackVolume;
  }
});

for (const mediaElement of [audio, standbyAudio]) {
  mediaElement.addEventListener("timeupdate", () => {
    if (mediaElement !== audio) return;
    sampleListeningTime();
    persistPlaybackPosition();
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

    const remaining = audio.duration - audio.currentTime;
    if (Number.isFinite(remaining) && remaining <= 30 && !sleepAtTrackEnd && !segmentRepeatEnabled
      && (gaplessEnabled || crossfadeSeconds > 0)) {
      prepareStandbyTrack();
    }
    if (crossfadeSeconds > 0 && remaining <= crossfadeSeconds + 0.35) void startCrossfade();
    updateProgress();
    updateMediaPosition();
  });
  mediaElement.addEventListener("loadedmetadata", () => {
    if (mediaElement === audio) updateProgress();
  });
  mediaElement.addEventListener("play", () => {
    if (mediaElement !== audio) return;
    sampleListeningTime();
    renderPlayer();
    renderLibrary();
    void updateMediaPlaybackState("playing");
  });
  mediaElement.addEventListener("pause", () => {
    if (mediaElement !== audio) return;
    if (crossfadeStarted) cancelCrossfade();
    sampleListeningTime(true);
    persistPlaybackPosition(true);
    lastListenSample = null;
    void flushListening();
    renderPlayer();
    renderLibrary();
    void updateMediaPlaybackState("paused");
  });
  mediaElement.addEventListener("seeking", () => {
    if (mediaElement === audio) lastListenSample = null;
  });
  mediaElement.addEventListener("seeked", () => {
    if (mediaElement === audio) {
      sampleListeningTime();
      persistPlaybackPosition(true);
    }
  });
  mediaElement.addEventListener("ended", () => {
    if (mediaElement !== audio) return;
    sampleListeningTime(true);
    lastListenSample = null;
    void flushListening();
    if (sleepAtTrackEnd) {
      sleepAtTrackEnd = false;
      sleepTimerMinutes = 0;
      audio.pause();
      clearStandbyTrack();
      renderNowPlaying();
      showToast("Sleep timer stopped playback.");
      return;
    }
    if (repeatTrack) {
      audio.currentTime = 0;
      void audio.play();
      return;
    }
    if (tracks.length > 1 || queueTrackIds.length) nextTrack();
    else void updateMediaPlaybackState("paused");
    renderPlayer();
    renderLibrary();
  });
  mediaElement.addEventListener("error", () => {
    if (mediaElement === audio && currentTrackId) showToast("This audio file couldn't be played in this browser.", true);
  });
}

document.querySelector<HTMLSelectElement>("#now-playing-content")!.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLSelectElement)) return;
  if (target.id === "sleep-timer-select") startSleepTimer(Number(target.value));
});

document.addEventListener("keydown", (event) => {
  if (event.key === "/" && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) {
    event.preventDefault();
    searchInput.focus();
  }
  if (event.key === "Escape") {
    if (!nowPlayingOverlay.hidden) closeOverlay(nowPlayingOverlay);
    else if (!settingsOverlay.hidden) closeOverlay(settingsOverlay);
    else if (!statsOverlay.hidden) closeOverlay(statsOverlay);
    else if (!collectionsOverlay.hidden) closeOverlay(collectionsOverlay);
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
  persistPlaybackPosition(true);
  void flushListening();
});

applyAppearanceSettings();

async function initialize(): Promise<void> {
  try {
    rustCore = await loadRustCore();
    await refreshTracks();
    try {
      await restorePlaybackPosition();
    } catch (error) {
      showToast(`Couldn't restore playback position: ${error instanceof Error ? error.message : "audio load failed"}`, true);
    }
    await registerMediaControls();
  } catch (error) {
    showToast(`Couldn't initialize playback: ${error instanceof Error ? error.message : "storage or media controls are unavailable"}`, true);
  }
}

void initialize();
