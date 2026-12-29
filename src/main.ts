import { Capacitor } from "@capacitor/core";
import { MediaSession } from "@capgo/capacitor-media-session";
import { read as readMediaTags } from "jsmediatags/build2/jsmediatags.js";
import { translate as translateMessage, type AppLanguage } from "./i18n";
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
  title?: string;
  milliseconds: number;
};

type OnlineTrackMetadata = {
  trackName: string;
  artistName: string;
  collectionName: string;
};

type AccountSettings = {
  theme?: ThemeName;
  uiScale?: number;
  language?: AppLanguage;
  compactLibrary?: boolean;
  rememberLibraryState?: boolean;
  restorePlayback?: boolean;
  reduceMotion?: boolean;
  highContrast?: boolean;
  crossfadeSeconds?: number;
  playbackVolume?: number;
  normalizationEnabled?: boolean;
  gaplessEnabled?: boolean;
  defaultSort?: string;
};

type Account = {
  id: string;
  username: string;
  createdAt: number;
  // tracks are stored individually via saveTrack(), so they are not embedded
  // in the account record (O6: avoid structured-cloning Blobs on account switch).
  tracks?: Track[];
  playlists: Playlist[];
  queueTrackIds: string[];
  currentTrackId: string | null;
  playbackPosition: { trackId: string; position: number } | null;
  settings: AccountSettings;
  passwordHash?: string;
  passwordSalt?: string;
};

declare global {
  interface Window {
    prpl3MetadataJsonp?: (result: unknown) => void;
  }
}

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
const databaseVersion = 4;
const trackStoreName = "tracks";
const listeningStoreName = "listening";
const playlistStoreName = "playlists";
const queueStorageKey = "prpl3-queue";
const playbackPositionStorageKey = "prpl3-playback-position";
// O7: restoreBackup writes in chunks so a large backup never blocks a single
// IDB transaction and stays under per-transaction byte limits.
const restoreChunkSize = 50;
// Local-only password hashing (offline-first, no server, zero plaintext secrets).
// PBKDF2-SHA-256 with a random 16-byte salt per account.
const passwordIterations = 210_000;
const passwordSaltLength = 16;
const passwordMinLength = 8;
const passwordMaxLength = 128;

let databaseConnection: IDBDatabase | null = null;
let databasePromise: Promise<IDBDatabase> | null = null;

function arrayBufferToHex(buffer: Uint8Array): string {
  return [...buffer]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function deriveKeyMaterial(password: string, salt: BufferSource): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle
    .deriveKey(
      {
        name: "PBKDF2",
        salt,
        iterations: passwordIterations,
        hash: "SHA-256",
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    )
    .then(async (key) => new Uint8Array(await crypto.subtle.exportKey("raw", key)));
}

async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(passwordSaltLength));
  const hash = await deriveKeyMaterial(password, salt);
  return { salt: arrayBufferToHex(salt), hash: arrayBufferToHex(hash) };
}

async function verifyPassword(storedHash: string, storedSalt: string, password: string): Promise<boolean> {
  const salt = new Uint8Array(storedSalt.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16)));
  const hash = await deriveKeyMaterial(password, salt);
  const expected = new Uint8Array(storedHash.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16)));
  if (hash.byteLength !== expected.byteLength) return false;
  // Constant-time comparison.
  let difference = 0;
  for (let i = 0; i < hash.byteLength; i++) difference |= hash[i]! ^ expected[i]!;
  return difference === 0;
}

function validatePassword(password: string): string | null {
  if (!password) return t("Password is required.");
  if (password.length < passwordMinLength) return t("Password must be at least 8 characters.");
  if (password.length > passwordMaxLength) return t("Password is too long (max 128 characters).");
  return null;
}

async function setPassword(accountId: string, password: string): Promise<void> {
  const account = accounts.find((item) => item.id === accountId);
  if (!account) throw new Error(t("Account not found."));
  const passwordError = validatePassword(password);
  if (passwordError) throw new Error(passwordError);
  const { salt, hash } = await hashPassword(password);
  account.passwordSalt = salt;
  account.passwordHash = hash;
  accounts = accounts.map((item) => (item.id === accountId ? account : item));
  await saveAccount(account);
}

async function verifyAccountPassword(account: Account, password: string): Promise<boolean> {
  if (!account.passwordHash || !account.passwordSalt) return false;
  return verifyPassword(account.passwordHash, account.passwordSalt, password);
}

/** Returns true if the account currently has no password set (open account). */
function accountHasNoPassword(account: Account): boolean {
  return !account.passwordHash;
}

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
const passwordOverlay = document.querySelector<HTMLDivElement>("#password-overlay")!;
const passwordOverlaySheet = document.querySelector<HTMLElement>(".password-sheet")!;
const passwordError = document.querySelector<HTMLDivElement>("#password-error")!;
const passwordInput = document.querySelector<HTMLInputElement>("#password-input")!;
const storedLanguage = localStorage.getItem("prpl3-language");
const deviceLanguage = navigator.language.toLocaleLowerCase();
let language: AppLanguage = storedLanguage === "en" || storedLanguage === "tr"
  ? storedLanguage
  : deviceLanguage === "tr" || deviceLanguage.startsWith("tr-") ? "tr" : "en";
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
let crossfadeOutGain: GainNode | null = null;
let crossfadeInGain: GainNode | null = null;
let normalizationCompressor: DynamicsCompressorNode | null = null;
const audioSources = new Map<HTMLAudioElement, MediaElementAudioSourceNode>();
let lastListenSample: { trackId: string; mediaTime: number; wallTime: number } | null = null;
const pendingListening = new Map<string, ListeningBucket>();
let toastTimer = 0;
let listeningFlushTimer = 0;
let lastOnlineMetadataLookup = 0;
let metadataLookupQueue = Promise.resolve();

const accountsStoreName = "accounts";
const currentAccountKey = "prpl3-current-account";
let accounts: Account[] = [];
let currentAccount: Account | null = null;

const audioFileExtensions = new Set([
  ".mp3", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".aiff", ".aif", ".amr",
]);

function t(message: string, values: Record<string, string | number> = {}): string {
  return translateMessage(message, language).replace(/\{(\w+)\}/g, (placeholder, key: string) => {
    const value = values[key];
    return value === undefined ? placeholder : String(value);
  });
}

function displayTitle(title: string): string {
  return title === "Untitled track" ? t("Untitled track") : title;
}

function parseArtistList(value: string): string[] {
  const artists = new Map<string, string>();
  for (const artist of value.split(/[;,\n]+/).map((name) => name.trim()).filter(Boolean)) {
    if (artist.toLocaleLowerCase() === "unknown artist") continue;
    const key = artist.toLocaleLowerCase();
    if (!artists.has(key)) artists.set(key, artist);
  }
  return [...artists.values()];
}

function serializeArtistList(value: string): string {
  return parseArtistList(value).join(", ");
}

function displayArtist(artist: string): string {
  const artists = parseArtistList(artist);
  return artists.length ? artists.join(", ") : t("Unknown artist");
}

function getArtistSuggestions(): string[] {
  return [...new Set(tracks.flatMap((track) => parseArtistList(track.artist)))]
    .sort((a, b) => a.localeCompare(b));
}

function localizedError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : t(fallback);
}

function applyStaticTranslations(): void {
  document.documentElement.lang = language;
  document.title = t("prpl3 — your music, your space");
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((element) => {
    const message = element.dataset.i18n;
    if (message) element.textContent = t(message);
  });
  document.querySelectorAll<HTMLElement>("[data-i18n-aria-label]").forEach((element) => {
    const message = element.dataset.i18nAriaLabel;
    if (message) element.setAttribute("aria-label", t(message));
  });
  document.querySelectorAll<HTMLElement>("[data-i18n-placeholder]").forEach((element) => {
    const message = element.dataset.i18nPlaceholder;
    if (message) element.setAttribute("placeholder", t(message));
  });
  const description = document.querySelector<HTMLMetaElement>("meta[name='description']");
  if (description?.dataset.i18nContent) description.content = t(description.dataset.i18nContent);
}

applyStaticTranslations();

function loadQueue(): string[] {
  try {
    const savedQueue: unknown = JSON.parse(localStorage.getItem(queueStorageKey) ?? "[]");
    return Array.isArray(savedQueue) ? savedQueue.filter((id): id is string => typeof id === "string") : [];
  } catch {
    showToast(t("Couldn't restore the saved queue. Starting with an empty queue."), true);
    return [];
  }
}

function persistQueue(): void {
  try {
    localStorage.setItem(queueStorageKey, JSON.stringify(queueTrackIds));
  } catch (error) {
    showToast(t("Couldn't save the queue: {error}", { error: localizedError(error, "storage error") }), true);
  }
}

