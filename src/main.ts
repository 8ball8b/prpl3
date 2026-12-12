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
const storeName = "tracks";
const app = document.querySelector<HTMLDivElement>("#app")!;
const grid = document.querySelector<HTMLDivElement>("#track-grid")!;
const player = document.querySelector<HTMLElement>("#player")!;
const toast = document.querySelector<HTMLDivElement>("#toast")!;
const audioInput = document.querySelector<HTMLInputElement>("#audio-input")!;
const coverInput = document.querySelector<HTMLInputElement>("#cover-input")!;
const searchInput = document.querySelector<HTMLInputElement>("#search-input")!;
const audio = new Audio();

let tracks: Track[] = [];
let currentTrackId: string | null = null;
let currentAudioUrl: string | null = null;
let coverUrls = new Map<string, { blob: Blob; url: string }>();
let toastTimer = 0;

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(storeName, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the local music library."));
  });
}

function withStore<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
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
  return withStore("readonly", (store) => store.getAll());
}

function saveTrack(track: Track): Promise<IDBValidKey> {
  return withStore("readwrite", (store) => store.put(track));
}

function removeTrackFromDatabase(id: string): Promise<undefined> {
  return withStore("readwrite", (store) => store.delete(id));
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
    player.innerHTML = `<div class="player-empty"><span class="player-empty-mark">♪</span><span>Your next song goes here</span></div>`;
    return;
  }

  player.innerHTML = `
    <div class="player-track">
      ${coverMarkup(track, "player-cover")}
      <div class="player-track-copy">
        <span class="player-title">${escapeHtml(track.title)}</span>
        <span class="player-artist">${escapeHtml(track.artist)}</span>
      </div>
    </div>
    <div class="player-controls">
      <button class="player-toggle" type="button" data-action="toggle-play" aria-label="${audio.paused ? "Play" : "Pause"}">
        ${audio.paused ? "▶" : "Ⅱ"}
      </button>
      <div class="player-timeline">
        <span id="current-time">0:00</span>
        <input id="seek-bar" type="range" min="0" max="1000" value="0" aria-label="Seek through track" />
        <span id="duration-time">0:00</span>
      </div>
    </div>
    <div class="player-volume"><span aria-hidden="true">♫</span><span>IN YOUR OWN ORBIT</span></div>
  `;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60).toString().padStart(2, "0");
  return `${minutes}:${remainder}`;
}

function updateProgress(): void {
  const seekBar = document.querySelector<HTMLInputElement>("#seek-bar");
  if (!seekBar) return;
  const duration = audio.duration || 0;
  seekBar.value = duration ? String(Math.round((audio.currentTime / duration) * 1000)) : "0";
  document.querySelector("#current-time")!.textContent = formatTime(audio.currentTime);
  document.querySelector("#duration-time")!.textContent = formatTime(duration);
}

function updateCurrentTrack(trackId: string): void {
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
  const updatedTracks = await getAllTracks();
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
    panel.innerHTML = `
      <div class="details-empty">
        <div class="details-empty-icon">✳</div>
        <p class="eyebrow">Make it yours</p>
        <h3>Pick a track<br />to see the details.</h3>
        <p>Choose any song in your library to edit its info and artwork.</p>
      </div>
    `;
    return;
  }

  panel.innerHTML = `
    <div class="details-heading"><span class="eyebrow">Track details</span><span class="details-index">EDIT ANYTIME</span></div>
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

app.addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-action]");
  if (!button) return;

  const { action, id } = button.dataset;
  if (action === "open-import") audioInput.click();
  if (action === "play" && id) void playTrack(id);
  if (action === "toggle-play") {
    if (currentTrackId) void playTrack(currentTrackId);
  }
  if (action === "add-cover") coverInput.click();
  if (action === "remove-track" && id) void removeTrack(id).catch((error: unknown) => {
    showToast(`Couldn't remove track: ${error instanceof Error ? error.message : "storage error"}`, true);
  });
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

player.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.id !== "seek-bar" || !Number.isFinite(audio.duration)) return;
  audio.currentTime = (Number(input.value) / 1000) * audio.duration;
});

audio.addEventListener("timeupdate", updateProgress);
audio.addEventListener("loadedmetadata", updateProgress);
audio.addEventListener("play", () => {
  renderPlayer();
  renderLibrary();
});
audio.addEventListener("pause", () => {
  renderPlayer();
  renderLibrary();
});
audio.addEventListener("ended", () => {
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
  if (event.key === "Escape" && document.activeElement === searchInput) {
    searchInput.value = "";
    renderLibrary();
    searchInput.blur();
  }
});

async function initialize(): Promise<void> {
  try {
    await refreshTracks();
    renderDetails();
  } catch (error) {
    showToast(`Couldn't open your local library: ${error instanceof Error ? error.message : "browser storage is unavailable"}`, true);
  }
}

void initialize();