queueTrackIds = loadQueue();

function getAllAccounts(): Promise<Account[]> {
  return withStore(accountsStoreName, "readonly", (store) => store.getAll());
}

function saveAccount(account: Account): Promise<IDBValidKey> {
  return withStore(accountsStoreName, "readwrite", (store) => store.put(account));
}

function deleteAccountStore(id: string): Promise<undefined> {
  return withStore(accountsStoreName, "readwrite", (store) => store.delete(id));
}

function captureAccountSettings(): AccountSettings {
  return {
    theme: themeName,
    uiScale,
    language,
    compactLibrary,
    rememberLibraryState,
    restorePlayback,
    reduceMotion,
    highContrast,
    crossfadeSeconds,
    playbackVolume,
    normalizationEnabled,
    gaplessEnabled,
    defaultSort,
  };
}

function applyAccountSettings(settings: AccountSettings): void {
  if (settings.theme && Object.prototype.hasOwnProperty.call(themePalettes, settings.theme)) {
    themeName = settings.theme;
  }
  if (Number.isFinite(settings.uiScale)) uiScale = settings.uiScale!;
  if (settings.language === "en" || settings.language === "tr") language = settings.language;
  if (typeof settings.compactLibrary === "boolean") compactLibrary = settings.compactLibrary;
  if (typeof settings.rememberLibraryState === "boolean") rememberLibraryState = settings.rememberLibraryState;
  if (typeof settings.restorePlayback === "boolean") restorePlayback = settings.restorePlayback;
  if (typeof settings.reduceMotion === "boolean") reduceMotion = settings.reduceMotion;
  if (typeof settings.highContrast === "boolean") highContrast = settings.highContrast;
  if ([0, 3, 5, 8, 12].includes(settings.crossfadeSeconds ?? 0)) crossfadeSeconds = settings.crossfadeSeconds!;
  if (Number.isFinite(settings.playbackVolume)) playbackVolume = settings.playbackVolume!;
  if (typeof settings.normalizationEnabled === "boolean") normalizationEnabled = settings.normalizationEnabled;
  if (typeof settings.gaplessEnabled === "boolean") gaplessEnabled = settings.gaplessEnabled;
  if (typeof settings.defaultSort === "string") defaultSort = settings.defaultSort;
  applyStaticTranslations();
  applyAppearanceSettings();
}

async function loadAccounts(): Promise<void> {
  try {
    accounts = await getAllAccounts();
    const savedId = localStorage.getItem(currentAccountKey);
    if (savedId) {
      currentAccount = accounts.find((account) => account.id === savedId) ?? null;
    }
    if (!currentAccount && accounts.length) currentAccount = accounts[0];
    if (currentAccount) applyAccountState(currentAccount);
  } catch {
    accounts = [];
    currentAccount = null;
  }
}

function applyAccountState(account: Account): void {
  // O6: accounts no longer embed their tracks (they live in the shared track
  // store and are repopulated by refreshTracks() after switching). Fall back to
  // an empty list for accounts saved before this change that lack the field.
  tracks = account.tracks ?? [];
  playlists = account.playlists.map((playlist) => ({
    ...playlist,
    trackIds: Array.isArray(playlist.trackIds) ? playlist.trackIds.filter((id) => typeof id === "string") : [],
  }));
  queueTrackIds = account.queueTrackIds.filter((id): id is string => typeof id === "string");
  currentTrackId = account.currentTrackId && tracks.some((track) => track.id === account.currentTrackId)
    ? account.currentTrackId
    : null;
  const playbackPosition = account.playbackPosition;
  if (playbackPosition && playbackPosition.trackId && currentTrackId
    && typeof playbackPosition.position === "number") {
    const track = tracks.find((item) => item.id === playbackPosition.trackId);
    if (track) {
      localStorage.setItem(playbackPositionStorageKey, JSON.stringify({
        trackId: currentTrackId,
        position: playbackPosition.position,
      }));
    }
  }
  applyAccountSettings(account.settings);
}

async function saveCurrentAccountState(): Promise<void> {
  if (!currentAccount) return;
  // O6: clone only settings + playback position (and scalar queue state) on
  // account switch. Tracks live in the shared track store and are repopulated
  // by refreshTracks() after switching, so don't structured-clone tracks with
  // their Blob audio data on every switch.
  const updated: Account = {
    id: currentAccount.id,
    username: currentAccount.username,
    createdAt: currentAccount.createdAt,
    playlists,
    queueTrackIds,
    currentTrackId,
    playbackPosition: currentTrackId && Number.isFinite(audio.currentTime)
      ? { trackId: currentTrackId, position: audio.currentTime }
      : null,
    settings: captureAccountSettings(),
    passwordHash: currentAccount.passwordHash,
    passwordSalt: currentAccount.passwordSalt,
  };
  accounts = accounts.map((account) => account.id === updated.id ? updated : account);
  await saveAccount(updated);
  if (localStorage.getItem(currentAccountKey) !== updated.id) {
    localStorage.setItem(currentAccountKey, updated.id);
  }
}

async function createAccount(username: string, password?: string): Promise<Account> {
  const existing = accounts.find((account) => account.username.toLocaleLowerCase() === username.toLocaleLowerCase());
  if (existing) throw new Error(t("An account with that name already exists."));
  const account: Account = {
    id: crypto.randomUUID(),
    username: username.trim(),
    createdAt: Date.now(),
    tracks: [],
    playlists: [],
    queueTrackIds: [],
    currentTrackId: null,
    playbackPosition: null,
    settings: {},
  };
  if (password) {
    const passwordError = validatePassword(password);
    if (passwordError) throw new Error(passwordError);
    const { salt, hash } = await hashPassword(password);
    account.passwordSalt = salt;
    account.passwordHash = hash;
  }
  accounts = [...accounts, account];
  await saveAccount(account);
  localStorage.setItem(currentAccountKey, account.id);
  currentAccount = account;
  applyAccountState(account);
  return account;
}

async function switchAccount(accountId: string): Promise<void> {
  const account = accounts.find((item) => item.id === accountId);
  if (!account || account === currentAccount) return;
  if (account.passwordHash && !account.passwordSalt) {
    // Inconsistent stored state — treat as unverifiable; require a password to be set first.
    throw new Error(t("This account has no usable password. Set a password before switching to it."));
  }
  await saveCurrentAccountState();
  currentAccount = account;
  localStorage.setItem(currentAccountKey, account.id);
  applyAccountState(account);
  void refreshTracks();
  renderSettings();
  renderLibrary();
  renderPlayer();
  renderCollections();
  showToast(t("Switched to account {username}.", { username: account.username }));
}

/** Unlocks a password-protected account before switching to it. Shows an inline prompt. */
async function unlockAndSwitch(accountId: string): Promise<void> {
  const account = accounts.find((item) => item.id === accountId);
  if (!account) return;
  if (!account.passwordHash) {
    await switchAccount(accountId);
    return;
  }
  const password = prompt(t("Enter the password for “{username}.”", { username: account.username }));
  if (password === null) return; // user cancelled
  if (!(await verifyAccountPassword(account, password))) {
    showToast(t("Incorrect password."), true);
    return;
  }
  await switchAccount(accountId);
}

async function deleteAccount(accountId: string): Promise<void> {
  const account = accounts.find((item) => item.id === accountId);
  if (!account) return;
  accounts = accounts.filter((item) => item.id !== accountId);
  await deleteAccountStore(accountId);
  if (currentAccount?.id === accountId) {
    currentAccount = accounts[0] ?? null;
    localStorage.setItem(currentAccountKey, currentAccount?.id ?? "");
    if (currentAccount) {
      await saveCurrentAccountState();
      applyAccountState(currentAccount);
    } else {
      tracks = [];
      playlists = [];
      queueTrackIds = [];
      currentTrackId = null;
    }
  }
  void refreshTracks();
  renderSettings();
  renderLibrary();
  renderPlayer();
  renderCollections();
}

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
  document.querySelector<HTMLSelectElement>("#language-select")!.value = language;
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
  void renderAccountsDropdown();
  void renderPasswordButtons();
}

function renderAccountsDropdown(): void {
  const select = document.querySelector<HTMLSelectElement>("#account-select");
  if (!select) return;
  const currentValue = select.value;
  select.innerHTML = accounts.map((account) => `
    <option value="${escapeHtml(account.id)}" ${account.id === (currentAccount?.id ?? "") ? "selected" : ""}>
      ${escapeHtml(account.username)}
    </option>
  `).join("");
  if (currentValue && [...select.options].some((option) => option.value === currentValue)) {
    select.value = currentValue;
  }
}

function renderPasswordButtons(): void {
  const account = currentAccount;
  const hasPassword = account ? !accountHasNoPassword(account) : false;
  const setButton = document.querySelector<HTMLButtonElement>("#set-password-button");
  const changeButton = document.querySelector<HTMLButtonElement>("#change-password-button");
  if (!setButton || !changeButton) return;
  if (!account) {
    setButton.hidden = true;
    changeButton.hidden = true;
    return;
  }
  setButton.hidden = hasPassword;
  changeButton.hidden = !hasPassword;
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
    showToast(t("Couldn't save playback position: {error}", { error: localizedError(error, "storage error") }), true);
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
    showToast(t("Saved playback position was invalid and has been cleared."), true);
    return;
  }
  if (!parsed || typeof parsed !== "object") {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast(t("Saved playback position was invalid and has been cleared."), true);
    return;
  }
  const saved = parsed as { trackId?: unknown; position?: unknown };
  if (typeof saved.trackId !== "string" || typeof saved.position !== "number"
    || !Number.isFinite(saved.position) || saved.position < 0) {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast(t("Saved playback position was invalid and has been cleared."), true);
    return;
  }
  const track = tracks.find((item) => item.id === saved.trackId);
  if (!track) {
    localStorage.removeItem(playbackPositionStorageKey);
    showToast(t("The saved track is no longer in your library."), true);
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
  if (databaseConnection) return Promise.resolve(databaseConnection);
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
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
      if (!database.objectStoreNames.contains(accountsStoreName)) {
        database.createObjectStore(accountsStoreName, { keyPath: "id" });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      databaseConnection = database;
      database.onclose = () => {
        databaseConnection = null;
        databasePromise = null;
      };
      database.onerror = () => {
        databaseConnection = null;
        databasePromise = null;
      };
      database.onversionchange = () => {
        database.close();
      };
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error ?? new Error("Could not open the local music library."));
    };
  });
  return databasePromise;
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
      reject(transaction.error ?? new Error("The library update was interrupted."));
    };
    transaction.oncomplete = () => {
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
    const getAll = store.getAll();
    const existingById = new Map<string, number>();
    getAll.onsuccess = () => {
      for (const bucket of getAll.result as ListeningBucket[]) {
        existingById.set(bucket.id, bucket.milliseconds);
      }
      let pending = batch.length;
      if (pending === 0) {
        resolve();
        return;
      }
      for (const update of batch) {
        const total = update.milliseconds + (existingById.get(update.id) ?? 0);
        const request = store.put({ ...update, milliseconds: total });
        request.onsuccess = () => {
          pending -= 1;
          if (pending === 0) resolve();
        };
        request.onerror = () => reject(request.error ?? new Error("Listening history could not be saved."));
      }
    };
    getAll.onerror = () => reject(getAll.error ?? new Error("Listening history could not be saved."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Listening history could not be saved."));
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
    title: track.title,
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
      showToast(t("Couldn't save listening history: {error}", { error: localizedError(error, "storage error") }), true);
    })
    .finally(() => {
      listeningFlush = null;
    });
  return listeningFlush;
}

let lastSampledAt = 0;

function sampleListeningTime(includePauseBoundary = false): void {
  const trackId = currentTrackId;
  const mediaTime = audio.currentTime;
  const wallTime = performance.now();
  if (!trackId || (!includePauseBoundary && audio.paused) || audio.seeking || !Number.isFinite(mediaTime)) {
    lastListenSample = null;
    return;
  }

  // Throttle sampled listening credits to at most once per second (O5: <= 1 Hz).
  // Boundary events (pause/seek/ended/pagehide) are still honored immediately
  // via includePauseBoundary so no credit is lost at track edges.
  if (!includePauseBoundary && wallTime - lastSampledAt < 1000) return;
  lastSampledAt = wallTime;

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
        title: displayTitle(track.title),
        artist: displayArtist(track.artist),
        album: track.album,
        artwork: artworkSource ? [{ src: artworkSource, sizes: "512x512", type: track.cover?.type || "image/jpeg" }] : [],
      });
      return;
    }
    if ("mediaSession" in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: displayTitle(track.title),
        artist: displayArtist(track.artist),
        album: track.album,
        artwork: artworkSource ? [{ src: artworkSource, sizes: "512x512", type: track.cover?.type || "image/jpeg" }] : [],
      });
    }
  } catch (error) {
    showToast(t("Couldn't update now-playing metadata: {error}", { error: localizedError(error, "media session error") }), true);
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
    showToast(t("Couldn't update media controls: {error}", { error: localizedError(error, "media session error") }), true);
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
      showToast(t("Couldn't update media controls: {error}", { error: localizedError(error, "media session error") }), true);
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

function isAudioFile(file: File): boolean {
  const extension = file.name.match(/\.[^.]+$/)?.[0].toLocaleLowerCase();
  return file.type.toLocaleLowerCase().startsWith("audio/")
    || Boolean(extension && audioFileExtensions.has(extension));
}

function normalizeMetadataSearch(value: string): string {
  return value.normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function parseOnlineMetadata(result: unknown, title: string, artist: string): OnlineTrackMetadata | null {
  if (!result || typeof result !== "object") throw new Error(t("Online metadata response was invalid."));
  const results = (result as Record<string, unknown>).results;
  if (!Array.isArray(results)) throw new Error(t("Online metadata response was invalid."));
  const normalizedTitle = normalizeMetadataSearch(title);
  const titleMatches = results.filter((entry): entry is Record<string, unknown> => {
    if (!entry || typeof entry !== "object") return false;
    return typeof entry.trackName === "string"
      && normalizeMetadataSearch(entry.trackName) === normalizedTitle
      && typeof entry.artistName === "string";
  });
  const expectedArtist = parseArtistList(artist)[0] ?? "";
  const artistMatches = expectedArtist
    ? titleMatches.filter((entry) => normalizeMetadataSearch(String(entry.artistName)) === normalizeMetadataSearch(expectedArtist))
    : titleMatches;
  const distinctArtists = new Set(artistMatches.map((entry) => normalizeMetadataSearch(String(entry.artistName))));
  if (!artistMatches.length || distinctArtists.size !== 1) return null;

  const artistName = String(artistMatches[0].artistName).trim();
  const albums = new Map<string, string>();
  for (const entry of artistMatches) {
    if (typeof entry.collectionName !== "string" || !entry.collectionName.trim()) continue;
    albums.set(normalizeMetadataSearch(entry.collectionName), entry.collectionName.trim());
  }
  return {
    trackName: String(artistMatches[0].trackName).trim(),
    artistName,
    collectionName: albums.size === 1 ? [...albums.values()][0] : "",
  };
}

async function lookupOnlineMetadata(title: string, artist: string): Promise<OnlineTrackMetadata | null> {
  if (!navigator.onLine) return null;
  const waitMilliseconds = Math.max(0, 3100 - (Date.now() - lastOnlineMetadataLookup));
  if (waitMilliseconds > 0) await new Promise((resolve) => window.setTimeout(resolve, waitMilliseconds));
  if (!navigator.onLine) return null;
  lastOnlineMetadataLookup = Date.now();

  const parameters = new URLSearchParams({
    term: [title, parseArtistList(artist)[0]].filter(Boolean).join(" "),
    media: "music",
    entity: "song",
    limit: "25",
    country: language === "tr" ? "TR" : "US",
    callback: "prpl3MetadataJsonp",
  });
  const script = document.createElement("script");
  script.async = true;
  script.src = `https://itunes.apple.com/search?${parameters.toString()}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    const timeoutId = window.setTimeout(() => {
      finish(new Error(t("Online metadata lookup timed out.")));
    }, 8000);
    const finish = (error?: Error, metadata: OnlineTrackMetadata | null = null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      delete window.prpl3MetadataJsonp;
      script.remove();
      if (error) reject(error);
      else resolve(metadata);
    };

    window.prpl3MetadataJsonp = (result) => {
      try {
        finish(undefined, parseOnlineMetadata(result, title, artist));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(t("Online metadata response was invalid.")));
      }
    };
    script.onerror = () => finish(new Error(t("Online metadata service could not be reached.")));
    document.head.append(script);
  });
}

async function enrichImportedMetadata(trackIds: string[], titleFallbacks: ReadonlyMap<string, string>): Promise<void> {
  let updatedCount = 0;
  let lookupFailures = 0;
  let unmatchedCount = 0;
  let firstLookupError = "";

  for (const trackId of trackIds) {
    if (!navigator.onLine) break;
    const track = tracks.find((item) => item.id === trackId);
    const needsTitle = titleFallbacks.get(trackId);
    if (!track || (!needsTitle && track.artist !== "Unknown artist" && track.album.trim())) continue;

    try {
      const metadata = await lookupOnlineMetadata(track.title, track.artist === "Unknown artist" ? "" : track.artist);
      if (!metadata) {
        unmatchedCount++;
        continue;
      }
      const currentTrack = tracks.find((item) => item.id === trackId);
      if (!currentTrack || currentTrack.title !== track.title) continue;
      const updatedTrack = {
        ...currentTrack,
        title: needsTitle && currentTrack.title === needsTitle ? metadata.trackName || currentTrack.title : currentTrack.title,
        artist: currentTrack.artist === "Unknown artist" ? metadata.artistName || currentTrack.artist : currentTrack.artist,
        album: !currentTrack.album.trim() ? metadata.collectionName : currentTrack.album,
      };
      if (updatedTrack.title === currentTrack.title
        && updatedTrack.artist === currentTrack.artist
        && updatedTrack.album === currentTrack.album) {
        unmatchedCount++;
        continue;
      }
      await saveTrack(updatedTrack);
      await refreshTracks();
      updatedCount++;
    } catch (error) {
      lookupFailures++;
      firstLookupError ||= error instanceof Error ? error.message : t("Online metadata lookup could not be completed.");
    }
  }

  if (updatedCount) showToast(t("Filled missing metadata for {count} {unit}.", {
    count: updatedCount,
    unit: t(updatedCount === 1 ? "track" : "tracks"),
  }));
  if (lookupFailures) showToast(t("Online metadata lookup failed for {count} {unit}: {error}. You can edit details.", {
    count: lookupFailures,
    unit: t(lookupFailures === 1 ? "track" : "tracks"),
    error: firstLookupError || t("Online metadata lookup could not be completed."),
  }), true);
  else if (!updatedCount && unmatchedCount) showToast(t("No unambiguous online match found for {count} {unit}. You can edit details.", {
    count: unmatchedCount,
    unit: t(unmatchedCount === 1 ? "track" : "tracks"),
  }));
}

function scheduleMetadataLookup(trackIds: string[], titleFallbacks: ReadonlyMap<string, string>): void {
  if (!trackIds.length || !navigator.onLine) return;
  metadataLookupQueue = metadataLookupQueue
    .then(() => enrichImportedMetadata(trackIds, titleFallbacks))
    .catch((error: unknown) => {
      showToast(t("Couldn't update missing metadata online: {error}", {
        error: error instanceof Error ? error.message : t("storage error"),
      }), true);
    });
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

  document.querySelector("#track-count")!.textContent = `${tracks.length} ${t(tracks.length === 1 ? "track" : "tracks")}`;
  document.querySelector("#empty-state")!.classList.toggle("empty-state-visible", tracks.length === 0);
  document.querySelector("#no-results")!.toggleAttribute("hidden", tracks.length === 0 || filteredTracks.length !== 0);

  grid.innerHTML = filteredTracks.map((track, index) => `
    <article class="track-card ${track.id === currentTrackId ? "track-card-current" : ""}">
      <button class="track-card-main" type="button" data-action="play" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t("Play {title} by {artist}", { title: displayTitle(track.title), artist: displayArtist(track.artist) }))}">
        <span class="track-number">${String(index + 1).padStart(2, "0")}</span>
        ${coverMarkup(track, "track-cover")}
        <span class="track-copy">
          <span class="track-title">${escapeHtml(displayTitle(track.title))}</span>
          <span class="track-artist">${escapeHtml(displayArtist(track.artist))}</span>
        </span>
      </button>
      <span class="track-album">${escapeHtml(track.album || "—")}</span>
      <div class="track-actions">
        <button type="button" class="track-play track-action" data-action="play" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t(track.id === currentTrackId && !audio.paused ? "Pause {title}" : "Play {title} by {artist}", { title: displayTitle(track.title), artist: displayArtist(track.artist) }))}">${track.id === currentTrackId && !audio.paused ? "Ⅱ" : "▶"}</button>
        <button type="button" class="track-action ${track.favorite ? "track-action-active" : ""}" data-action="toggle-favorite" data-id="${escapeHtml(track.id)}" aria-label="${t(track.favorite ? "Remove from favorites" : "Add to favorites")}" aria-pressed="${track.favorite}">★</button>
        <button type="button" class="track-action" data-action="enqueue-track" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t("Add {title} to queue", { title: displayTitle(track.title) }))}">＋</button>
        <button type="button" class="track-action" data-action="add-to-playlist" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t("Add {title} to a playlist", { title: displayTitle(track.title) }))}">≡</button>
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
            <span>${escapeHtml(displayTitle(track.title))} <small>${escapeHtml(displayArtist(track.artist))}</small></span>
            <div class="collection-track-actions">
              <button type="button" class="track-action" data-action="remove-from-playlist" data-playlist-id="${escapeHtml(playlist.id)}" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t("Remove {title} from playlist", { title: displayTitle(track.title) }))}">×</button>
              <button type="button" class="remove-from-library" data-action="remove-track" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t("Remove {title} from library", { title: track.title }))}">${t("Remove from library")}</button>
            </div>
          </div>`;
        }).join("")}</div>`
        : "";
      return `<section class="playlist-card">
        <div class="playlist-card-heading">
          <button type="button" class="playlist-name" data-action="select-playlist" data-id="${escapeHtml(playlist.id)}" aria-expanded="${selected}">${escapeHtml(playlist.name)} <small>${playlist.trackIds.length}</small></button>
          <div class="playlist-card-actions">
            ${playlistTrackIdToAdd
              ? `<button type="button" class="text-button" data-action="confirm-add-playlist-track" data-id="${escapeHtml(playlist.id)}">${t("Add here")}</button>`
              : `<button type="button" class="text-button" data-action="play-playlist" data-id="${escapeHtml(playlist.id)}">${t("Play")}</button>`}
            <button type="button" class="text-button" data-action="delete-playlist" data-id="${escapeHtml(playlist.id)}">${t("Delete")}</button>
          </div>
        </div>
        ${tracksMarkup}
      </section>`;
    }).join("")
    : `<p class="collection-empty">${t("No playlists yet.")}</p>`;

  const queue = queueTrackIds.map((id) => tracks.find((track) => track.id === id)).filter((track): track is Track => Boolean(track));
  queueList.innerHTML = queue.length
    ? queue.map((track, index) => `<div class="collection-track">
        <span>${escapeHtml(displayTitle(track.title))} <small>${escapeHtml(displayArtist(track.artist))}</small></span>
        <div class="queue-actions">
          <button type="button" class="track-action" data-action="move-queue" data-index="${index}" data-direction="-1" aria-label="${escapeHtml(t("Move {title} up", { title: displayTitle(track.title) }))}" ${index === 0 ? "disabled" : ""}>↑</button>
          <button type="button" class="track-action" data-action="move-queue" data-index="${index}" data-direction="1" aria-label="${escapeHtml(t("Move {title} down", { title: displayTitle(track.title) }))}" ${index === queue.length - 1 ? "disabled" : ""}>↓</button>
          <button type="button" class="track-action" data-action="remove-queue-track" data-index="${index}" aria-label="${escapeHtml(t("Remove {title} from queue", { title: displayTitle(track.title) }))}">×</button>
          <button type="button" class="remove-from-library" data-action="remove-track" data-id="${escapeHtml(track.id)}" aria-label="${escapeHtml(t("Remove {title} from library", { title: displayTitle(track.title) }))}">${t("Remove from library")}</button>
        </div>
      </div>`).join("")
    : `<p class="collection-empty">${t("Queue is empty.")}</p>`;
}

function renderPlayer(): void {
  const track = selectedTrack();
  if (!track) {
    player.innerHTML = `<span class="player-empty">${t("Nothing playing")}</span>`;
    renderNowPlaying();
    return;
  }

  player.innerHTML = `
    <button class="player-open" type="button" data-action="open-player" aria-label="${escapeHtml(t("Open now playing"))}">
      ${coverMarkup(track, "player-cover")}
      <span class="player-track-copy">
        <span class="player-title">${escapeHtml(displayTitle(track.title))}</span>
        <span class="player-artist">${escapeHtml(displayArtist(track.artist))}</span>
      </span>
    </button>
    <button class="player-toggle" type="button" data-action="toggle-play" aria-label="${t(audio.paused ? "Play" : "Pause")}">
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
      <h1 class="now-playing-title" id="now-playing-title">${escapeHtml(displayTitle(track.title))}</h1>
      <p class="now-playing-artist">${escapeHtml(displayArtist(track.artist))}</p>
    </div>
    <div class="now-playing-timeline">
      <span id="expanded-current-time">${formatTime(audio.currentTime)}</span>
      <input id="expanded-seek" type="range" min="0" max="1000" value="0" aria-label="${t("Seek through track")}" />
      <span id="expanded-duration">${formatTime(audio.duration)}</span>
    </div>
    <div class="now-playing-controls">
      <button class="mode-button" type="button" data-action="toggle-shuffle" aria-label="${t("Shuffle")}" aria-pressed="${shuffleEnabled}">
        <span aria-hidden="true">⤨</span><small>${t("Shuffle")}</small>
      </button>
      <button class="transport-button" type="button" data-action="previous-track" aria-label="${t("Previous track")}">|◀</button>
      <button class="transport-button transport-button-primary" type="button" data-action="toggle-play" aria-label="${t(audio.paused ? "Play" : "Pause")}">${audio.paused ? "▶" : "Ⅱ"}</button>
      <button class="transport-button" type="button" data-action="next-track" aria-label="${t("Next track")}">▶|</button>
      <button class="mode-button" type="button" data-action="toggle-repeat" aria-label="${t("Repeat track")}" aria-pressed="${repeatTrack}">
        <span aria-hidden="true">↻</span><small>${t("Repeat")}</small>
      </button>
    </div>
    <div class="segment-loop">
      <div class="segment-heading">
        <p class="segment-title">${t("A–B loop")}</p>
        <button class="segment-info" type="button" data-action="toggle-loop-help" aria-label="${t("About A–B loop")}" aria-expanded="${loopHelpOpen}">i</button>
      </div>
      <p class="segment-help" ${loopHelpOpen ? "" : "hidden"}>${t("Set A and B to mark a section, then turn on A–B to repeat it. Points are saved for this song.")}</p>
      <div class="segment-controls">
        <button type="button" data-action="set-loop-start">${t("Set A")}</button>
        <button type="button" data-action="set-loop-end">${t("Set B")}</button>
        <button type="button" data-action="toggle-segment-loop" aria-pressed="${segmentRepeatEnabled}" ${hasLoopPoints ? "" : "disabled"}>A–B ${t(segmentRepeatEnabled ? "On" : "Off")}</button>
      </div>
      <p class="segment-readout">A ${track.loopStart === null ? "—:——" : formatTime(track.loopStart)} · B ${track.loopEnd === null ? "—:——" : formatTime(track.loopEnd)}</p>
    </div>
    <label class="sleep-timer-control">${t("Sleep timer")}
      <select id="sleep-timer-select" aria-label="${t("Sleep timer")}">
        <option value="0" ${sleepTimerMinutes === 0 ? "selected" : ""}>${t("Off")}</option>
        <option value="-1" ${sleepAtTrackEnd ? "selected" : ""}>${t("At end of track")}</option>
        <option value="5" ${sleepTimerMinutes === 5 ? "selected" : ""}>${t("{minutes} minutes", { minutes: 5 })}</option>
        <option value="15" ${sleepTimerMinutes === 15 ? "selected" : ""}>${t("{minutes} minutes", { minutes: 15 })}</option>
        <option value="30" ${sleepTimerMinutes === 30 ? "selected" : ""}>${t("{minutes} minutes", { minutes: 30 })}</option>
        <option value="60" ${sleepTimerMinutes === 60 ? "selected" : ""}>${t("{minutes} minutes", { minutes: 60 })}</option>
      </select>
    </label>
    <label class="sleep-timer-control">${t("Volume")}
      <input id="volume-control" type="range" min="0" max="1" step="0.01" value="${playbackVolume}" aria-label="${t("Volume")}" />
    </label>
    ${renderTrackDetails(track)}
  `;
  updateProgress();
}

function renderTrackDetails(track: Track): string {
  const artists = getArtistSuggestions();
  const albums = [...new Set(tracks.map((item) => item.album.trim()).filter((album) => album && album !== "Unknown album"))]
    .sort((a, b) => a.localeCompare(b));
  return `
    <section class="track-details-section" aria-labelledby="track-details-title">
      <h2 id="track-details-title">${t("Track details")}</h2>
      ${coverMarkup(track, "details-cover")}
      <form id="details-form" class="details-form">
        <label>${t("Title")}<input name="title" maxlength="160" required value="${escapeHtml(displayTitle(track.title))}" /></label>
        <label>${t("Artists")}<input name="artist" maxlength="320" list="artist-suggestions" placeholder="${escapeHtml(t("Separate multiple artists with commas"))}" value="${escapeHtml(parseArtistList(track.artist).join(", "))}" /></label>
        <datalist id="artist-suggestions">${artists.map((artist) => `<option value="${escapeHtml(artist)}"></option>`).join("")}</datalist>
        <label>${t("Album")}<input name="album" maxlength="160" list="album-suggestions" value="${escapeHtml(track.album)}" /></label>
        <datalist id="album-suggestions">${albums.map((album) => `<option value="${escapeHtml(album)}"></option>`).join("")}</datalist>
        <div class="details-actions">
          <button class="button button-secondary button-small" type="button" data-action="add-cover">${t("Change cover")}</button>
          <button class="button button-primary button-small" type="submit">${t("Save changes")}</button>
        </div>
      </form>
      <p class="details-file">${t("Original file")} <span>${escapeHtml(track.fileName)}</span></p>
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
  if (minutes === 0) return milliseconds > 0 ? t("<1 min") : t("{minutes} min", { minutes: 0 });
  if (minutes < 60) return t("{minutes} min", { minutes });
  return t("{hours} hr {minutes} min", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

function renderStatGroup(title: string, rows: Map<string, number>, labels = new Map<string, string>()): string {
  const entries = [...rows.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  return `
    <section class="stats-group">
      <h3>${t(title)}</h3>
      ${entries.length
        ? entries.map(([key, milliseconds]) => `
          <div class="stats-row">
            <span class="stats-row-name">${escapeHtml(labels.get(key) ?? key)}</span>
            <span class="stats-row-time">${formatListenTime(milliseconds)}</span>
          </div>
        `).join("")
        : `<p class="stats-empty">${t("No listening time yet.")}</p>`}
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
  const albumLabels = new Map<string, string>();
  const tracksById = new Map(tracks.map((track) => [track.id, track]));
  let totalMilliseconds = 0;

  for (const bucket of periodBuckets) {
    const track = tracksById.get(bucket.trackId);
    const rawArtist = track?.artist ?? bucket.artist;
    const creditedArtists = parseArtistList(rawArtist);
    const artists = creditedArtists.length ? creditedArtists : [t("Unknown artist")];
    const artist = artists.join(", ");
    const rawAlbum = (track?.album ?? bucket.album).trim();
    const album = rawAlbum === "Unknown album" ? "" : rawAlbum;
    totalMilliseconds += bucket.milliseconds;
    for (const creditedArtist of artists) {
      artistTotals.set(creditedArtist, (artistTotals.get(creditedArtist) ?? 0) + bucket.milliseconds);
    }
    const single = album.length === 0;
    const artistKey = artists.map((creditedArtist) => creditedArtist.toLocaleLowerCase()).sort().join("\u0000");
    const albumKey = single ? `single:${bucket.trackId}` : `${album} · ${artistKey}`;
    const albumName = single
      ? `${displayTitle(track?.title ?? bucket.title ?? t("Single"))} · ${artist}`
      : `${album} · ${artist}`;
    albumLabels.set(albumKey, albumName);
    albumTotals.set(albumKey, (albumTotals.get(albumKey) ?? 0) + bucket.milliseconds);
  }

  statsContent.innerHTML = `
    <div class="stats-total">
      <strong>${formatListenTime(totalMilliseconds)}</strong>
      <span>${t(statsPeriod === "month" ? "listened this month" : "listened this year")}</span>
    </div>
    <div class="stats-lists">
      ${renderStatGroup("Artists", artistTotals)}
      ${renderStatGroup("Albums", albumTotals, albumLabels)}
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
    showToast(t("Couldn't save play count: {error}", { error: localizedError(error, "storage error") }), true);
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

function cleanupCrossfadeGains(): void {
  if (crossfadeOutGain) {
    crossfadeOutGain.disconnect();
    crossfadeOutGain = null;
  }
  if (crossfadeInGain) {
    crossfadeInGain.disconnect();
    crossfadeInGain = null;
  }
}

function cancelCrossfade(): void {
  if (crossfadeStarted) {
    crossfadeGeneration++;
    crossfadeStarted = false;
    cleanupCrossfadeGains();
    connectAudioElement(audio);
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
  if (!next || next.id === currentTrackId || crossfadeSeconds <= 0
    || segmentRepeatEnabled || sleepAtTrackEnd || repeatTrack || crossfadeStarted) return;
  if (standbyTrackId !== next.id) prepareStandbyTrack();
  if (standbyTrackId !== next.id) return;

  crossfadeStarted = true;
  const generation = ++crossfadeGeneration;
  const previousTrackId = currentTrackId;
  const durationMilliseconds = crossfadeSeconds * 1000;
  try {
    // O4: replace the 24ms main-thread Rust polling loop with Web Audio API
    // gain ramps. AudioContext is created/resumed inside prepareAudioContext
    // (resume is gated behind a user gesture on Android WebView, so unlock is
    // safe). Rust is still used for credited-ms / loop math; it is not needed
    // for per-frame crossfade gain anymore.
    await prepareAudioContext(standbyAudio);
    if (!audioContext) throw new Error("Audio context unavailable.");

    cleanupCrossfadeGains();

    // Gain nodes sit between each track's media source and the destination.
    // HTMLMediaElement volume is kept at 1; we fade via the gain nodes so the
    // Web Audio graph drives the curve instead of a JS timer.
    crossfadeOutGain = audioContext.createGain();
    crossfadeInGain = audioContext.createGain();

    connectAudioElement(audio);
    const audioSource = audioSources.get(audio)!;
    audioSource.disconnect();
    audioSource.connect(crossfadeOutGain);
    crossfadeOutGain.connect(audioContext.destination);

    connectAudioElement(standbyAudio);
    const standbySource = audioSources.get(standbyAudio)!;
    standbySource.disconnect();
    standbySource.connect(crossfadeInGain);
    crossfadeInGain.connect(audioContext.destination);

    const now = audioContext.currentTime;
    const duration = durationMilliseconds / 1000;

    // linearRampToValueAtTime drives the curve (per O4). HTMLMediaElement
    // volume multiplies with the gain node, so keep the playing track's
    // volume at playbackVolume (no jump at ramp start: playbackVolume x 1)
    // and set the standby track to 1 so its gain ramp is audible
    // (silent at ramp start: 1 x 0, full at ramp end: 1 x 1).
    crossfadeOutGain.gain.setValueAtTime(1, now);
    crossfadeOutGain.gain.linearRampToValueAtTime(0, now + duration);
    crossfadeInGain.gain.setValueAtTime(0, now);
    crossfadeInGain.gain.linearRampToValueAtTime(1, now + duration);

    standbyAudio.volume = 1;
    await standbyAudio.play();

    const finishedTrackId = next.id;
    const oldAudio = audio;
    const oldUrl = currentAudioUrl;

    // Swap tracks once the ramp completes. If the crossfade was cancelled,
    // crossfadeGeneration has changed and we bail out below; the timer firing
    // late just resolves an already-settled promise (a no-op).
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, durationMilliseconds);
    });
    if (generation !== crossfadeGeneration) return;

    oldAudio.pause();
    audio = standbyAudio;
    currentAudioUrl = standbyAudioUrl;
    standbyAudio = oldAudio;
    standbyAudioUrl = null;
    standbyTrackId = null;
    cleanupCrossfadeGains();
    connectAudioElement(audio);
    audio.volume = playbackVolume;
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
  } catch (error) {
    if (generation !== crossfadeGeneration) return;
    cancelCrossfade();
    showToast(t("Crossfade failed: {error}", { error: localizedError(error, "audio playback error") }), true);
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
    showToast(t("Couldn't play the next track: {error}", { error: localizedError(error, "audio playback error") }), true);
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
    showToast(t("Couldn't play this track: {error}", { error: localizedError(error, "audio playback failed") }), true);
  }
}

async function refreshTracks(): Promise<void> {
  const updatedTracks = (await getAllTracks()).map((track) => ({
    ...track,
    album: track.album.trim() === "Unknown album" ? "" : track.album,
    loopStart: typeof track.loopStart === "number" ? track.loopStart : null,
    loopEnd: typeof track.loopEnd === "number" ? track.loopEnd : null,
    favorite: track.favorite === true,
    playCount: typeof track.playCount === "number" && Number.isFinite(track.playCount) ? track.playCount : 0,
  }));
  const updatedById = new Map(updatedTracks.map((track) => [track.id, track]));
  for (const [id, cover] of coverUrls) {
    if (!updatedById.has(id)) {
      // O3: revoke cover object URLs when tracks leave the library so they
      // don't accumulate in memory beyond the current grid.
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
  const providedFiles = Array.from(files);
  const selectedFiles = providedFiles.filter(isAudioFile);
  const skippedFiles = providedFiles.length - selectedFiles.length;
  if (!selectedFiles.length) {
    showToast(t("Select at least one supported audio file."), true);
    return;
  }
  let imported = 0;
  let unreadableTags = 0;
  let saveError: string | null = null;
  const metadataLookupIds: string[] = [];
  const metadataTitleFallbacks = new Map<string, string>();

  showToast(t("Adding {count} {unit}…", {
    count: selectedFiles.length,
    unit: t(selectedFiles.length === 1 ? "track" : "tracks"),
  }));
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
      artist: serializeArtistList(tags.artist ?? "") || "Unknown artist",
      album: tags.album?.trim() || "",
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
      if (track.artist === "Unknown artist" || !track.album || !tags.title?.trim()) {
        metadataLookupIds.push(track.id);
        if (!tags.title?.trim()) metadataTitleFallbacks.set(track.id, track.title);
      }
    } catch (error) {
      saveError = t("Couldn't save {file}: {error}", {
        file: file.name,
        error: error instanceof Error ? error.message : t("storage error"),
      });
      break;
    }
  }

  await refreshTracks();
  if (imported > 0) {
    const unit = t(imported === 1 ? "track" : "tracks");
    let message = saveError
      ? t("Added {count} {unit}, but {error}", { count: imported, unit, error: saveError })
      : unreadableTags > 0
      ? t("Added {count} {unit}. Some tags couldn't be read; you can edit them here.", { count: imported, unit })
      : t("Added {count} {unit} to your library.", { count: imported, unit });
    if (skippedFiles) message += ` ${t("Skipped {count} unsupported files.", { count: skippedFiles })}`;
    showToast(message);
  }
  if (saveError && imported === 0) showToast(saveError, true);
  if (imported === 0 && skippedFiles) showToast(t("Select at least one supported audio file."), true);
  scheduleMetadataLookup(metadataLookupIds, metadataTitleFallbacks);
}

async function saveDetails(form: HTMLFormElement): Promise<void> {
  const track = selectedTrack();
  if (!track) return;
  const fields = new FormData(form);
  const title = String(fields.get("title") ?? "").trim();
  if (!title) {
    showToast(t("A track needs a title."), true);
    return;
  }

  const updatedTrack: Track = {
    ...track,
    title,
    artist: serializeArtistList(String(fields.get("artist") ?? "")) || "Unknown artist",
    album: String(fields.get("album") ?? "").trim(),
    favorite: track.favorite,
  };
  await saveTrack(updatedTrack);
  await refreshTracks();
  renderNowPlaying();
  showToast(t("Track details saved in your library."));
}

async function changeCover(file: File | undefined): Promise<void> {
  const track = selectedTrack();
  if (!track || !file) return;
  if (!file.type.startsWith("image/")) {
    showToast(t("Choose an image file for the cover."), true);
    return;
  }
  await saveTrack({ ...track, cover: file });
  await refreshTracks();
  renderNowPlaying();
  showToast(t("Cover art updated."));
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
  showToast(t("Removed {title} from your library.", { title: displayTitle(track.title) }));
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
  showToast(t("Exported backup with {count} songs.", { count: tracks.length }));
}

async function restoreBackup(file: File | undefined): Promise<void> {
  if (!file) return;
  const parsed: unknown = JSON.parse(await file.text());
  if (!parsed || typeof parsed !== "object") throw new Error(t("The backup file is not valid."));
  const data = parsed as Record<string, unknown>;
  if (data.format !== "prpl3-backup" || data.version !== 1 || !Array.isArray(data.tracks)
    || !Array.isArray(data.playlists) || !Array.isArray(data.listening)) {
    throw new Error(t("This file is not a supported prpl3 backup."));
  }

  const restoredTracks: Track[] = data.tracks.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error(t("The backup contains an invalid song."));
    const item = entry as Record<string, unknown>;
    const audioData = item.audio as { type?: unknown; data?: unknown } | undefined;
    const coverData = item.cover as { type?: unknown; data?: unknown } | null | undefined;
    if (typeof item.id !== "string" || typeof item.title !== "string" || typeof item.artist !== "string"
      || typeof item.album !== "string" || typeof item.fileName !== "string" || typeof item.addedAt !== "number"
      || !Number.isFinite(item.addedAt) || item.addedAt < 0
      || typeof audioData?.data !== "string") {
      throw new Error(t("The backup contains an invalid song record."));
    }
    return {
      id: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album,
      fileName: item.fileName,
      addedAt: item.addedAt,
      loopStart: typeof item.loopStart === "number" && Number.isFinite(item.loopStart) ? item.loopStart : null,
      loopEnd: typeof item.loopEnd === "number" && Number.isFinite(item.loopEnd) ? item.loopEnd : null,
      favorite: item.favorite === true,
      playCount: typeof item.playCount === "number" && Number.isFinite(item.playCount) && item.playCount >= 0 ? item.playCount : 0,
      audio: base64ToBlob({ type: typeof audioData.type === "string" ? audioData.type : "audio/mpeg", data: audioData.data }),
      cover: coverData && typeof coverData.data === "string"
        ? base64ToBlob({ type: typeof coverData.type === "string" ? coverData.type : "image/jpeg", data: coverData.data })
        : null,
    };
  });
  const restoredPlaylists: Playlist[] = data.playlists.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error(t("The backup contains an invalid playlist."));
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.name !== "string" || !Array.isArray(item.trackIds)) {
      throw new Error(t("The backup contains an invalid playlist record."));
    }
    if (typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt) || item.createdAt < 0) {
      throw new Error(t("The backup contains an invalid playlist record."));
    }
    return {
      id: item.id,
      name: item.name,
      createdAt: item.createdAt,
      trackIds: item.trackIds.filter((id): id is string => typeof id === "string"),
    };
  });
  const restoredListening: ListeningBucket[] = data.listening.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw new Error(t("The backup contains invalid listening data."));
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string" || typeof item.trackId !== "string" || typeof item.day !== "string"
      || typeof item.artist !== "string" || typeof item.album !== "string" || typeof item.milliseconds !== "number"
      || !Number.isFinite(item.milliseconds) || item.milliseconds < 0) {
      throw new Error(t("The backup contains an invalid listening record."));
    }
    return {
      id: item.id,
      trackId: item.trackId,
      day: item.day,
      artist: item.artist,
      album: item.album,
      title: typeof item.title === "string" ? item.title : undefined,
      milliseconds: item.milliseconds,
    };
  });

  const database = await openDatabase();
  await writeRestoredTracksInChunks(database, restoredTracks);
  await writeRestoredPlaylistsInChunks(database, restoredPlaylists);
  await writeRestoredListeningInChunks(database, restoredListening);
  await refreshTracks();
  showToast(t("Restored {tracks} songs and {playlists} playlists.", { tracks: restoredTracks.length, playlists: restoredPlaylists.length }));
}

async function writeRestoredTracksInChunks(database: IDBDatabase, tracks: Track[]): Promise<void> {
  for (let offset = 0; offset < tracks.length; offset += restoreChunkSize) {
    await new Promise<void>((resolve, reject) => {
      const chunk = tracks.slice(offset, offset + restoreChunkSize);
      const transaction = database.transaction(trackStoreName, "readwrite");
      const store = transaction.objectStore(trackStoreName);
      chunk.forEach((track) => store.put(track));
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Restoring the backup was interrupted."));
      transaction.onerror = () => reject(transaction.error ?? new Error("The backup could not be restored."));
    });
  }
}

async function writeRestoredPlaylistsInChunks(database: IDBDatabase, playlists: Playlist[]): Promise<void> {
  for (let offset = 0; offset < playlists.length; offset += restoreChunkSize) {
    await new Promise<void>((resolve, reject) => {
      const chunk = playlists.slice(offset, offset + restoreChunkSize);
      const transaction = database.transaction(playlistStoreName, "readwrite");
      const store = transaction.objectStore(playlistStoreName);
      chunk.forEach((playlist) => store.put(playlist));
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Restoring the backup was interrupted."));
      transaction.onerror = () => reject(transaction.error ?? new Error("The backup could not be restored."));
    });
  }
}

async function writeRestoredListeningInChunks(database: IDBDatabase, buckets: ListeningBucket[]): Promise<void> {
  for (let offset = 0; offset < buckets.length; offset += restoreChunkSize) {
    await new Promise<void>((resolve, reject) => {
      const chunk = buckets.slice(offset, offset + restoreChunkSize);
      const transaction = database.transaction(listeningStoreName, "readwrite");
      const store = transaction.objectStore(listeningStoreName);
      for (const bucket of chunk) {
        const request = store.get(bucket.id) as IDBRequest<ListeningBucket | undefined>;
        request.onsuccess = () => {
          const existing = request.result;
          store.put({
            ...bucket,
            milliseconds: Math.max(bucket.milliseconds, existing?.milliseconds ?? 0),
          });
        };
      }
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Restoring the backup was interrupted."));
      transaction.onerror = () => reject(transaction.error ?? new Error("The backup could not be restored."));
    });
  }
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
    showToast(t("Couldn't load listening stats: {error}", { error: localizedError(error, "storage error") }), true);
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

function openPassword(): void {
  passwordOverlay.hidden = false;
  updateOverlayState();
  passwordInput.value = "";
  passwordError.hidden = true;
  void passwordInput.focus();
}

function closePassword(): void {
  passwordOverlay.hidden = true;
  updateOverlayState();
  passwordInput.value = "";
  passwordError.hidden = true;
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
    showToast(t("Enter a playlist name."), true);
    return;
  }
  const duplicate = playlists.some((playlist) => playlist.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase());
  if (duplicate) {
    showToast(t("A playlist with that name already exists."), true);
    return;
  }
  const playlist: Playlist = { id: crypto.randomUUID(), name: cleanName, trackIds: [], createdAt: Date.now() };
  await savePlaylist(playlist);
  await refreshTracks();
  selectedPlaylistId = playlist.id;
  renderCollections();
  showToast(t("Created playlist “{name}”.", { name: cleanName }));
}

async function addTrackToPlaylist(playlistId: string, trackId: string): Promise<void> {
  const playlist = playlists.find((item) => item.id === playlistId);
  const track = tracks.find((item) => item.id === trackId);
  if (!playlist || !track) return;
  if (playlist.trackIds.includes(trackId)) {
    showToast(t("That song is already in this playlist."));
    return;
  }
  await savePlaylist({ ...playlist, trackIds: [...playlist.trackIds, trackId] });
  playlistTrackIdToAdd = null;
  selectedPlaylistId = playlistId;
  await refreshTracks();
  showToast(t("Added {title} to {playlist}.", { title: displayTitle(track.title), playlist: playlist.name }));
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
  showToast(t("Deleted playlist “{name}”.", { name: playlist.name }));
}

async function toggleFavorite(trackId: string): Promise<void> {
  const track = tracks.find((item) => item.id === trackId);
  if (!track) return;
  await saveTrack({ ...track, favorite: !track.favorite });
  await refreshTracks();
  showToast(t(track.favorite ? "Removed from favorites." : "Added to favorites."));
}

function enqueueTrack(trackId: string): void {
  if (!tracks.some((track) => track.id === trackId)) return;
  if (trackId === currentTrackId || queueTrackIds.includes(trackId)) {
    showToast(t("That song is already playing or queued."));
    return;
  }
  cancelCrossfade();
  clearStandbyTrack();
  queueTrackIds.push(trackId);
  persistQueue();
  renderCollections();
  showToast(t("Added to queue."));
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
    showToast(t("This playlist has no available songs."), true);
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
      showToast(t("Sleep timer stopped playback."));
    }, minutes * 60_000);
  }
  renderNowPlaying();
  showToast(sleepAtTrackEnd
    ? t("Playback will stop at the end of this track.")
    : minutes > 0 ? t("Sleep timer set for {minutes} minutes.", { minutes }) : t("Sleep timer turned off."));
}

async function setLoopPoint(point: "start" | "end"): Promise<void> {
  const track = selectedTrack();
  if (!track) {
    showToast(t("Choose a track first."), true);
    return;
  }
  if (!Number.isFinite(audio.duration) || audio.duration <= 0 || !rustCore) {
    showToast(t("Wait for the track to load before setting loop points."), true);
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
  showToast(t("Loop point {point} set at {time}.", { point: point === "start" ? "A" : "B", time: formatTime(position) }));
}

function toggleSegmentLoop(): void {
  const track = selectedTrack();
  if (!track || track.loopStart === null || track.loopEnd === null || track.loopEnd <= track.loopStart) {
    showToast(t("Set valid A and B points first."), true);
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

app.addEventListener("click", async (event) => {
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
  if (action === "close-password") closePassword();
  if (action === "confirm-password") {
    const password = passwordInput.value;
    const account = currentAccount;
    if (!account || !account.passwordHash) {
      closePassword();
      return;
    }
    void verifyAccountPassword(account, password).then((ok) => {
      if (ok) {
        void switchAccount(account.id);
        closePassword();
      } else {
        passwordError.textContent = t("Incorrect password.");
        passwordError.hidden = false;
        passwordInput.value = "";
        void passwordInput.focus();
      }
    }).catch((error: unknown) => {
      showToast(t("Couldn't verify password: {error}", { error: localizedError(error, "storage error") }), true);
    });
  }
  if (action === "play" && id) void playTrack(id);
  if (action === "toggle-favorite" && id) void toggleFavorite(id).catch((error: unknown) => {
    showToast(t("Couldn't update favorites: {error}", { error: localizedError(error, "storage error") }), true);
  });
  if (action === "enqueue-track" && id) enqueueTrack(id);
  if (action === "add-to-playlist" && id) openCollections(id);
  if (action === "select-playlist" && id) {
    selectedPlaylistId = selectedPlaylistId === id ? null : id;
    renderCollections();
  }
  if (action === "confirm-add-playlist-track" && id && playlistTrackIdToAdd) {
    void addTrackToPlaylist(id, playlistTrackIdToAdd).catch((error: unknown) => {
      showToast(t("Couldn't update playlist: {error}", { error: localizedError(error, "storage error") }), true);
    });
  }
  if (action === "remove-from-playlist" && id && button.dataset.playlistId) {
    void removeTrackFromPlaylist(button.dataset.playlistId, id).catch((error: unknown) => {
      showToast(t("Couldn't update playlist: {error}", { error: localizedError(error, "storage error") }), true);
    });
  }
  if (action === "delete-playlist" && id) void deletePlaylist(id).catch((error: unknown) => {
    showToast(t("Couldn't delete playlist: {error}", { error: localizedError(error, "storage error") }), true);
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
    showToast(t("Couldn't export backup: {error}", { error: localizedError(error, "storage error") }), true);
  });
  if (action === "import-backup") backupInput.click();
  if (action === "create-account") {
    const input = document.querySelector<HTMLInputElement>("#new-account-input");
    if (!input?.value.trim()) {
      showToast(t("Enter a name for your new account."), true);
      return;
    }
    void createAccount(input.value.trim()).catch((error: unknown) => {
      showToast(t("Couldn't create account: {error}", { error: localizedError(error, "storage error") }), true);
    }).finally(() => {
      input.value = "";
      void renderAccountsDropdown();
      void renderPasswordButtons();
    });
  }
  if (action === "delete-account" && currentAccount) {
    void deleteAccount(currentAccount.id).catch((error: unknown) => {
      showToast(t("Couldn't delete account: {error}", { error: localizedError(error, "storage error") }), true);
    });
  }
  if (action === "set-password" && currentAccount) {
    openPassword();
    return;
  }
  if (action === "change-password" && currentAccount) {
    const password = prompt(t("Enter your current password."));
    if (password === null) return;
    if (!currentAccount.passwordHash || !(await verifyAccountPassword(currentAccount, password))) {
      showToast(t("Incorrect password."), true);
      return;
    }
    const newPassword = prompt(t("Enter the new password."));
    if (newPassword === null) return;
    const validationError = validatePassword(newPassword);
    if (validationError) {
      showToast(validationError, true);
      return;
    }
    void setPassword(currentAccount.id, newPassword).then(() => {
      showToast(t("Password updated."));
      renderSettings();
    }).catch((error: unknown) => {
      showToast(t("Couldn't set password: {error}", { error: localizedError(error, "storage error") }), true);
    });
  }
  if (action === "switch-account" && id) void unlockAndSwitch(id).catch((error: unknown) => {
    showToast(t("Couldn't switch account: {error}", { error: localizedError(error, "storage error") }), true);
  });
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
    showToast(t("Couldn't save loop point: {error}", { error: localizedError(error, "storage error") }), true);
  });
  if (action === "set-loop-end") void setLoopPoint("end").catch((error: unknown) => {
    showToast(t("Couldn't save loop point: {error}", { error: localizedError(error, "storage error") }), true);
  });
  if (action === "previous-track") previousTrack();
  if (action === "next-track") nextTrack();
  if (action === "add-cover") coverInput.click();
  if (action === "remove-track" && id) void removeTrack(id).catch((error: unknown) => {
    showToast(t("Couldn't remove track: {error}", { error: localizedError(error, "storage error") }), true);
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
      showToast(t("Couldn't load listening stats: {error}", { error: localizedError(error, "storage error") }), true);
    });
  }
});

audioInput.addEventListener("change", () => {
  void importFiles(audioInput.files).catch((error: unknown) => {
    showToast(t("Couldn't import music: {error}", { error: localizedError(error, "storage error") }), true);
  }).finally(() => {
    audioInput.value = "";
  });
});

coverInput.addEventListener("change", () => {
  void changeCover(coverInput.files?.[0]).catch((error: unknown) => {
    showToast(t("Couldn't update cover: {error}", { error: localizedError(error, "storage error") }), true);
  }).finally(() => {
    coverInput.value = "";
  });
});

searchInput.addEventListener("input", () => {
  if (rememberLibraryState) localStorage.setItem("prpl3-search", searchInput.value);
  renderLibrary();
});

app.addEventListener("input", (event) => {
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || input.name !== "artist" || input.form?.id !== "details-form") return;
  const separatorIndex = Math.max(input.value.lastIndexOf(","), input.value.lastIndexOf(";"));
  const committedText = separatorIndex >= 0 ? input.value.slice(0, separatorIndex) : "";
  const committedArtists = new Set(parseArtistList(committedText).map((artist) => artist.toLocaleLowerCase()));
  const prefix = committedText ? `${parseArtistList(committedText).join(", ")}, ` : "";
  const query = input.value.slice(separatorIndex + 1).trim().toLocaleLowerCase();
  const suggestions = getArtistSuggestions()
    .filter((artist) => artist.toLocaleLowerCase().startsWith(query) && !committedArtists.has(artist.toLocaleLowerCase()));
  input.list?.replaceChildren(...suggestions.map((artist) => {
    const option = document.createElement("option");
    option.value = `${prefix}${artist}`;
    return option;
  }));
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
  if (target instanceof HTMLSelectElement && target.id === "language-select") {
    if (target.value !== "en" && target.value !== "tr") return;
    language = target.value;
    localStorage.setItem("prpl3-language", language);
    applyStaticTranslations();
    renderSettings();
    renderLibrary();
    renderPlayer();
    renderCollections();
    if (!statsOverlay.hidden) {
      void refreshStats().catch((error: unknown) => {
        showToast(t("Couldn't load listening stats: {error}", {
          error: error instanceof Error ? error.message : t("storage error"),
        }), true);
      });
    }
    showToast(t("Language changed to {language}.", { language: t(language === "tr" ? "Turkish" : "English") }));
  }
  if (target instanceof HTMLSelectElement && target.id === "theme-color-select") {
    if (!Object.prototype.hasOwnProperty.call(themePalettes, target.value)) return;
    themeName = target.value as ThemeName;
    localStorage.setItem("prpl3-theme", themeName);
    applyAppearanceSettings();
    showToast(t("{theme} theme applied.", { theme: target.options[target.selectedIndex].text }));
  }
  if (target instanceof HTMLSelectElement && target.id === "account-select") {
    void unlockAndSwitch(target.value).catch((error: unknown) => {
      showToast(t("Couldn't switch account: {error}", { error: localizedError(error, "storage error") }), true);
    });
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
      showToast(t("Couldn't create playlist: {error}", { error: localizedError(error, "storage error") }), true);
    });
    form.reset();
    return;
  }
  if (form.id !== "details-form") return;
  event.preventDefault();
  void saveDetails(form).catch((error: unknown) => {
    showToast(t("Couldn't save track details: {error}", { error: localizedError(error, "storage error") }), true);
  });

});

backupInput.addEventListener("change", () => {
  void restoreBackup(backupInput.files?.[0]).catch((error: unknown) => {
    showToast(t("Couldn't restore backup: {error}", { error: localizedError(error, "invalid backup") }), true);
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
      showToast(t("Sleep timer stopped playback."));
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
    if (mediaElement === audio && currentTrackId) showToast(t("This audio file couldn't be played in this browser."), true);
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
    await loadAccounts();
    await refreshTracks();
    try {
      await restorePlaybackPosition();
    } catch (error) {
      showToast(t("Couldn't restore playback position: {error}", { error: localizedError(error, "audio load failed") }), true);
    }
    await registerMediaControls();
  } catch (error) {
    showToast(t("Couldn't initialize playback: {error}", {
      error: localizedError(error, "storage or media controls are unavailable"),
    }), true);
  }
}

void initialize();
