/**
 * Bookmarks — the page.
 *
 * Three jobs: unlock the vault, render the list, and write every change back through the
 * crypto and storage modules. Nothing here talks to a server, and nothing here puts a
 * bookmark, a name or a note into `innerHTML`: rows are built as nodes and filled with
 * `textContent`, because the vault is user data and a bookmark name must never be markup.
 */

import { t, localizePage } from './i18n.js';
import {
  SEARCH_CLEAR_DELAY_MS,
  addBookmark,
  categoryKey,
  collectedIconFor,
  createDocument,
  deleteBookmark,
  filterBookmarks,
  fitDocument,
  fitIconTries,
  listCategories,
  MAX_CATEGORY_LENGTH,
  MAX_URL_LENGTH,
  mergeDocuments,
  normaliseCategory,
  normalizeManualOrder,
  normalizeUrl,
  searchNarrowsList,
  setBookmarkIcon,
  setSiteCategory,
  siteCategoryMap,
  sortBookmarks,
  togglePin,
  updateBookmark,
  withCollectedIcon,
  withSiteCategoriesApplied
} from './bookmarks.js';
import {
  deriveAccount,
  generateStrongPhrase,
  openVault,
  phraseProblem,
  sealVault,
  PBKDF2_ITERATIONS,
  accountIdFromPhrase,
  workFactorOf,
  workFactorsToTry
} from './crypto.js';
import { derivationFor, kdfForPhrase } from './unlock-count.js';
import {
  optOutUsage,
  sendUsage,
  setUsageTier,
  usageDecided,
  usageDetail,
  usageTier
} from './usage.js';
import { clearPhraseField } from './hygiene.js';
import { createLockSignal } from './lock-signal.js';
import { SETTINGS_ROUTE, paneFromRoute, routeForPane, settingsRouteOpen } from './settings-route.js';
import { documentForSeal } from './sealed-copy.js';
import {
  DETACHED_KEY,
  COLLAPSED_KEY,
  GROUP_KEY,
  ICON_CACHE_VERSION,
  ICON_CACHE_VERSION_KEY,
  MANUAL_ORDER_KEY,
  MANUAL_SORT_KEY,
  PAUSE_KEY,
  SIZE_KEY,
  VIEW_KEY,
  clearDevice,
  clearDeviceStorage,
  deviceId,
  hostKey,
  forgetLegacyIconMaps,
  pruneIconTries
} from './device-store.js';
import { createVault, indexedDbAdapter } from './vault.js';
import {
  MAX_IMPORT_BYTES,
  PROFILE_PLAIN_FORMAT,
  PROFILE_SEALED_FORMAT,
  exportBrowserBookmarks,
  exportPlainProfile,
  exportSealedProfile,
  importBrowserBookmarks,
  importPlain,
  linkHref,
  mergeInto,
  normalizeEarlierRows,
  normalizeHistory,
  parseSealedBackup,
  sanitizeDocument
} from './import-export.js';
import { compareHistory, openHistory, sealHistory } from './backup.js';
import { tileFor } from './tiles.js';
import { applyIcons, isDataIcon, localIconsOf } from './icon-local.js';
import { createIconStore } from './icon-store.js';
import { OUTCOME_VALUE, fetchIconOutcome, fetchPageTitle, isAnswer, retryDelayMs, stampAnswers, sweepHosts, ICON_RETRY_ATTEMPTS } from './icons.js';
import { SyncClient, SyncError, describeSyncFailure } from './sync.js';
import { advanceCursors, chunkEarlierRows, chunkVisits, digestEarlierRows, openFeedChunk, sealEarlierChunk, sealVisitChunk } from './visit-sync.js';
import { DEFAULT_VIEW, VIEW_NAMES, isView, nextView, viewToggleState } from './views.js';
import { MISSING_STAMP, formatClock, formatDayTime, formatShortDate, formatStamp } from './stamps.js';
import { createBridge, isLegacySnapshot, isSnapshot } from './collector.js';
import { DEFAULT_ORDER, ORDERS, addressLabel, barState, canonicalUrl, siteOf } from './collected.js';
import { createVisitStore, deleteLegacyVisitDatabase, readLegacyVisitRows } from './visit-store.js';
import { DAY_PARTS, combineLegacyRows, deltaSummary, findSurprise, foldVisits, inRange, legacyTotal, movers, profileSplit, rediscover, rhythmHeatmap, routines, saveWorthy, siteTimeMatrix, summariseVisits } from './visits.js';
import { addressIdentity, foldAddresses } from './grouping.js';

/* Domain events: what a click cannot describe. One funnel per page module; the guard stays here so
   no call site has to repeat it and no call site can name a bookmark, a phrase or a file. */
function track(n, v) {
  try {
    if (typeof window.insights === 'function') window.insights(n, v);
  } catch (e) {
    /* A blocked counter must never break the vault. */
  }
}

localizePage(document);

const store = createVault(indexedDbAdapter());

/* A pause is this browser's: the extension that counts is this one, and pausing here must not stop the tablet in the
   other room. It is a moment in time, not a flag, so a pause survives a reload and ends by itself. */

function pausedUntil() {
  try {
    const at = Number(localStorage.getItem(PAUSE_KEY));
    return Number.isFinite(at) && at > Date.now() ? at : 0;
  } catch {
    return 0;
  }
}

function setPausedUntil(at) {
  try {
    if (at > Date.now()) localStorage.setItem(PAUSE_KEY, String(at));
    else localStorage.removeItem(PAUSE_KEY);
  } catch {
    /* A browser that refuses storage still gets the pause for this session's pushes below. */
  }
  pausedNow = at;
  pushCollectorPolicy();
}

let pausedNow = pausedUntil();

/* The pictures the vault no longer carries, and the retry map that belongs to this device: read once at boot, kept in
   memory for rendering, written back when the document changes. A device that cannot store them draws lettered tiles. */
const iconStore = createIconStore();
let localIcons = { icons: {}, collected: {}, tries: {} };
/* Bumped whenever this device is cleared. The icon maps are read asynchronously at boot; a read that finishes after a
   clear must not write its old stamps (or the icon-cache version) back onto a device that was just emptied. */
let deviceEpoch = 0;

const iconsReady = loadLocalIcons();

async function loadLocalIcons() {
  const epoch = deviceEpoch;
  try {
    const [icons, collected, tries] = await Promise.all([iconStore.icons(), iconStore.collected(), iconStore.tries()]);
    if (epoch !== deviceEpoch) return;
    /* The retry map is pruned where it is read, not when a sweep next writes it: a map from a build that kept plaintext
       hostnames here survived every save (it was applied into the in-memory document and written back), so the names it
       was meant to remove stayed on the device until an icon was fetched. */
    let cachedVersion = null;
    try {
      cachedVersion = localStorage.getItem(ICON_CACHE_VERSION_KEY);
    } catch {
      /* A storage refusal only means the stamps cannot be versioned this launch. */
    }
    const stale = cachedVersion !== String(ICON_CACHE_VERSION);
    const pruned = stale ? { kept: {}, dropped: 1 } : pruneIconTries(tries ?? {});
    localIcons = {
      icons: Object.fromEntries(icons ?? []),
      collected: Object.fromEntries(collected ?? []),
      tries: pruned.kept
    };
    if (stale) {
      try {
        localStorage.setItem(ICON_CACHE_VERSION_KEY, String(ICON_CACHE_VERSION));
      } catch {
        /* If it cannot be written, the next launch repeats the one retry; the set is still bounded. */
      }
    }
    if (pruned.dropped > 0) {
      if (epoch === deviceEpoch) {
        void iconStore
          .remember({ icons: localIcons.icons, collected: localIcons.collected, tries: localIcons.tries })
          .catch(() => null);
      }
    }
  } catch {
    /* No store: the list still works, with letters instead of pictures. */
  }
}

/** Take the pictures out of the document, keep them for this device, and remember them. */
function rememberLocalIcons() {
  if (!state.document) return Promise.resolve();
  const held = localIconsOf(state.document);
  localIcons = {
    icons: { ...localIcons.icons, ...held.icons },
    collected: { ...localIcons.collected, ...held.collected },
    tries: { ...localIcons.tries, ...held.tries }
  };
  return iconStore.remember(localIcons).catch(() => null);
}

/* The device's pictures plus any still on the in-memory document, without writing them. */
function deviceIcons() {
  if (!state.document) return localIcons;
  const held = localIconsOf(state.document);
  localIcons = {
    icons: { ...localIcons.icons, ...held.icons },
    collected: { ...localIcons.collected, ...held.collected },
    tries: { ...localIcons.tries, ...held.tries }
  };
  return localIcons;
}

/* Every tab holds its own key, so a lock has to be told to the others rather than assumed
   to reach them. See lock-signal.js. */
const lockSignal = createLockSignal();

const state = {
  /* The phrase's own id: the PBKDF2 salt, the vault's associated data and this device's store key.
     It is what seals and saves, and it is not what the server calls the account. */
  accountId: null,
  /* The server's name for this account — the id its public key commits to — and the signing key
     that proves it. Both are absent on a device remembered before ids were committed to a key,
     and the phrase's own id is the name used then. */
  serverId: null,
  proofKey: null,
  /* The public half of the signing key, kept only until the account is created: the server is
     given it once and there is no reason to hold it after that. A vault reopened from a
     remembered record has `null` here, and that is what asks for the phrase when sync is turned
     on. */
  proofKeyText: null,
  /* The algorithm the public half names: `ed25519` for a legacy phrase, `mldsa44` for a strong one.
     A creation sends it with the key; the server reads a missing algorithm as ed25519. */
  proofAlg: null,
  /* The signing key, non-extractable, and the credential a phrase's own id is signed with: the
     account's base64url secret is the same bytes, so this key proves the same thing and cannot be
     read back out. The secret itself is never kept — the creation is described by `proofKeyText`
     and a sign-in by this key, so nothing on the page needs it. */
  authKey: null,
  /* The code an invite-only server asks for before it will create an account, and whether one is
     owed. Both live in memory for one attempt: a code is spent when it is used, so a copy kept
     anywhere would be a copy left behind. */
  invite: '',
  inviteNeeded: false,
  key: null,
  /* The count this vault's material was derived at. It rides with the record, because a box sealed at one count does
     not open at another, and the phrase's own id (which names the record) never depended on the count. */
  iterations: PBKDF2_ITERATIONS,
  /* The KDF the vault was sealed with. Legacy vaults say pbkdf2; new and migrated ones say argon2id. */
  kdf: 'pbkdf2',
  version: 0,
  remoteVersion: 0,
  sealed: null,
  document: null,
  lastDeleted: null
};

const sync = new SyncClient();
let syncBusy = false;
let syncQueued = false;
/* A limiter or a conflict names a wait; the visible-page tick must not spend the next attempt
   inside it. Zero means no hold. */
let syncHoldUntil = 0;
let syncTimer = 0;
let syncLabel = '';
/* The cap the account's copy is measured against, when the server has said; null for a vault that is not synced. */
let capChars = null;
/* Icon runs: four hosts are folded into the vault together, so a save is not pushed per icon. This
   number no longer decides how fast requests go out — the queue in icons.js does, paced by the
   Worker's own ceiling — and it is not a reason to think of the run as parallel. */
const ICON_BATCH = 4;
const ICON_SAVE_EVERY = 5;
/* A host that answered "no icon" is not asked again by an ordinary sweep for a week. */
const ICON_NONE_MS = 7 * 24 * 60 * 60 * 1000;
/* A refusal is not a failure of the host, so it is retried rather than stamped — this is how many
   times, at the pauses icons.js derives (`retryDelayMs`), before the run gives up. */
let iconsBusy = false;
/* The live count of a sweep. It is separate from the sync sentence: icon saves are local and do
   not push, so the sync line must not repaint as if a sync were moving while they run. */
let iconProgress = null;
/* Bumped on every draw of the icon button so a late host-key answer cannot repaint a newer one. */
let iconSuggestionCheck = 0;
/* True once a name has been typed for the bookmark being added, so a suggestion never wins. */
let nameTouched = false;
/* How long the edit sheet waits after the last keystroke in the address before asking the new host
   what it is called: long enough not to ask for a half-typed name, short enough to feel like a reply
   to the edit. */
const TITLE_SUGGEST_DELAY_MS = 450;
let lastSyncedAt = 0;
/* How many places are signed in to this account, as of the last sign-in or the last check. */
let placesCount = null;
/* The account's own dates, as the sign-in answer carried them, in milliseconds. */
let vaultCreatedAt = null;
let lastActivityAt = null;

let saving = false;
let dirty = false;
let saveStamp = '';
/* The pending clear of an opened search, so typing again can cancel it. */
let searchClearTimer = 0;

/* Completion flags for flows that can be left half-finished. They hold no vault content: a flow is
   either open or closed, and only an open one is reported on pagehide. */
let searchSessionOpen = false;
let restoreFlowOpen = false;
let importFlowOpen = false;
let abandonReported = false;
/* One event per distinct sync/save failure episode, so a ten-second poll never spends the budget. */
let lastSyncFailKind = '';
let lastSyncEventAt = 0;
let syncOutcomePending = false;
let lastSaveErrorKind = '';

/* ------------------------------------------------------------------ elements */

const $ = (id) => document.getElementById(id);

const lockView = $('lock-view');
const appView = $('app-view');
const lockForm = $('lock-form');
const phraseInput = $('phrase');
const phraseCount = document.querySelector('#phrase-count');
const rememberInput = $('remember');
const lockError = $('lock-error');
const unlockButton = $('unlock-button');
const newVaultButton = $('new-vault-button');
const restoreButton = $('restore-button');
const restorePending = $('restore-pending');
const restorePendingName = $('restore-pending-name');
const restorePendingOther = $('restore-pending-other');
const restorePendingCancel = $('restore-pending-cancel');
const restorePendingGo = $('restore-pending-go');

const searchInput = $('search');
const sortInput = $('sort');
const groupInput = $('group-level');
const categoryInput = $('category');
const settingsButton = $('settings-button');
const lockButton = $('lock-button');
const syncIndicator = $('sync-indicator');
const iconSuggestion = $('icon-suggestion');
const settingsView = $('settings-view');
const settingsBody = $('settings-body');
const settingsBack = $('settings-back');
const lockWelcome = $('lock-welcome');
const forgetRow = $('lock-forget');
const forgetButton = $('forget-vault');
const welcomeCreate = $('welcome-create');
const welcomeOpen = $('welcome-open');
const welcomeRestore = $('welcome-restore');
const deviceNote = $('lock-device-note');
const viewToggle = $('view-toggle');
const addForm = $('add-form');
const addToggle = $('add-toggle');
const addCancel = $('add-cancel');
const addUrl = $('add-url');
const addName = $('add-name');
const addCategory = $('add-category');
const list = $('list');
const empty = $('empty');
const viewHint = $('view-hint');
const viewHintPills = $('view-hint-pills');
const viewHintManual = $('view-hint-manual');
const collected = $('collected');
const collectedList = $('collected-list');
const collectedCount = $('collected-count');
const collectedBar = $('collected-bar');
const collectedBarCount = $('collected-bar-count');
const collectedAddButton = $('collected-add');
const collectedDismissButton = $('collected-dismiss');
const collectedLegacy = $('collected-legacy');
const vaultBody = $('vault-body');
const vaultToggle = $('vault-toggle');
const collectedBody = $('collected-body');
const collectedToggle = $('collected-toggle');
const collectedHint = $('collected-hint');
const insightsButton = $('insights-button');
const insightsView = $('insights-view');
const insightsBody = $('insights-body');
const insightsBack = $('insights-back');
const vaultStatus = $('vault-status');
const status = $('status');
const syncRefusal = $('sync-refusal');
const syncRefusalDismiss = $('sync-refusal-dismiss');
const collectorOutdatedNotice = $('collector-outdated');

/* ------------------------------------------------------------------ appearance */

/* How the list looks is a device preference, not vault data: it is not worth a write to the
   sealed blob every time a size changes, and it must be readable before the vault is open. The
   keys live in device-store.js with the rest of the device's own storage. */
const VIEWS = new Set(VIEW_NAMES);
const SIZES = new Set(['small', 'medium', 'large']);

function readPref(key, allowed, fallback) {
  try {
    const value = localStorage.getItem(key);
    return allowed.has(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage is unavailable; the choice lasts for this session only. */
  }
}

let currentView = readPref(VIEW_KEY, VIEWS, DEFAULT_VIEW);
let currentSize = readPref(SIZE_KEY, SIZES, 'medium');

/* One Group control for both lists: how deeply bookmarks and collected addresses are folded is this
   device's reading of its data, so it is a device preference like the view, not vault data. */
const GROUPS = new Set(['domains', 'hosts', 'pages']);
let groupMode = readPref(GROUP_KEY, GROUPS, 'pages');
/* Page groups the person opened past the overflow pill. Memory only: a reload folds them back. */
const expandedGroups = new Set();

/* Which of the two sections is folded away: this device's own reading choice, like the view. */
const COLLAPSED_VALUES = new Set(['', 'vault', 'collected', 'vault,collected']);
const collapsedSections = new Set(
  String(readPref(COLLAPSED_KEY, COLLAPSED_VALUES, '')).split(',').filter(Boolean)
);

/* How the list is narrowed by category is this page's own state, not vault data: a way of reading the
   list, like the view. `all`, `group`, `category:<key>` (empty key means uncategorised). */
let categoryView = 'all';

/* The manual order and the fact that this device chose Manual are this device's own, like the view:
   no vault write, no merge and no other device reads them. */
const MANUAL_ACTIVE_VALUES = new Set(['1']);
let manualActive = readPref(MANUAL_SORT_KEY, MANUAL_ACTIVE_VALUES, '0') === '1';
let manualOrder = readManualOrder();

function readManualOrder() {
  try {
    const parsed = JSON.parse(localStorage.getItem(MANUAL_ORDER_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeManualOrder(ids) {
  writePref(MANUAL_ORDER_KEY, JSON.stringify(ids));
}

const MANUAL_HINT_TEXT = t(
  'Drag a row to reorder, or press Alt+↑/↓ on a focused row. This order stays on this device.'
);
const GROUPED_MANUAL_HINT_TEXT = t(
  'Drag a row to reorder inside its category, or press Alt+↑/↓ on a focused row. This order stays on this device.'
);

/** Show the hint that matches the view and the sort: drag advice in Manual, edit advice in pills. */
function updateViewHint(count) {
  const manual = sortInput.value === 'manual';
  const grouped = list.dataset.grouped === 'true';
  viewHint.hidden = count === 0 || (!manual && currentView !== 'pills');
  viewHintPills.hidden = manual;
  viewHintManual.hidden = !manual;
  viewHintManual.textContent = manual && grouped ? GROUPED_MANUAL_HINT_TEXT : MANUAL_HINT_TEXT;
}

/** The category key a `category:<key>` view filters on, or null when the list is not narrowed to one. */
function categoryFilterKey() {
  return categoryView.startsWith('category:') ? categoryView.slice('category:'.length) : null;
}

/**
 * One category field: type to filter the vault's categories, pick one, or choose Create “X” when
 * nothing matches. The list is computed from the vault when opened, so a category created in one
 * form is offered in the next without a registry to keep in step.
 */
function createCategoryCombo(input, menu) {
  let options = [];
  let active = -1;

  function onOutsidePointerDown(event) {
    /* Read the wrapper as it stands, not as it was when the combo was made: the edit sheet builds the input before
       it sits inside its wrapper, so a captured parent is null there and every press — including one on the combo's
       own option — looked outside. A detached input or menu still closes rather than throwing. */
    const wrapper = input.parentElement;
    const inside = (wrapper !== null && wrapper.contains(event.target)) || (menu.contains?.(event.target) ?? false);
    if (!inside) close();
  }

  function categoryLabels() {
    return listCategories(state.document?.bookmarks ?? []).map(({ label }) => label);
  }

  function paint() {
    const query = input.value.trim();
    const needle = query.toLowerCase();
    const existing = categoryLabels();
    options = existing
      .filter((label) => !needle || label.toLowerCase().includes(needle))
      .map((label) => ({ value: label, label, fresh: false }));
    if (needle && !existing.some((label) => label.toLowerCase() === needle)) {
      options.push({ value: query, label: t("Create “${query}”", ["Create “", "”"], [query]), fresh: true });
    }
    if (active >= options.length) active = options.length - 1;
    menu.replaceChildren(
      ...options.map((option, index) => {
        const item = el('button', {
          type: 'button',
          class: `category-option${option.fresh ? ' combo-new' : ''}`,
          id: `${menu.id}-option-${index}`,
          role: 'option',
          text: option.label
        });
        item.setAttribute('aria-selected', index === active ? 'true' : 'false');
        item.addEventListener('pointerdown', (event) => event.preventDefault());
        item.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          input.value = option.value;
          close();
          input.focus();
        });
        return item;
      })
    );
    if (active >= 0 && options[active]) input.setAttribute('aria-activedescendant', `${menu.id}-option-${active}`);
    else input.removeAttribute('aria-activedescendant');
  }

  function open(reset = true) {
    if (reset) active = -1;
    paint();
    if (options.length === 0) {
      close();
      return;
    }
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
  }

  function close() {
    menu.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  }

  input.addEventListener('focus', () => open());
  input.addEventListener('click', () => open());
  input.addEventListener('input', () => open());
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (menu.hidden) open();
      if (options.length === 0) return;
      event.preventDefault();
      active = event.key === 'ArrowDown'
        ? (active + 1) % options.length
        : active <= 0 ? options.length - 1 : active - 1;
      paint();
      return;
    }
    if (event.key === 'Enter' && !menu.hidden && active >= 0) {
      event.preventDefault();
      input.value = options[active].value;
      close();
      return;
    }
    if (event.key === 'Escape' && !menu.hidden) {
      event.stopPropagation();
      close();
    }
    if (event.key === 'Tab') close();
  });

  return {
    input,
    menu,
    close,
    set(value) {
      input.value = normaliseCategory(value);
      close();
    },
    repaintIfOpen() {
      if (!menu.hidden) paint();
    }
  };
}

const addCategoryCombo = createCategoryCombo(addCategory, $('add-category-options'));

/** The category a new bookmark starts with: the active category filter, otherwise none. */
function addCategoryPreset() {
  const key = categoryFilterKey();
  if (key === null || key === '') return '';
  return listCategories(state.document?.bookmarks ?? []).find((group) => group.key === key)?.label ?? '';
}

/** The bookmarks a category view would draw, before sorting. */
function visibleBookmarks() {
  if (!state.document) return [];
  const matched = filterBookmarks(state.document, searchInput.value);
  const key = categoryFilterKey();
  return key === null ? matched : matched.filter((bookmark) => categoryKey(bookmark.category) === key);
}

/**
 * Keep the toolbar's category select in step with the vault: All and Group by category first, then
 * every category the vault holds in its stable order, then Uncategorized when one exists. A choice
 * whose category is gone falls back to All rather than filtering the list down to nothing.
 */
function buildCategoryOptions() {
  if (!categoryInput) return;
  const bookmarks = state.document?.bookmarks ?? [];
  const options = [
    { value: 'all', label: 'All' },
    { value: 'group', label: t('Group by category') },
    ...listCategories(bookmarks).map(({ key, label }) => ({ value: `category:${key}`, label }))
  ];
  if (bookmarks.some((bookmark) => categoryKey(bookmark.category) === '')) {
    options.push({ value: 'category:', label: 'Uncategorized' });
  }
  if (!options.some((option) => option.value === categoryView)) categoryView = 'all';
  categoryInput.replaceChildren(...options.map(({ value, label }) => el('option', { value, text: label })));
  categoryInput.value = categoryView;
  addCategoryCombo.repaintIfOpen();
}

function applyAppearance() {
  list.dataset.view = currentView;
  /* The collected section is the same rows in the same two views, so it moves with the toggle instead of waiting
     for the next render. */
  collectedList.dataset.view = currentView;
  applyListRoles();
  document.documentElement.dataset.size = currentSize;
  renderViewToggle();
  /* Pills are for opening pages; editing and deleting live in the list, so say where they are. */
  updateViewHint(visibleBookmarks().length);

  /* The collected section is the same rows in the same two views, and the bar belongs to the list: toggling has to
     repaint it now rather than waiting for the next render. */
  if (state.document) renderCollected();
}

/**
 * The toggle shows the view a tap moves to, so its icon and its accessible name always describe
 * the next state. A hidden label would leave the button unnamed, which is why the name is set
 * on the button itself.
 */
function renderViewToggle() {
  const { target, label, title } = viewToggleState(currentView);
  viewToggle.setAttribute('aria-label', label);
  viewToggle.title = title;
  viewToggle.dataset.view = currentView;
  const path = viewToggle.querySelector('path');
  path?.setAttribute('d', target === 'list' ? ICON_PATHS.list : ICON_PATHS.pills);
}

/** One tap, not two: the only other view is the one the toggle names. */
function switchView() {
  if (!state.document) return;
  currentView = nextView(currentView);
  writePref(VIEW_KEY, currentView);
  applyAppearance();
  /* The view is this device's, like the text size: it is a way of reading a list, not a fact about the vault. It used
     to be written into the vault as well, so another device's choice — or the one a merge carried — replaced this
     device's the next time the page opened. */
}

/* --------------------------------------------------------------- small helpers */

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

function clean(message) {
  return String(message ?? '').replace(/^bookmarks:\s*/i, '');
}

function messageFor(error) {
  const message = clean(error?.message ?? t('Something went wrong.'));

  /* One sentence for every refused phrase, so the wording names the attempt and not the
     account. */
  if (
    /not registered on the server|does not open a vault on this server|refused the sign-in|bad_proof/i.test(
      message
    )
  ) {
    return t('That phrase does not open a vault. Check the words, or create a new vault.');
  }

  if (/holds a vault for a different phrase/.test(message)) {
    return t('This device already holds a different vault. Clear it in Settings first, or enter the phrase that matches it.');
  }
  if (/was not sealed under this key/.test(message)) {
    return t('That phrase does not open this vault.');
  }
  if (error?.code === 'INVALID_HISTORY') {
    return t('That backup’s collected history could not be opened. Nothing was changed on this device.');
  }
  return message;
}

/**
 * The sentence for a file the restore path refused.
 *
 * A plain export and a sealed backup are both `.json`, so the picker cannot tell them apart. A file
 * that arrives unsealed is told where the other road is, rather than only that it was not JSON.
 */
function restoreProblem(error) {
  if (error?.code === 'INVALID_VAULT') {
    return t('That file is not a sealed backup. Choose the .json file from Settings → Advanced → Sealed backup; a plain export is imported from Settings → Import.');
  }
  return messageFor(error);
}

function labelOf(bookmark) {
  return bookmark.name || bookmark.search || bookmark.hostname;
}

/**
 * The sentence the import dialog uses for an entry it cannot read, for the same loss when the
 * entry arrived with a document instead of a file: one refused URL is left out, never fatal.
 */
function droppedSentence(dropped) {
  return t("${dropped} could not be read and ${dropped === 1 ? 'was' : 'were'} left out.", ['', ' could not be read and ', ' left out.'], [dropped, dropped === 1 ? 'was' : 'were']);
}

const ICON_PATHS = {
  pin: 'M12 3.6l2.5 5.1 5.6.8-4.1 4 1 5.6-5-2.6-5 2.6 1-5.6-4.1-4 5.6-.8z',
  edit: 'M4 20h4L19 9l-4-4L4 16v4zM14.5 5.5l4 4',
  remove: 'M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13',
  /* The view toggle draws the view it switches to: three lines for the table, four tiles for
     the pills. */
  list: 'M4 7h16M4 12h16M4 17h16',
  pills: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  /* The empty screen's own marks: a saved page for a vault that has none, a looking glass for
     a search that found nothing. */
  bookmark: 'M6 4h12v16l-6-4-6 4z',
  /* The server copy's mark, for the first-run choice between it and this device. */
  cloud: 'M7.5 18.5h9a3.75 3.75 0 0 0 .4-7.48 5.5 5.5 0 0 0-10.7-1.05A3.75 3.75 0 0 0 7.5 18.5z',
  search: 'M10.5 4.5a6 6 0 1 1 0 12a6 6 0 1 1 0-12M15.5 15.5 20 20',
  /* The picture sweep's ask: a small sparkle, quiet enough to sit in a line of text. */
  sparkle: 'M12 4l1.6 4.9L18.5 10.5l-4.9 1.6L12 17l-1.6-4.9L5.5 10.5l4.9-1.6z'
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICON_PATHS[name]);
  svg.append(path);
  return svg;
}

/** The six-dot handle shown over a row on hover/focus in Manual sort. */
function gripIcon() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 10 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const cy of [3, 8, 13]) {
    for (const cx of [3, 7]) {
      const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('cx', String(cx));
      dot.setAttribute('cy', String(cy));
      dot.setAttribute('r', '1.2');
      svg.append(dot);
    }
  }
  return svg;
}

/* ------------------------------------------------------------------- modals */

let activeModal = null;

function closeModal() {
  activeModal?.close();
}

function openModal({ title, body = [], actions = [], onClose = null, dismissible = true }) {
  closeModal();

  const root = $('modal-root');
  const dialog = el('div', {
    class: 'modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title
  });

  const closeButton = el('button', {
    class: 'modal-close',
    type: 'button',
    'aria-label': t('Close'),
    text: '✕'
  });

  dialog.append(
    el('div', { class: 'modal-header' }, [
      el('h2', { class: 'modal-title', text: title }),
      ...(dismissible ? [closeButton] : [])
    ]),
    el('div', { class: 'modal-body' }, body)
  );
  if (actions.length) dialog.append(el('div', { class: 'modal-actions' }, actions));

  const backdrop = el('div', { class: 'modal-backdrop' }, dialog);
  root.append(backdrop);

  const previousFocus = document.activeElement;
  document.body.classList.add('modal-open');

  function onKeydown(event) {
    if (event.key === 'Escape') {
      /* The page has its own Escape handlers; one keypress must not close the dialog and the form behind it. */
      event.stopPropagation();
      event.preventDefault();
      if (dismissible) close();
      return;
    }
    if (event.key !== 'Tab') return;

    const focusable = [...dialog.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )].filter((node) => !node.disabled);

    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* Closing is per dialog and once: a handler that held this modal past an await can call close() after another
     modal has taken its place. Clearing the shared activeModal on that stale call left the newer dialog on screen
     with nothing pointing at it, so its own close did nothing and the card could not be dismissed. */
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    const wasActive = activeModal?.dialog === dialog;
    if (wasActive) activeModal = null;
    backdrop.remove();
    document.removeEventListener('keydown', onKeydown, true);
    if (wasActive) {
      document.body.classList.remove('modal-open');
      previousFocus?.focus?.();
    }
    onClose?.();
  }

  if (dismissible) {
    closeButton.addEventListener('click', close);
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) close();
    });
  }
  document.addEventListener('keydown', onKeydown, true);

  activeModal = { close, dialog };
  requestAnimationFrame(() => {
    const body = dialog.querySelector('.modal-body');
    const actions = dialog.querySelector('.modal-actions');
    const target =
      /* The chip row is a map of the sheet, not the first control: it is skipped when the keyboard is placed. */
      body?.querySelector('input, textarea, select, .button-primary, button:not(.settings-chip)') ??
      actions?.querySelector('.button-primary, button') ??
      closeButton;
    target?.focus();
  });

  return activeModal;
}

/** A yes/no question, resolved with the button the person chose (or false on close). */
function askModal({ title, body, confirmLabel = t('Continue'), cancelLabel = t('Cancel'), danger = false }) {
  return new Promise((resolve) => {
    let settled = false;

    function finish(value) {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(value);
    }

    const modal = openModal({
      title,
      body,
      actions: [
        el('button', {
          class: 'button button-quiet',
          type: 'button',
          text: cancelLabel,
          onclick: () => finish(false)
        }),
        el('button', {
          class: `button ${danger ? 'button-danger' : 'button-primary'}`,
          type: 'button',
          text: confirmLabel,
          onclick: () => finish(true)
        })
      ],
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }
    });
  });
}

/* ------------------------------------------------------------------- status */

let statusTimer = 0;

/* The one way out of a stale write, repeated wherever the status line is written while it is true. */
function staleOfferButton() {
  return el('button', {
    type: 'button',
    text: t('Use the newer copy'),
    onclick: () => {
      clearTimeout(statusTimer);
      status.classList.remove('visible');
      void adoptNewestCopy();
    }
  });
}

function announce(text, { action, onAction, duration = 3200 } = {}) {
  clearTimeout(statusTimer);
  status.hidden = false;
  status.replaceChildren(document.createTextNode(text));

  if (action) {
    status.append(
      el('button', {
        type: 'button',
        text: action,
        onclick: () => {
          clearTimeout(statusTimer);
          status.classList.remove('visible');
          onAction?.();
        }
      })
    );
  }

  /* A tab that has not read the newer copy cannot get out of that state by waiting, so the offer stays with whatever
     else the line is saying (an "Added …" from the next edit used to replace it) and the line does not fade. */
  if (staleWrite && action !== t('Use the newer copy')) status.append(staleOfferButton());
  status.classList.add('visible');
  statusTimer = staleWrite ? 0 : setTimeout(() => clearStatus(), duration);
}

/**
 * Take the last message off the screen, button and all.
 *
 * The pill fades after its time; the Undo button inside it used to stay in the tab order and stay in the tree, so
 * focus could vanish into something invisible. A locked vault also used to keep the last "Added …" sentence, which
 * is a bookmark's name on a screen that is supposed to show nothing.
 */
function clearStatus() {
  clearTimeout(statusTimer);
  status.classList.remove('visible');
  status.replaceChildren();
  status.hidden = true;
}

function setVaultStatus(text) {
  vaultStatus.textContent = text;
}

/**
 * What the toolbar says about sync, without opening anything.
 *
 * Three states and no more: off, on, and a problem. The label carries the same words the title does, so a screen
 * reader hears the state rather than a decorative cloud.
 */
let lastSyncState = '';

function updateSyncIndicator() {
  if (!syncIndicator) return;
  const on = syncEnabled();
  const problem = on && lastSyncNotice !== '';
  const state = !on ? 'off' : problem ? 'error' : 'on';
  const words = !on ? t('Sync is off') : problem ? t("Sync: ${lastSyncNotice}", ['Sync: ', ''], [lastSyncNotice]) : t('Sync is on');
  /* The state and the action, because the button now does something: a screen reader hears both, and the tooltip says
     what a press will do rather than only what is true. */
  const action = on ? t('Turn sync off') : t('Turn sync on');

  syncIndicator.dataset.state = state;
  /* Only a change of state is an event; this function re-renders often. */
  if (state !== lastSyncState) {
    lastSyncState = state;
    track('bm:sync_state', state);
  }
  syncIndicator.setAttribute('aria-label', `${words}. ${action}`);
  syncIndicator.title = `${words} — ${action.toLowerCase()}`;
}

/**
 * The pictures are this device's cache, not vault content, so a device that just loaded the vault has none.
 * The app does not sweep hostnames by itself — that would tell the server every site in the vault without
 * the person asking — so the way to get them is visible instead of buried in Settings.
 */
function updateIconSuggestion() {
  iconSuggestionCheck += 1;
  if (!iconSuggestion) return;
  const doc = state.document;
  const missing = doc?.bookmarks.filter((bookmark) => !bookmark.icon) ?? [];
  if (!state.key || missing.length === 0) {
    iconSuggestion.hidden = true;
    iconSuggestion.replaceChildren();
    return;
  }
  drawIconSuggestion(missing.length);
  if (iconProgress) return;

  /* A host that answered "no icon" this week is not asked again, so counting it as something to
     fetch left the button under a sweep that had already settled it. Once the keys are known, the
     count is the hosts an explicit run would really ask. */
  const check = iconSuggestionCheck;
  const tries = doc?.iconTries && typeof doc.iconTries === 'object' ? doc.iconTries : {};
  const now = Date.now();
  Promise.all(missing.map((bookmark) => hostKey(bookmark.hostname)))
    .then((keys) => {
      if (check !== iconSuggestionCheck || state.document !== doc || state.key == null || iconProgress) return;
      const askable = keys.filter((key) => !(now - Number(tries[key]) < ICON_NONE_MS)).length;
      if (askable === 0) {
        iconSuggestion.hidden = true;
        iconSuggestion.replaceChildren();
      } else if (askable !== missing.length) {
        drawIconSuggestion(askable);
      }
    })
    .catch(() => {});
}

/* The mark is decoration and the span carries the words, so the button's accessible name stays the
   exact sentence a screen reader read before. The count is an action, not a floating label. */
function drawIconSuggestion(count) {
  iconSuggestion.replaceChildren(
    icon('sparkle'),
    el('span', {
      class: 'icon-suggestion-text',
      text: iconProgress
        ? t("Fetching icons… ${iconProgress.done}/${iconProgress.total}", ["Fetching icons… ","/",""], [iconProgress.done, iconProgress.total])
        : t("Fetch ${missing} missing icon${missing === 1 ? '' : 's'}", ["Fetch "," missing icon",""], [count, count === 1 ? '' : 's'])
    })
  );
  iconSuggestion.hidden = false;
  iconSuggestion.disabled = Boolean(iconProgress);
  iconSuggestion.dataset.state = iconProgress ? 'busy' : 'idle';
  iconSuggestion.setAttribute('aria-busy', iconProgress ? 'true' : 'false');
  iconSuggestion.title = t('Asks this server for each site’s icon; the site names are sent in the request.');
}

function updateStatusLine() {
  /* The toolbar's sync button is not part of the count sentence: it says its own state, and it has to say it for an
     empty vault too — the early return below used to leave it reading the words in the HTML, so a press looked like it
     did nothing. */
  updateSyncIndicator();
  updateIconSuggestion();

  /* The icon button carries the sweep's count. The status line stays the vault's own line, so
     the same progress is not printed twice. */

  const count = state.document?.bookmarks.length ?? 0;
  /* The empty state already says there are none, so the line under it would be a second sentence about a zero.
     It comes back with the first bookmark. */
  if (count === 0) {
    setVaultStatus('');
    return;
  }
  const noun = count === 1 ? t('bookmark') : t('bookmarks');
  /* A refused write is the one state where the line must not say saved: the count on screen is this tab's, and the
     device holds a version that does not include it. */
  const suffix = staleWrite
    ? t(' · not saved — this tab is behind')
    : saveFailed
      ? t(' · not saved — the change is in this tab only')
      : saveStamp
        ? t("· saved ${saveStamp}", [" · saved ",""], [saveStamp])
        : t(' · stored on this device');
  const syncSuffix = syncEnabled() ? ` · ${syncLabel || t('Not synced')}` : '';
  setVaultStatus(`${count} ${noun}${suffix}${syncSuffix}`);
}

/* --------------------------------------------------------------- app version */

/* The Worker is the only place the running version is written down; the page keeps its answer
   for the session and states it nowhere else. A failed answer leaves the version unstated,
   because a stored one would outlive the deploy it describes. */
let runningVersion = '';

/* Whether this page is served by a server started for this machine. Only then does a new vault
   begin with sync on; the hosted server keeps asking, as it always has. */
let localServer = false;

/**
 * Ask the server whether it is the local kind.
 *
 * Read before anything is created, so the create flow can seal a vault that is ready to sync.
 * A failed answer, or a build from before this question, leaves the hosted default in place.
 */
async function loadServerMode() {
  try {
    const response = await fetch('/api/health', {
      headers: { accept: 'application/json' },
      cache: 'no-store'
    });
    if (!response.ok) return;
    const payload = await response.json();
    localServer = payload?.local === true;
  } catch {
    /* Offline, or no server to ask: a vault is still made, it just starts as it always did. */
  }
}

async function loadVersion() {
  try {
    const response = await fetch('/api/health', {
      headers: { accept: 'application/json' }
    });
    if (!response.ok) return;

    const payload = await response.json();
    const version = typeof payload?.version === 'string' ? payload.version.trim() : '';
    if (version === '') return;

    runningVersion = version;
    vaultStatus.title = t("Version ${version}", ['Version ', ''], [version]);
    /* The row that shows it is drawn before this answer arrives, so it is repainted where it stands rather than
       waiting for the next time Settings is opened. */
    const row = document.querySelector('[data-setting="version"] span');
    if (row) row.textContent = t("Version ${version}", ['Version ', ''], [version]);
  } catch {
    /* Offline, or the first run before the Worker answers: nothing is shown. */
  }
}

/* -------------------------------------------------------------------- saving */

/**
 * A save the device refused because another tab had already moved the vault on.
 *
 * The write is not lost to a crash and not a bug in the seal: this tab is one version behind, and the copy that won
 * is sitting on this device, readable with the key this tab already holds. Saying "saved" while that is true was
 * the lie; the answer is a status line that says so and one action that reads the newer copy.
 */
let staleWrite = false;

/* A write the device refused for any other reason — a quota, a closed database, a transient error. The change is on
   screen and in this tab, and it is not on the device: the line under the list has to say that, and the page has to
   try again by itself, because a transient quota often clears without the person touching anything. */
let saveFailed = false;
let saveRetryTimer = 0;
const SAVE_RETRY_MS = 15000;

function scheduleSaveRetry() {
  if (saveRetryTimer) return;
  saveRetryTimer = setTimeout(() => {
    saveRetryTimer = 0;
    if (state.key && saveFailed) void saveNow();
  }, SAVE_RETRY_MS);
}

async function saveNow({ push = true } = {}) {
  if (!state.key) return;
  /* Another tab moved the vault on. This tab may not write until it has read the copy that won: the version it would
     claim is behind, and a retry that invented the next number wrote this tab's older document over the newer one. */
  if (staleWrite) return;
  if (saving) {
    dirty = true;
    return;
  }

  saving = true;
  let savedOk = false;
  /* Nothing below may move the number this tab writes at unless the write lands: the seal and the version go together,
     and a failed attempt that kept the increment let a later save skip past the copy it had refused to follow. */
  const versionBefore = state.version;
  try {
    do {
      dirty = false;
      /* A lock may have arrived while the previous pass was still sealing. Nothing further is
         written once the key is gone. */
      if (!state.key) return;
      /* A library near the free copy's size leaves the log less room; the oldest lines go before
         the seal, so the log can never be why a push is refused. */
      state.document = fitDocument(state.document);
      state.version += 1;
      /* Sealed at the number the server will give it, so a later read under any other number
         refuses instead of handing back older bytes. */
      const sealed = await sealVault(
        state.key,
        /* What is sealed is the list; the pictures and the log are this device's and are stored beside it. */
        documentForSeal(state.document),
        state.accountId,
        state.remoteVersion + 1
      );
      void rememberLocalIcons();
      /* The count rides on the box and in the record: a backup exported from this page, and the device's own record,
         both have to say how the material was derived before anything can be opened again. The derivation is the other
         half of that sentence — a box sealed under Argon2id does not open under PBKDF2. */
      sealed.iterations = state.iterations;
      sealed.kdf = state.kdf === 'argon2id' ? 'argon2id' : 'pbkdf2';
      await store.save(state.accountId, sealed, state.version, { iterations: state.iterations, kdf: state.kdf });
      state.sealed = sealed;
    } while (dirty);

    saveStamp = formatClock(Date.now());
    staleWrite = false;
    saveFailed = false;
    lastSaveErrorKind = '';
    clearTimeout(saveRetryTimer);
    saveRetryTimer = 0;
    updateStatusLine();
    savedOk = true;
  } catch (error) {
    state.version = versionBefore;
    /* A bounded cause only: a quota, a closed database and a transient refusal share the local
       branch because the message names neither a bookmark nor a file. Once per episode. */
    const kind = error?.code === 'STALE_WRITE' ? 'save_stale' : 'save_local';
    if (kind !== lastSaveErrorKind) {
      lastSaveErrorKind = kind;
      track('bm:error', kind);
    }
    if (error?.code === 'STALE_WRITE') {
      handleStaleWrite();
    } else {
      saveFailed = true;
      updateStatusLine();
      announce(t("Could not save: ${clean(error.message)}", ['Could not save: ', ''], [clean(error.message)]), { duration: 6000 });
      scheduleSaveRetry();
    }
  } finally {
    saving = false;
  }

  if (savedOk && push) scheduleSync();
}

/* How many automatic reconciliations one stale spell gets: two tabs saving in a loop must not ping-pong for ever. */
let staleRecoveries = 0;

function handleStaleWrite() {
  staleWrite = true;
  updateStatusLine();
  announce(t('Another tab has a newer copy, so this change was not saved.'), {
    action: t('Use the newer copy'),
    duration: 15000,
    onAction: () => void adoptNewestCopy()
  });
  if (staleRecoveries < 3) {
    staleRecoveries += 1;
    void recoverFromStaleWrite();
  }
}

/**
 * Another tab saved while this one was writing. Rather than leaving this tab behind until the offer is pressed, read
 * the copy that won, merge this tab's changes into it the way sync merges and write the result. Bounded: after three
 * tries the offer stays for a person to decide.
 */
async function recoverFromStaleWrite() {
  if (!state.key || !state.accountId) return;
  try {
    const stored = await store.load(state.accountId);
    if (!stored.sealed) return;
    const remoteDocument = await openVault(state.key, stored.sealed, state.accountId, localSealVersion(stored), {
      allowLegacy: true
    });
    const { document: safeRemote } = await readDocument(remoteDocument);
    const merged = mergeDocuments(state.document, safeRemote, Date.now, { device: deviceId() }).document;
    state.document = applyIcons(merged, deviceIcons());
    /* The version the device holds is the one this write follows; the server's number is untouched by a local race. */
    state.version = stored.version;
    state.sealed = stored.sealed;
    staleWrite = false;
    applyPrefs();
    render();
    await saveNow();
    if (!staleWrite) {
      staleRecoveries = 0;
      announce(t('Merged with the newer copy another tab saved.'));
    }
  } catch {
    /* The offer to load the copy by hand is still on the status line. */
  }
}

/**
 * Read the copy that won, with the key this tab already holds.
 *
 * No phrase: the tab is unlocked, the record is this account's, and the only thing that changed is which version is
 * newest. What it costs is the change that was refused, which is why the offer named that before it was pressed.
 */
async function adoptNewestCopy() {
  if (!state.key) return;
  try {
    const stored = await store.load(state.accountId);
    if (!stored.sealed) throw new Error(t('this device holds no copy of the vault'));
    const next = await openVault(state.key, stored.sealed, state.accountId, localSealVersion(stored), {
      allowLegacy: true
    });
    const { document: safeDocument, dropped } = await readDocument(next);
    state.document = fitDocument(safeDocument);
    /* The version the device holds is the one the next write has to follow; the server's number is unchanged by a
       local conflict and is left alone. */
    state.version = stored.version;
    state.sealed = stored.sealed;
    staleWrite = false;
    /* Nothing was saved by this tab in the end, so the line loses the old saved time rather than wearing it: what it
       can say honestly is that the vault is stored on this device. */
    saveStamp = '';
    applyPrefs();
    render();
    /* The adopted copy's preferences are the vault's now: the extension must be told, and an open Settings page still
       shows the controls of the tab that lost (a min-visits select reading 2 over a vault that says 1). */
    pushCollectorPolicy();
    if (settingsOpen()) repaintSettings();
    updateStatusLine();
    announce(
      dropped > 0
        ? droppedSentence(dropped)
        : t('Loaded the newer copy from this device. The change that could not be saved is not in it.')
    );
  } catch (error) {
    announce(t("Could not read the newer copy: ${clean(error.message)}", ['Could not read the newer copy: ', ''], [clean(error.message)]), { duration: 8000 });
  }
}

/* -------------------------------------------------------------- preferences */

const SORT_MODES = new Set(['clicks', 'recent', 'name', 'lastClicked']);

/**
 * The only writer for the preferences that travel with the vault.
 *
 * The whole object is stamped so a merge can tell which device changed it last. A write that did
 * not stamp would lose to any copy that did, so every preference change goes through here.
 */
function setPrefs(patch) {
  state.document = {
    ...state.document,
    prefs: { ...(state.document.prefs ?? {}), ...patch, updatedAt: Date.now() }
  };
}

/**
 * One domain, one category: an existing vault may hold several categories inside one site. The
 * domain keeps the majority and every bookmark of it is rewritten once, on the way in — after an
 * unlock, a merge, a restore, an import. A vault that is already uniform is left as it was, with no
 * save: the function returns the same object when nothing differs.
 */
function normaliseSiteCategories() {
  if (!state.document) return;
  const outcome = withSiteCategoriesApplied(state.document, Date.now);
  if (!outcome.changed) return;
  state.document = outcome.document;
  saveNow();
}

/**
 * Put the document's preferences on the controls. Called on entry and after every merge: a
 * preference that arrived in a merge has to reach the select and the view, otherwise the control
 * shows a value the document does not hold until the next reload. A vault with no stored view
 * keeps the one this browser last used.
 */
function applyPrefs() {
  normaliseSiteCategories();
  const prefs = state.document?.prefs ?? {};
  sortInput.value = manualActive ? 'manual' : SORT_MODES.has(prefs.sort) ? prefs.sort : 'clicks';
  /* `prefs.view` was a synced setting for a while. It is read for nothing now: the device keeps its own view. */
  writePref(VIEW_KEY, currentView);
  applyAppearance();
  if (prefs.sync !== true) {
    clearSyncRefusal({ reset: true });
    forgetInvite();
  }
}

/* ---------------------------------------------------------------------- sync */

/**
 * Turn sync on, or off — from the Settings row and from the toolbar's sync button.
 *
 * The two are the same action, so they are the same code: a toolbar button that only *looked* like a control was an
 * empty box with a tooltip, and a second copy of this flow would be a second place for the rollback to drift. The
 * Settings sheet stays where it is when it is open; a press from the toolbar closes nothing, because nothing is open.
 */
async function toggleSyncEnabled() {
  const enable = !syncEnabled();
  if (enable) {
    syncOutcomePending = true;
    track('bm:sync_attempt');
  } else {
    syncOutcomePending = false;
    track('bm:sync', 'off');
  }
  /* The creation is described by the committed name and the public half of the signing key, so the phrase is asked
     for when this page does not hold them: a vault created a moment ago does, and one reopened from a remembered
     record does not. */
  if (enable && (typeof state.proofKeyText !== 'string' || !committedName(state.serverId))) {
    const derived = await promptForSyncPhrase();
    if (!derived) return;

    state.serverId = derived.serverId;
    state.proofKey = derived.proofKey;
    state.proofKeyText = derived.proofKeyText;
    state.proofAlg = derived.proofAlg;
    state.authKey = derived.authKey;
    const remembered = await store.readRemembered();
    if (remembered) {
      await store.remember(state.accountId, remembered.key, derived.authKey, {
        serverId: derived.serverId,
        proofKey: derived.proofKey
      });
    }
  }

  setPrefs({ sync: enable });
  render();
  await saveNow({ push: false });

  if (!syncEnabled()) {
    /* Best-effort marker: the operator can tell a paused cloud copy from an abandoned one.
       The logout is still done when the marker cannot be written. */
    await sync.pause();
    await sync.logout();
    setSyncStatus('');
    clearSyncRefusal({ reset: true });
    /* Off is not the same vault: the code was for a server this vault no longer talks to. */
    forgetInvite();
    if (settingsOpen()) repaintSettings();
    announce(t('Sync is off. This vault stays on this device; the cloud copy is kept.'));
    return;
  }

  clearSyncRefusal({ reset: true });
  await syncNow();

  /* A creation that was refused leaves the preference on and nothing syncing, which is the state that made the switch
     look like it lied. An invite question is a real reason to wait, so it keeps the preference; every other failure
     puts it back and says so. */
  if (!sync.signedIn && !state.inviteNeeded && !syncInFlightOkay()) {
    setPrefs({ sync: false });
    render();
    await saveNow({ push: false });
    /* The refusal keeps its own sentence; this only says the switch went back. */
    announce(t('Sync could not be turned on. It is off again.'));
  } else {
    announce(syncLabel || t('Sync is on for this vault.'));
  }
  if (settingsOpen()) repaintSettings();
}

/**
 * Whether the last reconcile actually left a session. `sync.signedIn` is the authority; this is only the question
 * the settings switch asks before it decides to roll the preference back.
 */
function syncInFlightOkay() {
  return sync.signedIn === true;
}

function syncEnabled() {
  return state.document?.prefs?.sync === true;
}

/* This device deliberately deleted the cloud copy and kept the local vault. Only this device may
   offer to re-create the same id with a fresh code; other devices still see an ended account. */
function detachedHere() {
  try {
    return state.accountId !== null && localStorage.getItem(DETACHED_KEY) === String(state.accountId);
  } catch {
    return false;
  }
}

function rememberDetached() {
  try {
    if (state.accountId !== null) localStorage.setItem(DETACHED_KEY, String(state.accountId));
  } catch {
    /* A storage refusal keeps the decision for this page's lifetime only. */
  }
}

function forgetDetached() {
  try {
    localStorage.removeItem(DETACHED_KEY);
  } catch {
    /* Nothing to remove. */
  }
}

/**
 * A refusal to create the account is not a passing message, so it is not shown in the status
 * pill: that fades, and this one has an address to read and a decision to make. It stays in the
 * page until the person dismisses it or turns Sync off, and it never covers the vault.
 */
let syncRefusalDismissed = false;

function showSyncRefusal() {
  if (syncRefusalDismissed || !syncEnabled()) return;
  syncRefusal.hidden = false;
}

function clearSyncRefusal({ reset = false } = {}) {
  syncRefusal.hidden = true;
  if (reset) syncRefusalDismissed = false;
}

/**
 * Drop the invite question. A code opens one account and is spent doing it, so nothing about it
 * outlives the attempt it was typed for: turning Sync off or locking the vault ends the question.
 */
function forgetInvite() {
  state.invite = '';
  state.inviteNeeded = false;
}

/**
 * Give the code in the field to the creation route.
 *
 * `syncNow` reports its own failures and returns nothing, so the answer to "did this code open
 * the server" is the session it left behind: a refused code leaves the client signed out and the
 * refusal on the page, while an accepted one signs in before anything else can fail.
 */
async function submitInvite(code) {
  state.invite = code;
  await syncNow();
  /* A reconcile already in flight queued this one rather than running it, and the answer belongs
     to the attempt that actually ran. */
  while (syncBusy || syncQueued) {
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
  }
  return sync.signedIn;
}

/* The vault syncs after every change; the same unreachable server must not re-announce itself
   on each one. A successful sync clears this, so a later outage is news again. */
let lastSyncNotice = '';

/**
 * A stable comparison for "did this actually change". Merge order and array order are not
 * meaningful, so both are normalised before the strings are compared; otherwise every sync
 * would look like a change and push the same blob back.
 */
function fingerprint(document) {
  const bookmarks = [...document.bookmarks].sort((left, right) => left.id.localeCompare(right.id));
  const tombstones = [...document.tombstones].sort((left, right) => left.id.localeCompare(right.id));
  return JSON.stringify({
    schema: document.schema,
    prefs: document.prefs ?? {},
    bookmarks,
    tombstones,
    activity: document.activity ?? []
  });
}

function scheduleSync() {
  if (!syncEnabled()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncNow();
  }, 500);
}

/**
 * The one line that says what sync is doing.
 *
 * `retryAfter` is the server's own number when it asked to be left alone. It is kept on the
 * element rather than in the sentence because the person reading it does not need the count and
 * the next attempt does: anything that repaints this line without one has no wait to honour and
 * clears it.
 */
function setSyncStatus(label, { retryAfter = 0 } = {}) {
  syncLabel = label;
  if (retryAfter > 0) vaultStatus.dataset.retryAfter = String(retryAfter);
  else delete vaultStatus.dataset.retryAfter;
  updateStatusLine();
}

function applyPlan(payload) {
  capChars = Number.isInteger(payload?.capChars) ? payload.capChars : null;
  if (Number.isInteger(payload?.places)) placesCount = payload.places;
  /* The same answer carries the account's own dates, so Settings needs no second request. Only a
     proof of the phrase receives them, and this client has one by the time it reads them. */
  vaultCreatedAt = typeof payload?.createdAt === 'number' ? payload.createdAt : null;
  lastActivityAt = typeof payload?.lastSeenAt === 'number' ? payload.lastSeenAt : null;
}

/**
 * Where this vault is signed in, as far as the account itself knows. The server keeps one
 * session per sign-in; this reads their count and stamps, and nothing else about them.
 */
function placesDetail() {
  if (!syncEnabled()) return t('Off while Sync is off.');
  if (placesCount === null) return t('See where this account is signed in.');
  const noun = placesCount === 1 ? t('place is') : t('places are');
  return t("${placesCount} ${noun} signed in to this account. Tap to see them.", ['', ' ', ' signed in to this account. Tap to see them.'], [placesCount, noun]);
}

function placeName(client) {
  if (client === 'mobile') return t('Phone');
  if (client === 'desktop') return t('Computer');
  return t('Unknown device');
}

function whenTime(stamp) {
  if (!stamp) return t('unknown time');
  return formatDayTime(stamp);
}

function placesSummary(count) {
  return t("${count} ${count === 1 ? 'place is' : 'places are'} signed in to this account. Each signed in with the phrase; this list is account metadata — a session carries the sealed blob and nothing that opens it.", ['', ' ', ' signed in to this account. Each signed in with the phrase; this list is account metadata — a session carries the sealed blob and nothing that opens it.'], [count, count === 1 ? 'place is' : 'places are']);
}

/** One row of the place list, with the action that ends that sign-in and nothing else. */
function placeRow(session, { modal, refresh }) {
  const name = placeName(session.client);
  /* What the server could tell about the device, when it knew anything: the browser, the system and the country,
     never an address. A row written before this existed simply says less. */
  const hardware = [session.browser, session.os, session.country].filter(Boolean).join(' · ');
  const label = `${name}${session.current ? t(' · this device') : ''}`;
  const row = el('li', { class: 'places-row' }, [
    el('strong', { text: label }),
    el('span', {
      text:
        t("signed in ${whenTime(session.createdAt)} · last active ${whenTime(session.lastSeenAt)}", ["signed in "," · last active ",""], [whenTime(session.createdAt), whenTime(session.lastSeenAt)]) +
        (hardware === '' ? '' : ` · ${hardware}`)
    })
  ]);

  /* A place from before public ids existed has nothing to name it by, so it has no action. It
     still expires on its own. */
  if (!session.id) return row;

  const button = el('button', {
    class: 'button button-quiet places-signout',
    type: 'button',
    text: t('Sign out'),
    /* The row's own sentence names the place, so the button does too: "Sign out" alone would be
       heard without saying which of several. */
    'aria-label': t("Sign out ${label}", ['Sign out ', ''], [label])
  });
  button.addEventListener('click', () => {
    void revokePlace(session, { name, button, modal, refresh });
  });
  row.append(button);
  return row;
}

async function openPlaces() {
  if (!syncEnabled()) {
    announce(t('Sync is off, so this vault is not signed in anywhere.'));
    return;
  }

  let data;
  try {
    if (!sync.signedIn) {
      const session = await signIn();
      applyPlan(session);
    }
    data = await sync.sessions();
  } catch (error) {
    if (error?.code === 'UNAUTHORIZED') {
      sync.token = null;
      announce(t('The session expired. Try again.'));
      return;
    }
    if (error?.code === 'ACCOUNT_DELETED') {
      announce(deletedNotice().message, { duration: 8000 });
      return;
    }
    announce(t('Could not read the connected places.'));
    return;
  }

  const note = el('p', { class: 'modal-note' });
  const rows = el('ul', { class: 'places-list' });
  const modal = openModal({ title: t('Connected places'), body: [note, rows] });

  /* The list is painted from an answer, so the count, the rows and the "this device" mark always
     come from one reading of the server rather than from an edit made here. */
  const paint = (payload) => {
    placesCount = payload.count;
    note.textContent = placesSummary(payload.count);
    rows.replaceChildren(
      ...payload.sessions.map((session) => placeRow(session, { modal, refresh }))
    );
  };

  async function refresh() {
    try {
      paint(await sync.sessions());
    } catch {
      modal.close();
      announce(t('Could not read the connected places.'));
    }
  }

  paint(data);
}

async function revokePlace(session, { name, button, modal, refresh }) {
  button.disabled = true;
  let answer;
  try {
    answer = await sync.revokeSession(session.id);
  } catch (error) {
    const failure = describeSyncFailure(error);
    announce(failure.message, { duration: 6000 });
    button.disabled = false;
    return;
  }

  if (answer.current) {
    /* This place ended itself. There is no session left to use, so the page locks rather than
       pretending it can still sync: the account and its vault are untouched. */
    modal.close();
    await lockVault();
    announce(t('This place is signed out. Enter the phrase to sign in again.'), { duration: 8000 });
    return;
  }

  announce(t("Signed out ${name}.", ['Signed out ', '.'], [name]));
  await refresh();
}

/**
 * Delete the account: the server copy first, then everything this device holds.
 *
 * The modal asks for the phrase even when this device remembers the signing key, because a
 * remembered device is not a person saying yes. The typed word is the second guard: one control
 * for a destructive act is too easy to press. Neither value is stored, sent anywhere but to the
 * delete route, or put in the page's status line.
 */
function deleteAccountSheet({ keepLocal = false } = {}) {
  if (!state.accountId) {
    announce(t('There is no account open.'));
    return;
  }

  const phraseField = el('textarea', {
    id: 'delete-phrase',
    class: 'phrase-input',
    rows: '3',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: false,
    'aria-describedby': 'delete-phrase-hint'
  });

  const confirmField = el('input', {
    type: 'text',
    id: 'delete-confirm',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: false,
    'aria-describedby': 'delete-confirm-hint'
  });

  const errorLine = el('p', { class: 'form-error', role: 'alert' });
  errorLine.hidden = true;

  const deleteButton = el('button', {
    class: 'button button-danger',
    type: 'button',
    text: keepLocal ? t('Delete cloud copy') : t('Delete account'),
    disabled: true
  });

  const check = () => {
    deleteButton.disabled =
      phraseField.value.trim() === '' || confirmField.value.trim().toUpperCase() !== 'DELETE';
  };
  phraseField.addEventListener('input', check);
  confirmField.addEventListener('input', check);

  const showError = (message) => {
    errorLine.textContent = message;
    errorLine.hidden = message === '';
  };

  const modal = openModal({
    title: keepLocal ? t('Delete the cloud copy?') : t('Delete this account?'),
    body: [
      el('p', {
        text: t('This deletes the account and the sealed copy on the server: its bookmarks, its history, every place signed in to it, and its slot on the server. The slot goes back to the server’s count.')
      }),
      keepLocal
        ? el('p', {
            text: t('This device keeps its local vault, history, phrase and settings. Sync turns off.')
          })
        : el('p', {
            text: t('This device deletes its sealed vault, its local history, the remembered key and this page’s settings, turns sync off, and locks.')
          }),
      el('p', {
        text: t('Other devices keep their own local copies. They cannot sync again: each will say the account was deleted. Do not turn sync on there.')
      }),
      keepLocal
        ? el('p', {
            text: t('To sync this local vault again you need a fresh invite code. The same phrase can re-create the same account id only with that code.')
          })
        : el('p', {
            text: t('There is no recovery. A new account needs a new invite code.')
          }),
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: t('Your phrase') }),
        phraseField
      ]),
      el('p', {
        class: 'field-hint',
        id: 'delete-phrase-hint',
        text: t('Asked again for this action, even when this device remembers the key. It is not kept.')
      }),
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: t('Type DELETE to confirm') }),
        confirmField
      ]),
      el('p', {
        class: 'field-hint',
        id: 'delete-confirm-hint',
        text: t('The word DELETE, so this is not one tap away from an ordinary setting.')
      }),
      errorLine
    ],
    actions: [
      el('button', {
        class: 'button button-quiet',
        type: 'button',
        text: t('Cancel'),
        onclick: () => modal.close()
      }),
      deleteButton
    ],
    onClose: () => {
      /* A phrase must not outlive the dialog, whichever way it was closed. */
      clearPhraseField(phraseField);
      clearPhraseField(confirmField);
    }
  });

  deleteButton.addEventListener('click', async () => {
    showError('');
    const phrase = phraseField.value;
    clearPhraseField(phraseField);
    clearPhraseField(confirmField);
    check();

    const problem = phraseProblem(phrase);
    if (problem) {
      showError(problem);
      phraseField.focus();
      return;
    }

    deleteButton.disabled = true;
    deleteButton.textContent = keepLocal ? t('Deleting cloud copy…') : t('Deleting…');

    try {
      /* The vault in hand was sealed at `state.iterations`; deriving at the build's default would report a correct
         phrase as wrong for every vault created at the floor. */
      const derived = await deriveAccount(phrase, { iterations: state.iterations, kdf: state.kdf });
      if (derived.accountId !== state.accountId) {
        showError(t('That phrase does not open this account.'));
        phraseField.focus();
        return;
      }

      /* The account is deleted under the name the server knows it by, and it is signed with the
         credential that name takes: the Ed25519 key for an id a public key committed to, the
         secret for the id the phrase itself hashed to. */
      const name = await liveAccountName(derived);
      const credential = committedName(name) ? derived.proofKey : derived.authSecret;
      await sync.deleteAccount(name, credential);
      modal.close();
      if (keepLocal) {
        await detachVaultFromServer(t('The cloud copy is gone. This vault stays on this device; sync is off.'));
      } else {
        await forgetDeletedVault(t('This account was deleted. Nothing is left on this device, and sync is off.'));
      }
    } catch (error) {
      if (error?.code === 'ACCOUNT_DELETED') {
        modal.close();
        if (keepLocal) {
          await detachVaultFromServer(t('There was no server copy. This vault stays on this device; sync is off.'));
        } else {
          await forgetDeletedVault(
            t('This account was already deleted. Nothing is left on this device, and sync is off.')
          );
        }
        return;
      }
      if (error?.code === 'NO_ACCOUNT') {
        modal.close();
        if (keepLocal) {
          await detachVaultFromServer(t('There was no server copy. This vault stays on this device; sync is off.'));
        } else {
          await forgetDeletedVault(t('There was no server copy. This device has been cleared.'));
        }
        return;
      }
      /* The phrase was wrong, the server asked to wait, or the network is gone: the dialog stays
         open with the sentence, so the attempt can be repeated without losing the decision. */
      showError(describeSyncFailure(error).message);
      phraseField.focus();
    } finally {
      if (document.body.contains(deleteButton)) {
        deleteButton.disabled = false;
        deleteButton.textContent = keepLocal ? t('Delete cloud copy') : t('Delete account');
        check();
      }
    }
  });
}

/**
 * The server copy is gone, but this device's vault is not. Remember that only this device may
 * re-create the same id with a fresh code, turn sync off, and leave the list untouched.
 */
async function detachVaultFromServer(message) {
  clearTimeout(syncTimer);
  rememberDetached();
  setPrefs({ sync: false });
  sync.token = null;
  sync.accountId = null;
  forgetInvite();
  clearSyncRefusal({ reset: true });
  setSyncStatus('');
  lastSyncedAt = 0;
  placesCount = null;
  lastSyncNotice = '';
  try {
    await saveNow({ push: false });
  } catch {
    /* The local vault was already saved before the deletion; this only persists the switch. */
  }
  render();
  if (settingsOpen()) repaintSettings();
  announce(message, { duration: 8000 });
}

/**
 * Run a vault as if it had signed out, the way a lock does, plus the wipe a deletion needs.
 *
 * The state goes first, before the first await: an edit that is already sealing checks
 * `state.key`, and must not write one more snapshot on its way out. `store.clear()` removes the
 * sealed document, its history and the remembered key in one pass. The device picture store shares
 * that database and goes with it. The page's own settings are removed too, including the key names
 * earlier versions kept icon maps under, so "nothing is left" covers a device that has not been
 * opened since an earlier version.
 */
async function forgetDeletedVault(message) {
  clearTimeout(syncTimer);
  /* The deletion is the last moment this installation can say it is gone. It is a private event
     and is sent before the local state disappears, then the choice and install id go with it. */
  if (usageTier() === 'basic' || usageTier() === 'detail') {
    /* Fire and forget: the local deletion must not wait on a network request. */
    void optOutUsage({
      app: runningVersion || 'unknown',
      kdf: state.kdf,
      count: state.document?.bookmarks?.length ?? 0,
      sync: syncEnabled()
    });
  }
  state.accountId = null;
  state.serverId = null;
  state.proofKey = null;
  state.proofKeyText = null;
  state.authKey = null;
  forgetInvite();
  state.key = null;
  state.version = 0;
  state.remoteVersion = 0;
  state.sealed = null;
  state.document = null;
  state.lastDeleted = null;
  saveStamp = '';
  syncLabel = '';
  lastSyncedAt = 0;
  placesCount = null;
  vaultCreatedAt = null;
  lastActivityAt = null;
  /* Nothing may use the dead session, and no tab may think sync is still on. */
  sync.token = null;
  sync.accountId = null;
  list.replaceChildren();
  clearStatus();

  try {
    await store.clear();
  } catch {
    /* The server copy is gone; a storage refusal leaves the seal behind, not the account. */
  }
  clearDeviceStorage();
  deviceEpoch += 1;
  /* The pictures are this device's, kept in memory beside the sealed list. Clearing the store removes them from disk;
     the module-level copy would otherwise ride into the next vault, which put the deleted vault's addresses back on
     screen under a different phrase. */
  localIcons = { icons: {}, collected: {}, tries: {} };

  /* Another tab still holds the key and would write the vault back to this device. */
  lockSignal.broadcast();

  showLock(message, { hasVault: false });
  /* The generic empty-device note offers to load a synced copy; there is none to load. */
  deviceNote.textContent =
    t('No vault on this device. The deleted account cannot be reopened here; a new vault starts a new account.');
  deviceNote.hidden = false;
  announce(message, { duration: 8000 });
}

function planLabel() {
  return syncEnabled() ? t('sync on') : t('sync off');
}

function markSyncing({ background = false } = {}) {
  if (!syncEnabled()) return;
  if (syncIndicator) {
    syncIndicator.dataset.busy = 'true';
    syncIndicator.setAttribute('aria-busy', 'true');
  }
  /* A background poll keeps the last settled sentence; the pulsing cloud is the cue, not a line
     that rewrites itself every ten seconds. A change made here still says Syncing… at once. */
  if (!background) setSyncStatus(t('Syncing…'));
}

function clearSyncing() {
  if (!syncIndicator) return;
  delete syncIndicator.dataset.busy;
  syncIndicator.removeAttribute('aria-busy');
}

function markSynced() {
  lastSyncedAt = Date.now();
  lastSyncNotice = '';
  clearSyncing();
  const at = formatClock(lastSyncedAt);
  setSyncStatus(t("Synced ${at}", ["Synced ",""], [at]));
  /* Background polls settle every ten seconds; only the first success after an attempt or a
     failure is worth counting. */
  if (syncOutcomePending || lastSyncFailKind) {
    syncOutcomePending = false;
    lastSyncFailKind = '';
    lastSyncEventAt = lastSyncedAt;
    track('bm:sync', 'ok');
  }
}

function handleSyncError(error) {
  clearSyncing();
  /* A failed attempt can land after Sync was turned off; nothing about it should repaint then. */
  if (!syncEnabled()) return;

  const failure = describeSyncFailure(error);

  /* The kind is bounded by describeSyncFailure, never the server's message, and it is emitted at
     most once a minute so an offline poll cannot spend the page's event budget. */
  const now = Date.now();
  if (failure.kind !== lastSyncFailKind && now - lastSyncEventAt > 60_000) {
    lastSyncFailKind = failure.kind;
    lastSyncEventAt = now;
    syncOutcomePending = false;
    track('bm:sync', `fail:${failure.kind}`);
  }

  /* A throttle names its wait; a conflict is transient. Hold the next attempt for that long, with
     a little jitter so several open profiles do not retry in lockstep. */
  const wait =
    failure.kind === 'throttled'
      ? Math.max(1, failure.retryAfter || 60)
      : failure.kind === 'conflict'
        ? 10
        : 0;
  if (wait > 0) {
    syncHoldUntil = Date.now() + wait * 1000 + Math.floor(Math.random() * 1000);
  }

  if (failure.kind === 'cap') {
    setSyncStatus(failure.label);
    showSyncRefusal();
    return;
  }
  /* This branch can hold the vault key without the phrase, so creating the account needs it. */
  if (error?.code === 'NEED_PHRASE') {
    setSyncStatus(t('Phrase needed to create the account'));
    return;
  }
  /* A server that will not create an account without a code is asking a question, and the sheet
     has the field for it: `describeSyncFailure` maps INVITE_REQUIRED, INVITE_USED and
     INVITE_EXPIRED to this kind. The code that was just refused is dropped — it is spent or
     wrong, and the next sync would otherwise send it again. */
  if (failure.kind === 'invite') {
    const first = !state.inviteNeeded;
    state.inviteNeeded = true;
    state.invite = '';
    setSyncStatus(failure.label);
    announce(failure.message, { duration: 8000 });
    /* The question is asked on the page, not left as a sentence pointing at a control the person
       cannot see: the sheet opens at the section that answers it, with the keyboard on the field.
       A refusal of a code already typed needs no redraw and keeps the field it was typed in. */
    /* The sheet is never closed and reopened for this: a repaint while the person is looking at the
       field is what made the settings vanish for a moment and come back asking the same question. It
       opens once, if it is not open already, and after that only the focus and the sentence move. */
    if (!settingsOpen()) openSettings();
    requestAnimationFrame(() => document.getElementById('invite-code')?.focus());
    return;
  }
  if (failure.kind === 'unauthorized') {
    sync.token = null;
    setSyncStatus(failure.label);
    return;
  }
  if (failure.kind === 'locked' || failure.kind === 'conflict') {
    setSyncStatus(failure.label);
    return;
  }
  /* A full server copy is said once with its numbers: the refusal names the limit, and the local vault is untouched.
     Repeating it on every sync would be a sentence a person cannot act on any faster. */
  if (failure.kind === 'quota') {
    setSyncStatus(failure.label);
    if (failure.message !== lastSyncNotice) {
      lastSyncNotice = failure.message;
      announce(failure.message, { duration: 12000 });
    }
    return;
  }

  /* A deleted account, or one the operator ended, is not a passing failure: say it once, at length, and stop there.
     Both answer 410 and both leave the local vault where it is. */
  if (failure.kind === 'deleted' || failure.kind === 'removed') {
    sync.token = null;
    setSyncStatus(failure.label);
    if (failure.message !== lastSyncNotice) {
      lastSyncNotice = failure.message;
      announce(failure.message, { duration: 10000 });
    }
    return;
  }

  setSyncStatus(failure.label, { retryAfter: failure.retryAfter ?? 0 });

  /* A local-first vault retries on its own, so the same quiet failure is announced once. */
  if (failure.message !== lastSyncNotice) {
    lastSyncNotice = failure.message;
    announce(failure.message, {
      duration:
        failure.kind === 'size' || failure.kind === 'unreadable' || failure.kind === 'disabled'
          ? 8000
          : 6000
    });
  }
}

/**
 * What signs a login proof for an id a phrase hashed to: the non-extractable HMAC key the phrase
 * derives. The base64url text behind it is the same bytes, so it signs the same proof
 * (`crypto.test.mjs` pins that), and unlike the text it cannot be read out of the page.
 *
 * `null` means this session holds no credential at all: a record kept from before the key
 * existed. The routes that need one ask for the phrase rather than guessing.
 */
function authMaterial() {
  return state.authKey;
}

/* The server's name for an account is 64 lowercase hex characters, and the phrase's own id is 22
   base64url ones. The length is the whole of the rule, and it is the same rule the server applies
   when it refuses a creation. */
const COMMITTED_ACCOUNT_ID = /^[0-9a-f]{64}$/;

/** Whether a name is an id a public key committed to, rather than the id a phrase hashed to. */
/**
 * The name the server knows this account by.
 *
 * A phrase has an id of its own, and an account created with a signing key is known by the name that key commits to.
 * A grant, a deletion or a question about an account is asked with the second one; the first is only the name used on
 * a device that has never committed to a key.
 */
function serverAccountName() {
  return committedName(state.serverId) ? state.serverId : state.accountId;
}

function committedName(accountId) {
  return typeof accountId === 'string' && COMMITTED_ACCOUNT_ID.test(accountId);
}

/**
 * The credential a name is proved with.
 *
 * The shape of the name decides it: 64 hex characters is an id a public key committed to, so only
 * the phrase's Ed25519 key can sign for it; 22 characters is the id the phrase itself hashed to,
 * so the HMAC key the phrase derives signs. Every call site asks this rather than testing the
 * shape itself, because a credential of the wrong kind is a sign-in that cannot work.
 */
function credentialFor(accountId) {
  return committedName(accountId) ? state.proofKey : authMaterial();
}

/**
 * Sign in to this device's account, under whichever name the server knows it by.
 *
 * A vault created since ids committed to a key lives under `serverId`; one created before lives
 * under the phrase's own `accountId`. Asking for the committed name first and falling back when
 * the server says there is no such account is what lets both kinds sign in from the same page
 * without either being told it does not exist. `login` keeps the name it was given, so every later
 * route — pull, push, places, delete — is addressed with the one that answered.
 */
async function signIn() {
  const name = committedName(state.serverId) ? state.serverId : state.accountId;
  try {
    return await sync.login(name, credentialFor(name));
  } catch (error) {
    if (error?.code !== 'NO_ACCOUNT' || name === state.accountId) throw error;
    return sync.login(state.accountId, authMaterial());
  }
}

/**
 * The name the server knows this vault by, for a route that has to address it without a session.
 *
 * An open session already knows the answer. Otherwise the committed name is asked about first —
 * it is what this build creates — and the phrase's own id second, because either kind of vault may
 * be there. Neither existing is not an error here: the route the caller is about to use answers
 * `no_account`, which it already reads.
 */
async function liveAccountName(derived) {
  if (sync.signedIn && typeof sync.accountId === 'string') return sync.accountId;
  try {
    if (await sync.accountExists(derived.serverId)) return derived.serverId;
  } catch (error) {
    /* A deleted or switched-off account is an answer about the account, not a failure of the
       question, so the caller gets it. Anything else — offline, throttled — leaves the phrase's
       own id as the name to try, which is the name this route used before either was asked. */
    if (error?.code === 'ACCOUNT_DELETED' || error?.code === 'ACCOUNT_DISABLED') throw error;
  }
  return derived.accountId;
}

/**
 * Whether a blob sealed before the version was bound may still be opened.
 *
 * This device answers yes while its own copy is in the old shape: once it has written a bound
 * blob, the vault has moved, and a server that later serves an unmarked ciphertext is serving
 * something older than what this device already has.
 *
 * It also answers yes while the device holds nothing at all. An empty vault is a placeholder
 * written seconds ago, not data a rollback could lose, and a device that has just accepted a
 * phrase is the one that has to be able to open a server copy sealed before the binding — the
 * alternative is a person whose old vault exists on the server and cannot be opened anywhere.
 */
function legacyBlobAllowed() {
  return state.sealed?.at === undefined || holdsNothing();
}

/** True while this device's own copy is the empty document a new phrase starts with. */
function holdsNothing() {
  const document = state.document;
  return !document || ((document.bookmarks?.length ?? 0) === 0 && (document.tombstones?.length ?? 0) === 0);
}

/** The number a device's own copy was sealed at, falling back to its stored version. */
function localSealVersion(stored) {
  return Number.isInteger(stored?.sealed?.at) ? stored.sealed.at : stored.version;
}

/**
 * The blob to send at `baseVersion`: it must be sealed at the number it is about to occupy on
 * the server, since that number is part of its associated data. A local save made at a guess
 * that has since moved — an offline edit, another device ahead — is re-sealed here instead of
 * being sent bound to a version the server will not give it.
 */
async function sealedForPush(baseVersion) {
  /* The same whole-document trim as a save: a vault that grew enough to need the log's room
     must not be pushed with a log that no longer fits. A stale sealed copy is dropped here so
     the re-seal below sees the trimmed document. */
  const fitted = fitDocument(state.document);
  if (fitted !== state.document) {
    state.document = fitted;
    state.sealed = null;
  }

  const wanted = baseVersion + 1;
  if (state.sealed?.at === wanted) return state.sealed;

  /* A push seals the list too: the same document a save seals, not the one on screen. */
  const sealed = await sealVault(state.key, documentForSeal(state.document), state.accountId, wanted);
  /* The count and the derivation ride on the box here as they do in a save: this copy is what the next sealed backup
     exports, and a file that names neither cannot be opened on a device that has never seen the vault. */
  sealed.iterations = state.iterations;
  sealed.kdf = state.kdf === 'argon2id' ? 'argon2id' : 'pbkdf2';
  state.version += 1;
  await store.save(state.accountId, sealed, state.version, { iterations: state.iterations, kdf: state.kdf });
  state.sealed = sealed;
  return sealed;
}

/**
 * One reconcile: sign in if needed, read the server's blob, merge it into this device, then
 * push if this device knows something the server does not. A conflict is merged and retried
 * once; a second conflict means two devices are writing faster than one can settle.
 */
async function syncNow({ background = false } = {}) {
  if (!syncEnabled() || !state.key || !authMaterial()) return;
  /* A throttle or a conflict named a wait. Polling through it spends the next attempt on the same
     refusal; the tick that lands after the hold is the one that moves. */
  if (Date.now() < syncHoldUntil) return;
  /* A sweep edits the in-memory list and the device picture store. A merge landing in the middle
     would decide from a half-filled list; the next poll after the sweep catches up instead. */
  if (iconsBusy) return;
  /* Creation was refused for want of a code, and the field that answers it is on the page. A
     background sync would ask the same question and be refused the same way, so it waits for the
     code instead of spending the server's attempts on it. */
  if (state.inviteNeeded && state.invite === '') return;
  if (syncBusy) {
    syncQueued = true;
    return;
  }

  syncBusy = true;
  markSyncing({ background });
  try {
    let absorbed = false;
    let retried = false;

    for (;;) {
      try {
        absorbed = await reconcile();
        break;
      } catch (error) {
        /* A token that died between two requests is not a dead end: the client has already
           dropped it, and signing in again is what tells a deleted account (410) from an
           expired session. One retry, then the error is reported. */
        if (error?.code === 'UNAUTHORIZED' && !retried) {
          retried = true;
          continue;
        }
        throw error;
      }
    }

    markSynced();
    /* The wait is over: the next tick is allowed. */
    syncHoldUntil = 0;
    await syncVisits();
    if (absorbed) announce(t('Updated from another device.'));
  } catch (error) {
    handleSyncError(error);
  } finally {
    clearSyncing();
    syncBusy = false;
    if (syncQueued) {
      syncQueued = false;
      syncNow();
    }
  }
}

/* Another device is not going to call this page. Reading on a slow tick while the tab is visible
   is what makes a count changed on a phone appear on the laptop without a reload or a click; the
   focus and visibility handlers below make the same read the moment a person comes back. */
const SYNC_POLL_MS = 10_000;

setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  if (!syncEnabled() || !state.key || syncBusy || syncQueued) return;
  void syncNow({ background: true });
}, SYNC_POLL_MS);

/** The one pass over the server: sign in if needed, read, merge, push. */
async function reconcile() {
  let absorbed = false;

  if (!sync.signedIn) {
    setSyncStatus(t('Signing in…'));
    let session;

    try {
      session = await signIn();
    } catch (error) {
      /* A detached local vault is intentionally re-created under the same id with a fresh code.
         Any other device still reads the tombstone as a deleted account and stops. */
      const reCreating = error.code === 'ACCOUNT_DELETED' && detachedHere();
      if (error.code !== 'NO_ACCOUNT' && !reCreating) throw error;

      /* First sync on a new phrase: the account is created from the same key the login would have
         used, so there is nothing to provision and no token to hold. A remembered device holds the
         signing key but not its public half, so it cannot describe the creation without the phrase
         once. The code, when the server wants one, is the third argument and is empty until a
         refusal asks for it. */
      setSyncStatus(t('Creating the account…'));
      /* The creation is described by the committed name and the public half of the signing key,
         which are the two things a request sends. A session without them — one reopened from a
         remembered record — is exactly the case the phrase answers, and nothing about the account's
         base64url secret is consulted to decide it. */
      if (!committedName(state.serverId) || !state.proofKey || typeof state.proofKeyText !== 'string') {
        throw new SyncError('NEED_PHRASE', t('This device needs the phrase once to create the account.'));
      }
      await sync.register(
        state.serverId,
        { proofKey: state.proofKey, proofKeyText: state.proofKeyText, proofAlg: state.proofAlg },
        state.invite
      );
      /* The server holds the public half now and the session is the only other thing a creation
         leaves behind. The public text is kept until that session exists: a registration that
         succeeded and a sign-in that failed on the network is answered by signing in again, and a
         retried creation has to describe the same one. */
      session = await sync.login(state.serverId, state.proofKey);
      state.proofKeyText = null;
      forgetDetached();
      /* The creation is done, so the code has no further use: it was spent on this account. */
      forgetInvite();
    }

    applyPlan(session);
  }

  const remote = await sync.pull();

  if (remote) {
    state.remoteVersion = remote.version;
    let remoteDocument;
    try {
      remoteDocument = await openVault(state.key, remote, state.accountId, remote.version, {
        allowLegacy: legacyBlobAllowed()
      });
    } catch {
      /* The bytes arrived and this page could not open them. That is not a lost connection, and
         the difference is the whole of why this error exists. */
      throw new SyncError(
        'REMOTE_UNREADABLE',
        t('The copy on the server could not be opened with this phrase.')
      );
    }
    /* A copy from another device is a document like any other: it is read through the URL rule
       before it is merged, so a refused record cannot ride a merge into the list. */
    const remoteOlder = legacyMigrationReport(remoteDocument, []);
    const { document: safeRemote, dropped } = await readDocument(remoteDocument);
    remoteDocument = safeRemote;
    if (dropped > 0) announce(droppedSentence(dropped));
    if (remoteOlder.bookmarks > 0) noticeOlderCopy(remoteOlder);

    const merged = mergeDocuments(state.document, remoteDocument, Date.now, {
      device: deviceId()
    }).document;
    /* The server copy has no pictures. Put this device's own cache back before comparing or
       drawing, otherwise a newer remote record with `icon: null` would erase it. */
    const withIcons = applyIcons(merged, deviceIcons());
    /* Compare only what the seal carries. Pictures and the local activity log are device state;
       including either made every poll look like a change and pushed the same blob back. */
    const content = fingerprint(documentForSeal(withIcons));

    if (content !== fingerprint(documentForSeal(state.document))) {
      state.document = withIcons;
      absorbed = true;
      /* The merge may have carried a newer sort or view from the other device; the controls
         have to show it before the list is built, or they show the state they replaced. */
      applyPrefs();
      render();
      /* The collector preferences travel in the vault, so a device loading another device's copy has to hand
         them to its own extension: without this the page read "Collection: on" while the extension stayed off. */
      pushCollectorPolicy();
      await saveNow({ push: false });
    }
    /* When the server copy carried old-format counts it was cleaned in memory only: the server still holds the old
       bytes, so the cleaned document has to be pushed even if it matches what this device already has. */
    if (remoteOlder.bookmarks === 0 && content === fingerprint(documentForSeal(remoteDocument))) return absorbed;
  } else {
    state.remoteVersion = 0;
  }

  let result = await sync.push(state.remoteVersion, await sealedForPush(state.remoteVersion));

  if (result.conflict) {
    state.remoteVersion = result.currentVersion;
    if (result.current) {
      let conflictDocument;
      try {
        conflictDocument = await openVault(
          state.key,
          result.current,
          state.accountId,
          result.current.version,
          { allowLegacy: legacyBlobAllowed() }
        );
      } catch {
        throw new SyncError(
          'REMOTE_UNREADABLE',
          t('The copy on the server could not be opened with this phrase.')
        );
      }
      /* The copy that won the conflict is read through the same rule; a conflict is not a reason
         to trust one document more than the other. */
      const conflictOlder = legacyMigrationReport(conflictDocument, []);
      const { document: safeConflict, dropped } = await readDocument(conflictDocument);
      conflictDocument = safeConflict;
      if (dropped > 0) announce(droppedSentence(dropped));
      if (conflictOlder.bookmarks > 0) noticeOlderCopy(conflictOlder);

      const merged = mergeDocuments(state.document, conflictDocument, Date.now, {
        device: deviceId()
      }).document;
      const mergedWithIcons = applyIcons(merged, deviceIcons());
      /* A conflict the local copy adds nothing to is not a reason to write a version: the server
         already holds everything this device has. Pushing anyway turned one 409 into a write every
         ten seconds across the open profiles, each write conflicting the next. */
      const localOnly =
        conflictOlder.bookmarks > 0 ||
        fingerprint(documentForSeal(mergedWithIcons)) !==
          fingerprint(documentForSeal(conflictDocument));
      state.document = mergedWithIcons;
      absorbed = true;
      applyPrefs();
      render();
      pushCollectorPolicy();
      await saveNow({ push: false });
      if (!localOnly) return absorbed;
    }
    result = await sync.push(state.remoteVersion, await sealedForPush(state.remoteVersion));
    if (result.conflict) {
      throw new SyncError('CONFLICT', t('Another device is changing the vault.'));
    }
  }

  state.remoteVersion = result.version;
  return absorbed;
}

/* ------------------------------------------------------------------ screens */

/**
 * The add form is an action, not furniture: it is closed until it is needed, and it closes
 * again once a bookmark is in. `focus` is off when the caller is about to move focus itself.
 */
/** Empty the Add form so a cancelled or finished attempt never seeds the next one. */
function clearAddForm() {
  addUrl.value = '';
  addName.value = '';
  addCategoryCombo.set('');
  addUrl.removeAttribute('aria-invalid');
  addUrl.classList.remove('invalid');
  nameTouched = false;
}

function setAddForm(open, { focus = true } = {}) {
  addForm.hidden = !open;
  addToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  /* While the form is open the toolbar button is the way out, not a second Add. */
  addToggle.querySelector('.button-label').textContent = open ? t('Close') : t('Add');
  addToggle.setAttribute('aria-label', open ? t('Close the add form') : t('Add a bookmark'));
  document.body.classList.toggle('adding', open);
  if (open) addCategoryCombo.set(addCategoryPreset());
  else {
    clearAddForm();
    addCategoryCombo.close();
  }
  if (!focus) return;
  (open ? addUrl : addToggle).focus();
}

/** A grouped section's own Add action: the same form, preselected to that section's category. */
function openAddForCategory(label = '') {
  setAddForm(true);
  addCategoryCombo.set(normaliseCategory(label));
  addUrl.focus();
}

function showLockError(message) {
  lockError.textContent = message;
  lockError.hidden = !message;
}

/** Draw the phrase form over the first-run welcome: the door for "I have a phrase", and the
    screen a chosen backup is restored from. */
function openPhraseForm() {
  lockWelcome.hidden = true;
  lockForm.hidden = false;
  phraseInput.focus();
}

/**
 * The lock screen for two different situations: a device that holds a vault and is locked, and a
 * device that holds nothing and is being asked for a phrase that belongs to a server copy. The
 * screen is the same; the sentence under the field is not.
 */
function showLock(message = '', { hasVault = null } = {}) {
  if (typeof closeInsights === 'function') closeInsights();
  appView.hidden = true;
  settingsPageOpen = false;
  settingsView.hidden = true;
  settingsBody.replaceChildren();
  lockView.hidden = false;
  /* A first run is not a locked vault. A device with nothing on it gets a way in — create, or open what you already
     have — instead of a phrase box under a warning about losing the phrase. A device that holds a vault gets the
     unlock form, and no offer to create a second one, which this browser cannot hold. */
  if (hasVault === false) {
    lockWelcome.hidden = false;
    lockForm.hidden = true;
    newVaultButton.hidden = true;
    forgetRow.hidden = true;
    deviceNote.hidden = true;
    showLockError('');
    welcomeCreate.focus();
    return;
  }

  lockWelcome.hidden = true;
  lockForm.hidden = false;
  if (hasVault === true) {
    newVaultButton.hidden = true;
    forgetRow.hidden = false;
    deviceNote.textContent = t('This device holds a vault. Enter its phrase to open it.');
    deviceNote.hidden = false;
  } else {
    newVaultButton.hidden = false;
    forgetRow.hidden = true;
    deviceNote.hidden = true;
  }
  showLockError(message);
  phraseInput.focus();
}

function enter({
  accountId,
  serverId = null,
  proofKey = null,
  proofKeyText = null,
  proofAlg = null,
  authKey = null,
  key,
  iterations = PBKDF2_ITERATIONS,
  kdf = 'pbkdf2',
  version,
  sealed,
  document: vaultDocument,
  deferSync = false
}) {
  state.accountId = accountId;
  /* The name the server knows the account by, and the key that signs for it. A device restored
     from a record written before ids committed to a key has neither, and the phrase's own id is
     what every route uses then. */
  state.serverId = serverId;
  state.proofKey = proofKey;
  state.proofKeyText = proofKeyText;
  state.proofAlg = proofAlg;
  state.authKey = authKey ?? null;
  state.iterations = workFactorOf(iterations);
  state.kdf = kdf === 'argon2id' ? 'argon2id' : 'pbkdf2';
  state.key = key;
  state.version = version;
  state.sealed = sealed;
  /* The two icon maps used to sit on this device in the clear, under their own localStorage keys.
     Both live inside the document now, so the old keys are deleted here — as soon as a vault is
     open and the document is in hand — and their contents are not copied across first: a clear
     map carried into the seal would keep the leak alive on every profile copied before this ran.
     Nothing waits on the sweep, and a storage refusal is simply tried again next unlock. */
  forgetLegacyIconMaps();
  const { document: safeDocument, dropped } = sanitizeDocument(vaultDocument);
  /* The sealed list carries no pictures; the device's own store does. `applyIcons` merges them, so a vault written by an
     older build (which still carried them) shows exactly the same thing. */
  const withIcons = applyIcons(safeDocument, localIcons);
  state.document = fitDocument(withIcons);
  /* First unlock of a vault that still carries pictures: they move to this device on the next save. */
  void rememberLocalIcons();

  staleWrite = false;
  lockView.hidden = true;
  appView.hidden = false;
  showLockError('');

  /* A restored or reloaded page that was left on settings opens on settings again, now that the key is in hand. */
  if (settingsRouteOpen()) openSettings();

  applyPrefs();
  cancelSearchClear();
  searchInput.value = '';

  render();
  /* The browser's own allowance decides whether private windows count, so it is asked before the policy goes out. */
  void loadIncognitoState();
  /* The policy reaches the extension on the first paint, not on the first change: the default rules are part of it, and
     a vault opened today should count github and youtube the way the list is already drawing them. */
  pushCollectorPolicy();

  /* The add form is an action, not furniture: it opens when it is asked for. An empty vault used
     to open it on every entry, which is why it appeared after a vault was loaded from the
     server. */
  setAddForm(false);
  if (window.matchMedia?.('(pointer: fine)').matches && safeDocument.bookmarks.length > 0) {
    searchInput.focus();
  }

  /* The vault is the only writer of the capture policy, so it states it on every unlock: an extension that was
     reinstalled, reloaded or updated starts from the defaults and has to be told what this vault decided. */
  pushCollectorPolicy();
  void loadCollected();
  maybeCollectorSetup();

  if (!deferSync && syncEnabled()) syncNow();
  if (runningVersion === '') loadVersion();

  /* The caller says what it was doing; the count of entries the URL rule refused travels back
     with it, so a drop is reported instead of silently changing the size of the vault. */
  return dropped;
}


/* ------------------------------------------------------- setting up collection */

/**
 * The extension opens this page the first time it is installed, and the page asks here, once.
 *
 * That question is worth asking because the extension holds addresses for a vault it cannot see: "which vault, and
 * does anything leave this device" is the whole of the consent, and the answer is the one thing a person should be
 * told before a counter starts. Nothing is collected until the first button is pressed — the extension's own default
 * is off, and the vault is the only thing that ever turns it on.
 */
let collectorSetupPending = false;

/** Take `?collector=installed` off the address bar at once: a reload is a page load, and must not ask twice. */
function takeCollectorSetupLink() {
  const url = new URL(location.href);
  if (!url.searchParams.has('collector')) return;

  track('bm:handoff', 'opened');
  collectorSetupPending = true;
  url.searchParams.delete('collector');
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

/** Called once a vault is open, because there is no point asking about a vault that is not there yet. */
function maybeCollectorSetup() {
  if (!collectorSetupPending || !state.document) return;
  collectorSetupPending = false;
  void startCollectionOnboarding();
}

/**
 * The one collection question, asked once the vault exists: bring in this browser's history, then say what a
 * future page should do. Private windows are the browser's own setting — the page offers no toggle for them.
 */
async function startCollectionOnboarding() {
  if (!state.document) return;

  await loadCollected();

  if (!collectorPresent) {
    const modal = openModal({
      title: t('Set up collection'),
      body: [
        el('p', {
          text: t('The companion extension “Bookmarks — collected links” keeps one row per visit: the address of the page and the moment it opened. It stays on this device.')
        }),
        el('p', {
          text: t('Private windows are counted only if you allow the extension in private windows in the browser’s own extensions page.')
        }),
        collectorOutdated
          ? el('p', {}, [
              `${t('The extension in this browser is older than this page — update it from the releases page, then reload.')} `,
              el('a', {
                href: '/docs/releases',
                target: '_blank',
                rel: 'noopener',
                text: t('Open the releases page')
              })
            ])
          : el('p', {}, [
              el('a', {
                href: '/docs/releases',
                target: '_blank',
                rel: 'noopener',
                text: t('Install steps for Chrome, Brave and Firefox')
              })
            ])
      ],
      actions: [
        el('button', {
          class: 'button button-quiet',
          type: 'button',
          text: t('Skip for now'),
          onclick: () => {
            track('bm:handoff', 'declined');
            modal.close();
          }
        }),
        el('button', {
          class: 'button button-primary',
          type: 'button',
          text: t('Check again'),
          onclick: () => {
            modal.close();
            void startCollectionOnboarding();
          }
        })
      ]
    });
    return;
  }

  const historyModal = openModal({
    title: t('Bring in this browser’s history?'),
    body: [
      el('p', {
        text: t('Every page in this browser’s history has an address and a time. Bringing them in keeps one row per visit with its moment, with no limit — the same rows a page you open from now on will make.')
      }),
      el('p', { text: t('The extension asks for the history permission on its own page, once.') })
    ],
    actions: [
      el('button', {
        class: 'button button-quiet',
        type: 'button',
        text: t('Not now'),
        onclick: () => {
          historyModal.close();
          askAboutAutoAdd();
        }
      }),
      el('button', {
        class: 'button button-primary',
        type: 'button',
        text: t('Bring in history'),
        onclick: () => {
          historyModal.close();
          void (async () => {
            await importProfileHistory();
            askAboutAutoAdd();
          })();
        }
      })
    ]
  });
}

/** Whether a new visit is saved straight into the vault while it is open, or waits in this browser. */
function askAboutAutoAdd() {
  const modal = openModal({
    title: t('Save future visits in this vault?'),
    body: [
      el('p', {
        text: t('While this vault is open and unlocked, each new page you open can be saved here straight away with its time. With automatic add off, new visits stay in this browser until you add them.')
      })
    ],
    actions: [
      el('button', {
        class: 'button button-quiet',
        type: 'button',
        text: t('Not now'),
        onclick: () => {
          track('bm:handoff', 'declined');
          modal.close();
        }
      }),
      el('button', {
        class: 'button button-quiet',
        type: 'button',
        text: t('Collect, keep in the browser only'),
        onclick: () => {
          setCollectorPrefs({ enabled: true, autoAdd: false });
          modal.close();
          announce(t('Collection is on. Visits stay in this browser until you add them.'));
        }
      }),
      el('button', {
        class: 'button button-primary',
        type: 'button',
        text: t('Collect and add to the vault'),
        onclick: () => {
          setCollectorPrefs({ enabled: true, autoAdd: true });
          modal.close();
          announce(t('Collection is on. Each new visit is saved in this vault.'));
        }
      })
    ]
  });
}

async function tryRemembered() {
  let remembered;
  try {
    remembered = await store.readRemembered();
  } catch {
    return showLock('', { hasVault: false });
  }
  if (!remembered) {
    /* No remembered key does not mean no vault: the record may have expired, or the box was
       never ticked. The sentence under the field says which, so the phrase is not a surprise. */
    const onDevice = await store.hasVault().catch(() => false);
    return showLock('', { hasVault: onDevice });
  }

  /* The lock screen is already on screen, so the picture store only has to finish before the
     vault is drawn. A first run or a locked vault never waits for it. */
  await iconsReady;

  try {
    const key = remembered.key;
    const stored = await store.load(remembered.accountId);
    if (!stored.sealed) throw new Error(t('the remembered key has no vault'));

    const opened = await openVault(
      key,
      stored.sealed,
      remembered.accountId,
      localSealVersion(stored),
      { allowLegacy: true }
    );
    const sanitized = sanitizeDocument(opened);
    const migration = await runMigrationWizard({
      document: sanitized.document,
      key,
      accountId: remembered.accountId,
      sealed: stored.sealed
    });
    if (!migration) {
      track('bm:unlock', 'migration_cancelled');
      return;
    }
    const dropped = sanitized.dropped + enter({
      accountId: remembered.accountId,
      /* A record written under the committed scheme names the server's id and holds the key that
         signs for it; one from before has neither, and the phrase's own id is then the account's
         name. Nothing else differs, which is why an older record still opens here. */
      serverId: remembered.serverId ?? null,
      proofKey: remembered.proofKey ?? null,
      proofAlg: remembered.proofAlg ?? null,
      authKey: remembered.authKey ?? null,
      key,
      /* The record holds the count this device sealed at; without it a remembered floor vault looked up as legacy on
         every later re-derivation (delete, sync prompt) and wrote its own count back wrong on the next save. */
      iterations: stored.iterations,
      kdf: stored.kdf,
      version: stored.version,
      sealed: stored.sealed,
      document: migration.document,
      deferSync: migration.migrated
    });
    if (migration.migrated) {
      await saveNow();
      if (syncEnabled()) syncNow();
    }
    if (dropped > 0) announce(droppedSentence(dropped));
    track('bm:unlock', 'remembered');
    maybeAskUsage();
  } catch {
    track('bm:unlock', 'stale');
    await store.forget().catch(() => {});
    showLock(t('This device could not reopen its vault. Enter your phrase.'), { hasVault: true });
  }
}

/* -------------------------------------------------------------------- unlock */

async function handleUnlock(event) {
  event.preventDefault();
  /* A chosen backup owns this form until it is restored or dropped. Unlock is the loudest button on the screen, and the
     phrase typed under a waiting backup is the backup's phrase: pressing it used to throw the file away and open the
     local vault instead, which on a wiped device looked like a restore that produced nothing. */
  if (pendingRestore) {
    await handleRestore();
    return;
  }
  showLockError('');
  forgetPendingRestore();

  /* The field is cleared on every attempt, before anything else can fail: a shared machine must
     not be left showing the phrase of the person who tried a moment ago. */
  const phrase = phraseInput.value;
  clearPhraseField(phraseInput);
  const problem = phraseProblem(phrase);
  if (problem) {
    track('bm:unlock', 'validation');
    showLockError(problem);
    phraseInput.focus();
    return;
  }

  unlockButton.disabled = true;
  unlockButton.textContent = t('Unlocking…');

  try {
    /* The phrase's own id is a fast hash, so the record can be read — and the count it was sealed at learned — before
       the expensive derivation. A vault sealed at 210,000 does not open at 600,000: the count is a property of the
       record, and deriving at anything else would report a correct phrase as wrong. */
    const known = await accountIdFromPhrase(phrase);
    const existing = await store.load(known).catch(() => ({ sealed: null, iterations: null }));
    const { kdf, stalePlaceholder } = kdfForPhrase(phrase, existing);
    const derived = kdf === 'argon2id' && (stalePlaceholder || !existing?.sealed)
      ? await deriveAccount(phrase, { kdf: 'argon2id' })
      : await derivationFor(phrase, {
        recorded: existing?.iterations,
        hasRecord: Boolean(existing?.sealed) && !stalePlaceholder,
        derive: (count) => deriveAccount(phrase, { iterations: count, kdf }),
        find: async (candidate) => {
          const first = committedName(candidate.serverId) ? candidate.serverId : candidate.accountId;
          if (await sync.accountExists(first)) return true;
          return first !== candidate.accountId && (await sync.accountExists(candidate.accountId));
        }
      });
    let { accountId, serverId, vaultKey, authKey, proofKey, proofKeyText, proofAlg, iterations, kdf: derivedKdf } = derived;
    let stored = await store.load(accountId);
    let vaultDocument;
    let adopted = null;
    let repaired = false;

    if (!stored.sealed) {
      vaultDocument = createDocument();
    } else {
      try {
        vaultDocument = await openVault(vaultKey, stored.sealed, accountId, localSealVersion(stored), {
          allowLegacy: true
        });
      } catch (sealedFailure) {
        if (stalePlaceholder) {
          /* The record was written by a build that guessed PBKDF2 for a strong phrase. Its box does not open with the
             Argon2id key, so it is the empty placeholder and not a vault: start empty, and let the server question
             below offer the real copy. */
          vaultDocument = createDocument();
          stored = { ...stored, sealed: null };
        } else {
          /* A record can name the wrong count (a saved count written by a build that forgot the one in hand). The
             phrase is here, so try the other counts before blaming it: if one opens the same box, the count was the
             fault and the record is corrected below. */
          for (const count of workFactorsToTry(null)) {
            if (count === iterations) continue;
            const alt = await deriveAccount(phrase, { iterations: count, kdf });
            if (alt.accountId !== accountId) continue;
            try {
              vaultDocument = await openVault(alt.vaultKey, stored.sealed, accountId, localSealVersion(stored), {
                allowLegacy: true
              });
              ({ accountId, serverId, vaultKey, authKey, proofKey, proofKeyText, proofAlg, iterations } = alt);
              stored = { ...stored, iterations };
              repaired = true;
              break;
            } catch {
              /* another count that does not open it */
            }
          }

          if (!repaired) {
            /* The record on this device did not open. A wrong phrase and a damaged box look the same to AES-GCM, so
               before the phrase is blamed, the copies this device kept are tried with the same key: if one opens, the
               key was right and the copy is what broke. */
            const older = await newestOpenableCopy(accountId, vaultKey);
            if (!older) throw sealedFailure;
            const useIt = await offerDamagedCopy(older);
            if (!useIt) throw sealedFailure;
            adopted = older;
            vaultDocument = older.document;
          }
        }
      }
    }

    const sanitized = sanitizeDocument(vaultDocument);
    const migration = await runMigrationWizard({
      document: sanitized.document,
      key: vaultKey,
      accountId,
      sealed: adopted ? adopted.sealed : stored.sealed
    });
    if (!migration) {
      track('bm:unlock', 'migration_cancelled');
      return;
    }
    vaultDocument = migration.document;

    /* A remembered device is remembered under both names, so it can sign in without the phrase:
       the vault key opens, the signing key proves, and the server's name is where it proves it. */
    if (rememberInput.checked) {
      await store.remember(accountId, vaultKey, authKey, { serverId, proofKey });
    } else {
      await store.forget();
    }

    const dropped = sanitized.dropped + enter({
      accountId,
      serverId,
      proofKey,
      proofKeyText,
      proofAlg,
      authKey,
      key: vaultKey,
      iterations,
      kdf: derivedKdf,
      /* An older copy is opened under the version the device holds, so the next save supersedes the damaged record
         instead of being refused by it. */
      version: stored.version,
      sealed: adopted ? adopted.sealed : stored.sealed,
      document: vaultDocument,
      deferSync: migration.migrated
    });
    if (migration.migrated) {
      await saveNow();
      if (syncEnabled()) syncNow();
    }

    if (repaired) {
      /* The record said the wrong count; the next save writes the one that opened the box and pushes it, so another
         device derives where this one did. */
      await saveNow();
      announce(t('This vault’s recorded key count was wrong; it has been corrected and saved.'), { duration: 8000 });
    }

    if (adopted) {
      /* Written at once: until it is, the device still holds the box that does not open, and a reload would offer
         this same question again. */
      await saveNow();
      announce(
        t("Opened the copy from ${copyDate(adopted.updatedAt)}. The damaged copy was replaced; changes made after that copy are not in it.", ['Opened the copy from ', '. The damaged copy was replaced; changes made after that copy are not in it.'], [copyDate(adopted.updatedAt)]),
        { duration: 10000 }
      );
    }

    if (!stored.sealed) {
      await saveNow();
      await offerServerVault();
    } else if (syncEnabled()) {
      /* A local vault opens without the server; still ask, once, whether the operator has
         switched this account off, so the sentence appears at the moment the person unlocks. */
      void noticeIfDisabled();
    }
    if (dropped > 0) announce(droppedSentence(dropped));
    track('bm:unlock', repaired ? 'repaired' : adopted ? 'damaged' : 'ok');
    maybeAskUsage();
  } catch (error) {
    track('bm:unlock', 'bad_phrase');
    showLockError(messageFor(error));
    phraseInput.focus();
  } finally {
    unlockButton.disabled = false;
    unlockButton.textContent = t('Unlock');
  }
}

/** Every copy this device kept that this phrase still opens, newest first. */
async function openableCopies(accountId, key) {
  let versions = [];
  try {
    versions = await store.history();
  } catch {
    return [];
  }

  const copies = [];
  for (const version of versions) {
    let record;
    try {
      record = await store.readHistory(version);
    } catch {
      continue;
    }
    if (!record?.sealed) continue;
    try {
      /* The number a copy was sealed under is the one in its envelope, not the history key it is filed under: a
         local save is bound to the server version it was written for, and asking with the key would only ever open
         the oldest copy. */
      const document = await openVault(key, record.sealed, accountId, localSealVersion(record), {
        allowLegacy: true
      });
      copies.push({ version, sealed: record.sealed, updatedAt: record.updatedAt, document });
    } catch {
      /* This one does not open either; the next-newest is tried. */
    }
  }
  return copies;
}

/** The newest copy this device kept that the phrase still opens, or null when none does. */
async function newestOpenableCopy(accountId, key) {
  const copies = await openableCopies(accountId, key);
  /* The newest copy that opens is the closest to the truth — unless it holds nothing. A save can be written for a
     preference before any bookmark exists, and offering that as the recovery for a vault of two hundred would read as
     a vault that came back empty. The newest copy with a bookmark wins; a vault that really was empty falls back to
     the newest of any. */
  return copies.find((copy) => copy.document.bookmarks.length > 0) ?? copies[0] ?? null;
}

/**
 * Go back to a copy this device kept.
 *
 * Every save writes the record it displaces into the history, so this list is the last five moments before now. It is a
 * real loss — anything after the chosen copy — so it is a question that says what the copy holds, and the copy being
 * replaced is itself kept, which is what makes the choice reversible.
 */
async function openEarlierCopies() {
  if (!state.key) return;

  const copies = await openableCopies(state.accountId, state.key).catch(() => []);
  if (copies.length === 0) {
    announce(t('There is no earlier copy on this device yet.'));
    return;
  }

  const rows = copies.map((copy) => {
    const count = copy.document.bookmarks.length;
    const row = el('button', { class: 'settings-item', type: 'button' }, [
      el('strong', { text: copyDate(copy.updatedAt) }),
      el('span', { text: t("${count} bookmark${count === 1 ? '' : 's'} · Open this copy", ['', ' bookmark', ' · Open this copy'], [count, count === 1 ? '' : 's']) })
    ]);
    row.addEventListener('click', async () => {
      modal.close();
      const sure = await askModal({
        title: t('Open an earlier copy?'),
        body: [
          el('p', {
            class: 'modal-note',
            text: t("This device goes back to the copy from ${copyDate(copy.updatedAt)}, which holds ${count} bookmark${count === 1 ? '' : 's'}.", ['This device goes back to the copy from ', ', which holds ', ' bookmark', '.'], [copyDate(copy.updatedAt), count, count === 1 ? '' : 's'])
          }),
          el('p', {
            class: 'modal-note',
            text: t('Anything saved after that copy is not in it. The copy it replaces is kept in this list, so this can be undone by choosing it again.')
          })
        ],
        confirmLabel: t('Open that copy')
      });
      if (!sure) return;
      await adoptEarlierCopy(copy);
    });
    return row;
  });

  const modal = openModal({
    title: t('Earlier copies on this device'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('The last few saves this device kept, newest first. Opening one moves the device back to it.')
      }),
      ...rows
    ]
  });
}

async function adoptEarlierCopy(copy) {
  try {
    const { document: safeDocument, dropped } = await readDocument(copy.document);
    const stored = await store.load(state.accountId);
    state.document = fitDocument(safeDocument);
    /* Written under the version the device holds, so the next save follows the record it replaces instead of being
       refused by it. */
    state.version = stored.version;
    state.sealed = copy.sealed;
    staleWrite = false;
    saveStamp = '';
    applyPrefs();
    render();
    await saveNow();
    announce(
      t("Opened the copy from ${copyDate(copy.updatedAt)}.${dropped > 0 ? ` ${droppedSentence(dropped)}` : ''}", ['Opened the copy from ', '.', ''], [copyDate(copy.updatedAt), dropped > 0 ? ` ${droppedSentence(dropped)}` : '']),
      { duration: 8000 }
    );
  } catch (error) {
    announce(t("Could not open that copy: ${clean(error.message)}", ['Could not open that copy: ', ''], [clean(error.message)]), { duration: 8000 });
  }
}

function copyDate(stamp) {
  /* Three saves can share a minute, which made three identical rows. A copy is named to the
     second here, where the difference is the whole point of the choice. */
  const label = formatDayTime(stamp, { year: true, seconds: true });
  return label === MISSING_STAMP ? t('an earlier moment') : label;
}

/**
 * Ask before replacing what the device holds with an older copy.
 *
 * It is a real loss — everything after that copy — so it is a question with the cost named, not an automatic repair.
 */
function offerDamagedCopy(copy) {
  return askModal({
    title: t('The copy on this device is damaged'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('The vault saved on this device does not open, and the phrase you typed is not the problem: an earlier copy this device kept opens with it.')
      }),
      el('p', {
        class: 'modal-note',
        text: t("The copy from ${copyDate(copy.updatedAt)} opens and holds ${copy.document.bookmarks.length} bookmark${copy.document.bookmarks.length === 1 ? '' : 's'}. Changes made after it are not in it, and the damaged copy is replaced when you continue.", ['The copy from ', ' opens and holds ', ' bookmark', '. Changes made after it are not in it, and the damaged copy is replaced when you continue.'], [copyDate(copy.updatedAt), copy.document.bookmarks.length, copy.document.bookmarks.length === 1 ? '' : 's'])
      })
    ],
    confirmLabel: t('Open that copy'),
    cancelLabel: t('Not now')
  });
}

/**
 * A phrase entered on a device that has never held this vault opens an empty one, and Sync —
 * the thing that would fetch the real copy — is a preference inside the vault. So a new device
 * sits empty and reads as lost data. The account id comes from the phrase, so the server can be
 * asked whether a copy exists without knowing the key: if it does, offer to load it.
 */
async function offerServerVault() {
  if (!authMaterial() || hasBookmarks()) return;

  let exists;
  try {
    /* The committed name first: it is the one this build creates. An account from before that
       lives under the phrase's own id is asked about next, or a person returning to it would be
       told their vault exists nowhere. */
    const first = committedName(state.serverId) ? state.serverId : state.accountId;
    exists = await sync.accountExists(first);
    if (!exists && first !== state.accountId) exists = await sync.accountExists(state.accountId);
  } catch (error) {
    if (error?.code === 'ACCOUNT_DISABLED') {
      const failure = disabledNotice();
      lastSyncNotice = failure.message;
      announce(failure.message, { duration: 8000 });
      return;
    }
    /* The phrase names an account that was deleted. It is not offered a server copy, because
       there is none; the device stays local and the sentence says why. */
    if (error?.code === 'ACCOUNT_DELETED') {
      const failure = deletedNotice();
      lastSyncNotice = failure.message;
      announce(failure.message, { duration: 8000 });
      return;
    }
    /* Offline, throttled, or the question could not be asked. Stay local — but say so: an empty
       list with no explanation is the state this prompt exists to prevent, and a silent version of
       it is worse than the question never being asked. */
    announce(t('Could not ask the server about this vault. This device starts empty.'));
    return;
  }
  if (!exists) return;

  const load = await askModal({
    title: t('This vault is on the server'),
    body: [
      el('p', {
        class: 'modal-note sync-intro',
        text: t('A synced copy of this account exists. Choose how this device starts.')
      }),
      /* The two paths are described side by side, but the buttons below still make the
         choice: the cards are reading, not controls, and take no focus. */
      el('div', { class: 'sync-options' }, [
        el('div', { class: 'sync-option sync-option-primary' }, [
          el('span', { class: 'sync-option-icon' }, [icon('cloud')]),
          el('span', {
            class: 'sync-option-title',
            text: t('Load from server')
          }),
          el('span', {
            class: 'sync-option-sentence',
            text: t('Use the sealed copy from the server. Sync stays on and this device follows the vault.')
          })
        ]),
        el('div', { class: 'sync-option sync-option-quiet' }, [
          el('span', { class: 'sync-option-icon' }, [icon('bookmark')]),
          el('span', {
            class: 'sync-option-title',
            text: t('Start empty')
          }),
          el('span', {
            class: 'sync-option-sentence',
            text: t('Keep this device on its own for now. Sync can be turned on later in Settings.')
          })
        ])
      ])
    ],
    confirmLabel: t('Load from server'),
    cancelLabel: t('Start empty')
  });
  if (!load) return;

  setPrefs({ sync: true });
  render();
  await saveNow({ push: false });
  await syncNow();
}

/* Only an empty vault is worth asking about: anything already here wins over a prompt. */
function hasBookmarks() {
  return (state.document?.bookmarks.length ?? 0) > 0;
}

/** The one sentence for a vault the operator has switched off. */
function disabledNotice() {
  return describeSyncFailure(new SyncError('ACCOUNT_DISABLED', 'disabled'));
}

/** The one sentence for an account that was deleted, wherever the page meets the answer. */
function deletedNotice() {
  return describeSyncFailure(new SyncError('ACCOUNT_DELETED', 'deleted', { status: 410 }));
}

/**
 * Ask the server whether this account is gone or switched off, at unlock, without blocking the
 * local vault. A failure is silent: the next sync says the same thing if it matters.
 */
async function noticeIfDisabled() {
  try {
    /* Both names are asked, committed first, so an account created before ids were committed to a
       key is still reported as disabled rather than as missing. */
    const first = committedName(state.serverId) ? state.serverId : state.accountId;
    let status = await sync.accountStatus(first);
    if (!status.exists && first !== state.accountId) {
      status = await sync.accountStatus(state.accountId);
    }
    if (!status.disabled) return;
    const failure = disabledNotice();
    setSyncStatus(failure.label);
    if (failure.message !== lastSyncNotice) {
      lastSyncNotice = failure.message;
      announce(failure.message, { duration: 8000 });
    }
  } catch (error) {
    /* A deleted account is not silent: the local vault opens, and the person is told that the
       server copy is gone and that this device's own copy is all there is. */
    if (error?.code === 'ACCOUNT_DELETED') {
      const failure = deletedNotice();
      sync.token = null;
      setSyncStatus(failure.label);
      if (failure.message !== lastSyncNotice) {
        lastSyncNotice = failure.message;
        announce(failure.message, { duration: 8000 });
      }
    }
    /* Offline or throttled: the local vault opens, and sync will say it when it can. */
  }
}

/**
 * The one usage question, used by an existing vault and by Settings.
 *
 * It is deliberately after unlock and never blocks the vault. Closing it without an answer means
 * "keep private"; a made choice can be changed by opening it again.
 */
async function openUsageConsent({ first = false } = {}) {
  const before = usageTier();
  let settled = false;
  const close = () => modal.close();

  const choose = async (tier) => {
    if (settled) return;
    settled = true;
    if (tier === 'off' && (before === 'basic' || before === 'detail')) {
      await optOutUsage({
        app: runningVersion || 'unknown',
        kdf: state.kdf,
        count: state.document?.bookmarks?.length ?? 0,
        sync: syncEnabled()
      });
    } else {
      setUsageTier(tier);
      if (tier !== 'off' && tier !== before) {
        void sendUsage({
          event: 'open',
          app: runningVersion || 'unknown',
          kdf: state.kdf,
          count: state.document?.bookmarks?.length ?? 0,
          sync: syncEnabled(),
          force: true
        });
      }
    }
    close();
    if (settingsOpen()) repaintSettings();
  };

  const modal = openModal({
    title: first ? t('Help improve Bookmarks?') : t('Usage data'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('This vault can send anonymous usage: app version, vault format, word count, bookmark count range, sync state, platform class, country, last active day and a random install id.')
      }),
      el('p', {
        class: 'modal-note',
        text: t('It never sends a URL, a bookmark name, a phrase, an account id or a device fingerprint. You can change this in Settings → Usage data.')
      }),
      el('p', { class: 'modal-note' }, [
        el('a', { href: '/legal/privacy', target: '_blank', rel: 'noopener', text: t('What is collected and why') })
      ])
    ],
    actions: [
      el('button', { class: 'button button-quiet', type: 'button', text: t('Keep private'), onclick: () => void choose('off') }),
      el('button', { class: 'button button-quiet', type: 'button', text: t('Share basics'), onclick: () => void choose('basic') }),
      el('button', { class: 'button button-primary', type: 'button', text: t('Share basics + exact count'), onclick: () => void choose('detail') })
    ],
    onClose: () => {
      if (settled) return;
      settled = true;
      /* A dismissed first question is a private choice, not a question to ask again. */
      if (before === null) setUsageTier('off');
      if (settingsOpen()) repaintSettings();
    }
  });
}

function maybeAskUsage() {
  if (!state.key) return;
  const tier = usageTier();
  if (tier === 'basic' || tier === 'detail') {
    void sendUsage({
      event: 'open',
      app: runningVersion || 'unknown',
      kdf: state.kdf,
      count: state.document?.bookmarks?.length ?? 0,
      sync: syncEnabled()
    });
    return;
  }
  if (usageDecided()) return;
  setTimeout(() => {
    if (usageDecided() || !state.key) return;
    if (document.querySelector('#modal-root .modal')) return;
    void openUsageConsent({ first: true });
  }, 1200);
}

/**
 * Delete the vault this browser holds and start again.
 *
 * The way out for a phrase that is gone: the device keeps a sealed copy nobody can open, and the
 * only thing the screen offers is "enter the phrase". Clearing here removes that copy, its history,
 * the remembered key and this page's settings, then reloads into the welcome screen.
 */
function forgetDeviceVault() {
  const sure = el('input', { type: 'checkbox' });
  const remove = el('button', {
    class: 'button button-danger',
    type: 'button',
    text: t('Delete and start fresh'),
    disabled: true
  });
  sure.addEventListener('change', () => {
    remove.disabled = !sure.checked;
  });

  const modal = openModal({
    title: t('Delete this vault from this browser?'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('The sealed vault, its history, the remembered key and this browser\u2019s settings for the app are deleted. The phrase is not stored anywhere, so this cannot be undone here.')
      }),
      el('p', {
        class: 'modal-note',
        text: t('A copy on the server is not deleted by this. It stays until it is deleted with the phrase. Without the phrase, this browser cannot open the vault again.')
      }),
      el('label', { class: 'confirm-saved confirm-card' }, [
        sure,
        el('span', {
          text: t('I understand this vault is deleted from this browser, and I cannot open it here again.')
        })
      ])
    ],
    actions: [
      el('button', {
        class: 'button button-quiet',
        type: 'button',
        text: t('Cancel'),
        onclick: () => modal.close()
      }),
      remove
    ]
  });

  remove.addEventListener('click', async () => {
    remove.disabled = true;
    remove.textContent = t('Deleting…');
    try {
      await clearDevice({ vault: store });
          deviceEpoch += 1;
      /* Another tab still holds the key and would write the vault back to this device. */
      lockSignal.broadcast();
      location.reload();
    } catch (error) {
      remove.disabled = false;
      remove.textContent = t('Delete and start fresh');
      announce(t("Could not delete the vault: ${messageFor(error)}", ['Could not delete the vault: ', ''], [messageFor(error)]), { duration: 6000 });
    }
  });
}

function openCreateModal() {
  forgetPendingRestore();
  let phrase = generateStrongPhrase();
  let feedbackTimer = 0;

  const text = el('p', { class: 'phrase-line' });
  const copyStatus = el('span', { class: 'visually-hidden', 'aria-live': 'polite' });

  const copyButton = el('button', {
    class: 'button button-quiet copy-button',
    type: 'button',
    text: t('Copy phrase')
  });
  const regenerateButton = el('button', {
    class: 'button button-quiet',
    type: 'button',
    text: t('Generate another')
  });
  const nextButton = el('button', {
    class: 'button button-primary',
    type: 'button',
    text: t('Next')
  });

  text.textContent = phrase;

  /** The clipboard API can be refused; a hidden textarea with execCommand still works on a tap. */
  function copyWithSelection() {
    const field = document.createElement('textarea');
    field.value = phrase;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.top = '-1000px';
    document.body.append(field);
    field.select();

    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    field.remove();
    return copied;
  }

  function selectPhrase() {
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  /** One tap, one visible answer: the label changes, the colour changes, the width does not. */
  function feedback(label, copied) {
    clearTimeout(feedbackTimer);
    copyButton.textContent = label;
    copyButton.classList.toggle('copied', copied);
    copyStatus.textContent = copied
      ? t('Phrase copied to the clipboard.')
      : t('The phrase is selected. Press Control C to copy it.');

    feedbackTimer = setTimeout(() => {
      copyButton.textContent = t('Copy phrase');
      copyButton.classList.remove('copied');
    }, 2400);
  }

  /* The phrase is meant to be pasted into the next step, so the clipboard is left alone: clearing it
     after the copy is what emptied the box the check step asks a person to paste into. What the page
     keeps in memory is dropped when the sheet closes; the system clipboard belongs to the person. */
  copyButton.addEventListener('click', async () => {
    const copied = phrase;

    try {
      await navigator.clipboard.writeText(copied);
      feedback(t('Copied'), true);
      return;
    } catch {
      /* Fall through to the selection-based copy. */
    }

    if (copyWithSelection()) {
      feedback(t('Copied'), true);
      return;
    }

    selectPhrase();
    feedback(t('Press Ctrl+C'), false);
  });

  regenerateButton.addEventListener('click', () => {
    phrase = generateStrongPhrase();
    text.textContent = phrase;
    clearTimeout(feedbackTimer);
    copyButton.textContent = t('Copy phrase');
    copyButton.classList.remove('copied');
  });

  const modal = openModal({
    title: t('Your new vault'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('These twenty words are the vault. This is the only time they are shown, and they are stored nowhere. Copy them, or write them down, before going on.')
      }),
      text,
      el('div', { class: 'phrase-actions' }, [copyButton, regenerateButton]),
      copyStatus,
      el('p', {
        class: 'modal-note',
        text: t('There is no recovery. Anyone with these words can read the vault; anyone without them, including this server, cannot.')
      })
    ],
    actions: [nextButton]
  });

  nextButton.addEventListener('click', async () => {
    nextButton.disabled = true;
    nextButton.textContent = t('Preparing…');
    try {
      const prepared = await deriveNewVault(phrase);
      modal.close();
      showPhraseCheck(prepared, () => openCreateModal());
    } catch (error) {
      nextButton.disabled = false;
      nextButton.textContent = t('Next');
      announce(t("Could not prepare the vault: ${messageFor(error)}", ['Could not prepare the vault: ', ''], [messageFor(error)]), { duration: 6000 });
    }
  });
}

/**
 * Step two: the words are typed back.
 *
 * The vault was derived and sealed on the step before but written nowhere. Typing the phrase
 * derives it again and opens that sealed copy, so the check is the reader itself: if this opens,
 * the words on the screen are the words that will open the vault later.
 */
function showPhraseCheck(prepared, onStartOver) {
  const answer = el('textarea', {
    class: 'phrase-input',
    rows: '3',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: false,
    placeholder: t('Type the twenty words you were just shown')
  });
  const error = el('p', { class: 'modal-error', role: 'alert', hidden: true });
  const proceed = el('button', { class: 'button button-primary', type: 'button', text: t('Proceed') });
  const again = el('button', { class: 'button button-quiet', type: 'button', text: t('Start over') });

  const modal = openModal({
    title: t('Type the twenty words'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('Type or paste the phrase you were just shown. This proves you have it, and it opens the vault you are about to keep.')
      }),
      answer,
      error
    ],
    actions: [again, proceed]
  });

  answer.focus();

  async function check() {
    if (answer.value.trim() === '') {
      error.hidden = false;
      error.textContent = t('Type the twenty words first.');
      answer.focus();
      return;
    }
    proceed.disabled = true;
    proceed.textContent = t('Checking…');
    error.hidden = true;

    const opens = await phraseOpensVault(answer.value, prepared);

    proceed.disabled = false;
    proceed.textContent = t('Proceed');
    if (!opens) {
      error.hidden = false;
      error.textContent = t('That is not the phrase. Check the words, or start over to generate a new one.');
      answer.select();
      return;
    }
    modal.close();
    showPhraseConfirm(prepared);
  }

  proceed.addEventListener('click', () => void check());
  again.addEventListener('click', () => {
    modal.close();
    onStartOver();
  });
}

/**
 * Step three: the warning, then the vault.
 *
 * Nothing has been written yet. The box is the last gate: it records that the person knows the
 * words will not be shown again, and only then is the sealed vault saved to the device.
 */
function showPhraseConfirm(prepared) {
  const saved = el('input', { type: 'checkbox' });
  const create = el('button', {
    class: 'button button-primary',
    type: 'button',
    text: t('Create vault'),
    disabled: true
  });
  saved.addEventListener('change', () => {
    create.disabled = !saved.checked;
  });

  const modal = openModal({
    title: t('These words will not be shown again'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('They are not stored on this device, on the server, or anywhere else. If you lose them, nothing can open this vault — not this browser, and not the person running the server.')
      }),
      el('label', { class: 'confirm-saved confirm-card' }, [
        saved,
        el('span', {
          text: t('I have saved these twenty words somewhere safe, and I understand they cannot be recovered.')
        })
      ])
    ],
    actions: [create]
  });

  create.addEventListener('click', async () => {
    create.disabled = true;
    create.textContent = t('Creating…');
    try {
      await commitNewVault(prepared);
      modal.close();
    } catch (error) {
      create.disabled = false;
      create.textContent = t('Create vault');
      announce(t("Could not create the vault: ${messageFor(error)}", ['Could not create the vault: ', ''], [messageFor(error)]), { duration: 6000 });
    }
  });
}

/**
 * Derive the vault and seal an empty document, without storing it.
 *
 * Creation is three steps, and a vault is written only on the last one: a phrase the person
 * cannot type back a moment later leaves nothing behind.
 */
async function deriveNewVault(phrase) {
  /* A vault made now is worth the current floor. The count is recorded beside it, so a device (or a backup) that opens
     it later derives at the same one; nothing about the phrase's id depends on it. */
  const derived = await deriveAccount(phrase, { kdf: 'argon2id' });
  const vaultDocument = createDocument();
  /* On a server that says it is local, the vault is ready to sync the moment it exists: the
     server is this machine, and a second profile is the reason it was started. */
  if (localServer) vaultDocument.prefs = { ...vaultDocument.prefs, sync: true };
  const sealed = await sealVault(derived.vaultKey, vaultDocument, derived.accountId, 1);
  sealed.iterations = derived.iterations;
  sealed.kdf = derived.kdf;
  return { ...derived, vaultDocument, sealed, version: 1 };
}

/** Does the phrase typed on the check step open the copy sealed a moment before? */
async function phraseOpensVault(typed, prepared) {
  try {
    const derived = await deriveAccount(typed, { kdf: prepared.kdf });
    if (derived.accountId !== prepared.accountId) return false;
    await openVault(derived.vaultKey, prepared.sealed, prepared.accountId, 1, {
      iterations: derived.iterations,
      kdf: derived.kdf
    });
    return true;
  } catch {
    return false;
  }
}

async function commitNewVault(prepared) {
  const {
    accountId,
    serverId,
    vaultKey,
    authKey,
    proofKey,
    proofKeyText,
    proofAlg,
    iterations,
    kdf,
    sealed,
    vaultDocument
  } = prepared;

  await store.save(accountId, sealed, 1, { iterations, kdf });
  await store.forget();

  enter({
    accountId,
    serverId,
    proofKey,
    proofKeyText,
    proofAlg,
    authKey,
    key: vaultKey,
    iterations,
    kdf,
    version: 1,
    sealed,
    document: vaultDocument
  });
  announce(t('Vault created. Add a bookmark, or import a file from Settings.'));
  maybeAskUsage();
  void startCollectionOnboarding();
}

function pickFile(accept) {
  return new Promise((resolve) => {
    const input = el('input', { type: 'file', accept });
    input.style.display = 'none';
    document.body.append(input);

    const finish = (file) => {
      input.remove();
      resolve(file);
    };

    input.addEventListener('change', () => finish(input.files?.[0] ?? null), { once: true });
    input.addEventListener('cancel', () => finish(null), { once: true });
    input.click();
  });
}

/**
 * The backup a restore is waiting to be told the phrase for.
 *
 * A restore reads the file once. The phrase is asked for after the file is chosen, and keeping the file means the
 * second press is the answer — not a second trip through the file picker for the same file.
 */
let pendingRestore = null;

function setRestorePrimary(on) {
  unlockButton.classList.toggle('button-primary', !on);
  unlockButton.classList.toggle('button-quiet', on);
}

function forgetPendingRestore() {
  pendingRestore = null;
  restoreFlowOpen = false;
  if (restorePending) restorePending.hidden = true;
  if (restoreButton) restoreButton.hidden = false;
  setRestorePrimary(false);
}

async function handleRestore() {
  showLockError('');

  let sealed = pendingRestore?.sealed ?? null;
  if (!sealed) {
    const file = await pickFile('.json,application/json');
    if (!file) return;
    track('bm:restore_attempt');

    try {
      const parsed = parseSealedBackup(await file.text());
      sealed = parsed.sealed;
      pendingRestore = { sealed, name: file.name, historyBox: parsed.historyBox };
    } catch (error) {
      restoreFlowOpen = false;
      track('bm:restore_failed', 'bad_file');
      showLockError(restoreProblem(error));
      return;
    }
    restoreFlowOpen = true;
  }

  /* The chosen file is kept across the second press, so say which one is waiting and why the form
     is asking for a phrase again. */
  if (restorePending) {
    restorePendingName.textContent = `“${pendingRestore?.name ?? t('That backup')}”`;
    restorePending.hidden = false;
    /* The notice owns the action while a file is waiting; the strip below asks for a new file. */
    restoreButton.hidden = true;
    setRestorePrimary(true);
  }

  const phrase = phraseInput.value;
  clearPhraseField(phraseInput);
  if (phrase.trim() === '') {
    /* Choosing a file on the welcome left the welcome on screen: the sentence asked for a phrase in a field that was not
       drawn, and the only way to find it was pressing "I have 13 words" — a door that reads as a different choice. The
       backup is chosen, so the form is the next step. */
    lockWelcome.hidden = true;
    lockForm.hidden = false;
    newVaultButton.hidden = true;
    deviceNote.hidden = true;
    showLockError(t("Enter the phrase that sealed “${pendingRestore?.name ?? 'that backup'}”.", ['Enter the phrase that sealed “', '”.'], [pendingRestore?.name ?? 'that backup']));
    phraseInput.focus();
    return;
  }

  try {
    /* A backup carries the KDF it was sealed under. A file written before that road with the box
       does not; its phrase length is the only clue, and by construction 20 words means Argon2id
       and 13 means PBKDF2. Assuming PBKDF2 for everything leaves an Argon2id backup unopenable
       with its own phrase. */
    const backupKdf =
      sealed.kdf === 'argon2id' || sealed.kdf === 'pbkdf2'
        ? sealed.kdf
        : countPhraseWords(phrase) === 20
          ? 'argon2id'
          : 'pbkdf2';
    const { accountId, serverId, vaultKey, authKey, proofKey, proofKeyText, proofAlg, iterations } =
      await deriveAccount(phrase, {
        iterations: workFactorOf(sealed.iterations),
        kdf: backupKdf
      });
    const backupDocument = await openVault(vaultKey, sealed, accountId, sealed.at ?? 1, {
      allowLegacy: sealed.at === undefined
    });
    let backupHistory = null;
    if (pendingRestore?.historyBox) {
      try {
        backupHistory = await openHistory(vaultKey, pendingRestore.historyBox, accountId);
      } catch {
        const refused = new Error('bookmarks: that backup’s collected history could not be opened');
        refused.code = 'INVALID_HISTORY';
        throw refused;
      }
    }
    const stored = await store.load(accountId);

    /* A backup is a copy from another moment, not a replacement for what this device has seen.
       It is merged into the vault already here, so restoring one taken before a visit cannot
       erase that visit, and a count can never fall on this path. A device that cannot open its
       own copy is the one case where the backup is all there is. */
    let vaultDocument = backupDocument;
    let mergedWithCurrent = false;
    if (stored.sealed) {
      try {
        const current = await openVault(
          vaultKey,
          stored.sealed,
          accountId,
          localSealVersion(stored),
          { allowLegacy: true }
        );
        vaultDocument = mergeDocuments(current, backupDocument, Date.now, {
          device: deviceId(),
          cause: 'restore'
        }).document;
        mergedWithCurrent = true;
      } catch {
        /* The device's own vault was sealed under another phrase, so the backup is the only
           copy this phrase can open. */
      }
    }

    vaultDocument = fitDocument(vaultDocument);
    /* The backup is read before it is re-sealed, so a URL the page cannot use is left out of the
       copy written back to this device and not only out of the list drawn from it. */
    const restoredOlder = legacyMigrationReport(vaultDocument, []);
    const { document: safeDocument, dropped } = await readDocument(vaultDocument);
    vaultDocument = safeDocument;
    const version = Math.max(stored.version, 0) + 1;
    /* The backup is re-sealed at the number this device will store it under: the blob it came
       from was bound to its own version, and a record that names a number the bytes were not
       sealed at would not open again. */
    const resealed = await sealVault(vaultKey, vaultDocument, accountId, 1);
    resealed.iterations = workFactorOf(sealed.iterations);
    resealed.kdf = backupKdf;
    await store.save(accountId, resealed, version, { iterations: resealed.iterations, kdf: backupKdf });
    if (rememberInput.checked) {
      await store.remember(accountId, vaultKey, authKey, { serverId, proofKey });
    } else {
      await store.forget();
    }

    let restoredHistory = null;
    if (backupHistory) {
      try {
        restoredHistory = await restoreHistory(backupHistory);
      } catch {
        restoredHistory = null;
      }
    }

    enter({
      accountId,
      serverId,
      proofKey,
      proofKeyText,
      proofAlg,
      authKey,
      key: vaultKey,
      iterations,
      version,
      sealed: resealed,
      document: vaultDocument
    });
    track('bm:restore_ok', mergedWithCurrent ? 'merged' : 'fresh');
    forgetPendingRestore();
    const historyNote =
      restoredHistory && restoredHistory.added > 0
        ? t(
            " Restored ${accepted} collected ${accepted === 1 ? 'link' : 'links'}.",
            [' Restored ', ' collected ', '.'],
            [restoredHistory.added, restoredHistory.added === 1 ? t('link') : t('links')]
          )
        : '';
    announce(
      `${mergedWithCurrent ? t('Backup restored and merged with this device’s vault.') : t('Backup restored.')}${
        dropped > 0 ? ` ${droppedSentence(dropped)}` : ''
      }${historyNote}${
        restoredOlder.bookmarks > 0 ? ` ${t('The older backup’s saved counts were kept as earlier visits.')}` : ''
      }`
    );
    maybeAskUsage();
  } catch (error) {
    /* The reader is restoring a backup, so the sentence names the backup: on this screen "this vault" is the copy they
       are trying to get back to, and blaming it sends them looking for a fault that is not there. */
    const said = messageFor(error);
    restoreFlowOpen = false;
    const unopened = said === t('That phrase does not open this vault.');
    track('bm:restore_failed', unopened ? 'bad_phrase' : 'other');
    showLockError(unopened ? t('That phrase does not open this backup.') : said);
  }
}

/* -------------------------------------------------------------------- render */

function findBookmark(id) {
  /* A lock clears the document while icon and title answers can still be on their way back: an
     answer that lands after the lock has no bookmark to find, and that is not an error. */
  return state.document?.bookmarks.find((bookmark) => bookmark.id === id) ?? null;
}

function actionButton(action, label, iconName, { pressed = null } = {}) {
  const button = el('button', {
    class: `icon-button${pressed ? ' pinned' : ''}`,
    type: 'button',
    'aria-label': label,
    title: label
  });
  button.dataset.action = action;
  /* A toggle owes a state in both positions; the name alone would describe the action and not the state. */
  if (pressed !== null) button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
  button.append(icon(iconName));
  return button;
}

/**
 * The list view is a table and the pills view is a list of links, and the same nodes are drawn for both — so the
 * roles are stamped on what is already there instead of being written into two row builders.
 *
 * The name cell is left alone on purpose: it is the anchor, and a `cell` role on it would take the link away. A
 * screen reader then hears the row, the link, and the cells beside it, with the drawn header as the column names.
 */
function applyListRoles() {
  for (const [container, label] of [
    [list, 'Bookmarks'],
    [collectedList, t('Collected links')]
  ]) {
    if (!container) continue;

    /* A grouped list is sections, not a table: headings break the columns, so the table roles are
       dropped for the main list in grouped mode (the collected list is never grouped this way). */
    const asTable = currentView === 'list' && !(container === list && list.dataset.grouped === 'true');

    if (asTable) {
      container.setAttribute('role', 'table');
      container.setAttribute('aria-label', label);
    } else {
      container.removeAttribute('role');
      container.removeAttribute('aria-label');
    }

    for (const row of container.children) {
      if (!row.classList.contains('row')) continue;
      /* The overflow pill is a button, not a row of the table. */
      if (row.classList.contains('row-overflow')) continue;
      const head = row.classList.contains('row-head');

      if (!asTable) row.removeAttribute('role');
      else row.setAttribute('role', 'row');

      for (const cell of row.children) {
        if (!asTable) {
          cell.removeAttribute('role');
          continue;
        }
        if (cell.tagName === 'A') continue;
        if (cell.getAttribute('aria-hidden') === 'true') {
          cell.setAttribute('role', 'presentation');
          continue;
        }
        cell.setAttribute('role', head ? 'columnheader' : 'cell');
        /* A selection column still needs a name of its own. */
        if (cell.classList.contains('row-pick')) cell.setAttribute('aria-label', t('Select'));
      }
    }
  }
}

/**
 * One row. The list view is the table: name, address, clicks, last use, actions. The pills view
 * reuses the same markup, showing only the tile, the name and the count — it is a reading and
 * clicking view, not an editing one.
 */
function rowFor(bookmark) {
  const { initial, background, foreground } = tileFor(bookmark);

  const tile = el('span', { class: 'tile', 'aria-hidden': 'true' });
  if (isDataIcon(bookmark.icon)) {
    const picture = el('img', { src: bookmark.icon, alt: '' });
    /* An old or damaged data URI is not a picture. Keep the lettered tile rather than an empty box. */
    picture.addEventListener('error', () => {
      tile.replaceChildren(document.createTextNode(initial));
    }, { once: true });
    tile.append(picture);
  } else {
    tile.textContent = initial;
  }

  const name = el('span', { class: 'row-name', text: labelOf(bookmark) });
  /* One category label, shown beside the name in the list and inside the pill. Grouped rows carry
     the heading instead, so CSS hides it there; icon-only pills hide it with the name. */
  const category = normaliseCategory(bookmark.category);
  const categoryBadge = category === '' ? null : el('span', { class: 'row-category', text: category });

  /* The renderer's last line of defence. A document is supposed to be clean by the time it gets
     here, but a row must not become a live `javascript:` link just because that promise failed:
     a refused URL still draws the row, with no address to navigate to. */
  const href = linkHref(bookmark.url);
  const link = el(
    'a',
    {
      class: 'row-link',
      ...(href === null
        ? { 'aria-disabled': 'true' }
        : { href, target: '_blank', rel: 'noopener noreferrer' })
    },
    [tile, name, categoryBadge]
  );

  /* An icon-only pill hides its label, and a hidden label leaves the link with no accessible
     name at all — so the name is stated explicitly. */
  const readable = labelOf(bookmark);
  link.setAttribute(
    'aria-label',
    readable === bookmark.hostname ? readable : `${readable} — ${bookmark.hostname}`
  );

  const row = el('li', { class: `row${bookmark.hideLabel ? ' icon-only' : ''}` });
  row.dataset.id = bookmark.id;
  row.dataset.categoryKey = categoryKey(bookmark.category);
  row.style.setProperty('--tile-seed', background);
  row.style.setProperty('--tile-fg', foreground);

  /* The address column carries the address the browser shows. It used to carry the hostname, so three bookmarks on
     one host read as three identical rows. */
  const host = el('span', { class: 'row-host', text: addressLabel(bookmark.url) });

  const total = visitCountFor(bookmark.url);
  const clicks = el('span', {
    class: 'clicks',
    text: String(total),
    'aria-label': `${total} ${total === 1 ? t('visit') : t('visits')}`
  });

  const when = el('span', { class: 'row-when', text: lastUsedLabel(bookmark) });

  const actions = el('span', { class: 'row-actions' }, [
    actionButton('pin', `${bookmark.pinned ? t('Unpin') : t('Pin')} ${labelOf(bookmark)}`, 'pin', {
      pressed: bookmark.pinned
    }),
    actionButton('edit', t("Edit ${labelOf(bookmark)}", ['Edit ', ''], [labelOf(bookmark)]), 'edit'),
    actionButton('remove', t("Delete ${labelOf(bookmark)}", ['Delete ', ''], [labelOf(bookmark)]), 'remove')
  ]);

  /* Manual sort's pointer handle. It is absolutely placed over the row's own inset, so it takes
     no column and never shifts the cells; CSS shows it on hover/focus only. */
  const grip = el('span', { class: 'row-grip', 'aria-hidden': 'true' });
  grip.append(gripIcon());

  row.append(grip, link, host, clicks, when, actions);
  return row;
}

/** The day a bookmark was last opened, short enough for a column. */
function lastUsedLabel(bookmark) {
  const at = lastVisitMsFor(bookmark.url);
  const stamp = at === null ? (bookmark.createdAt ?? null) : new Date(at).toISOString();
  return formatShortDate(stamp);
}

/** The small label beside a count: "1 visit", "3 visits". */
function visitsLabel(count) {
  return `${count} ${count === 1 ? t('visit') : t('visits')}`;
}

/** The lettered or pictured tile a tree row shows: the site's own picture when one is stored. */
function nodeTile(icon, initial) {
  const tile = el('span', { class: 'tile', 'aria-hidden': 'true' });
  if (isDataIcon(icon)) {
    const picture = el('img', { src: icon, alt: '' });
    /* An old or damaged data URI is not a picture: the letter stands in rather than an empty square. */
    picture.addEventListener('error', () => tile.replaceChildren(document.createTextNode(initial)), { once: true });
    tile.append(picture);
  } else {
    tile.textContent = initial;
  }
  return tile;
}

/**
 * The "+N more" / "Show fewer" pill that closes a page group with more pages than the cap.
 *
 * One row in both views, coloured like the site it belongs to. Expanding a group is a way of reading
 * it, never a stored preference: the set lives in memory and a reload folds the group again.
 */
function overflowRow(node) {
  const host = node.group.slice(node.group.indexOf(':') + 1);
  const { initial, background, foreground } = tileFor({ hostname: host });
  const label = node.kind === 'more'
    ? t('+${hidden} more', ['+', ' more'], [node.hidden])
    : t('Show fewer');
  const button = el('button', {
    class: 'row-more-button',
    type: 'button',
    'aria-expanded': node.kind === 'less' ? 'true' : 'false'
  }, [nodeTile(null, initial), el('span', { class: 'row-name', text: label })]);
  button.dataset.action = 'expand-group';
  button.dataset.group = node.group;
  button.setAttribute('aria-label', node.kind === 'more'
    ? t('Show ${hidden} more pages for ${site}', ['Show ', ' more pages for ', ''], [node.hidden, host])
    : t('Show fewer pages for ${site}', ['Show fewer pages for ', ''], [host]));

  const row = el('li', { class: 'row row-overflow' });
  row.dataset.kind = node.kind;
  row.dataset.depth = String(node.depth);
  row.dataset.group = node.group;
  row.style.setProperty('--tile-seed', background);
  row.style.setProperty('--tile-fg', foreground);
  row.append(button);
  return row;
}

/* The sort a person picked in the toolbar, as the fold's own order. Manual is handled apart: an
   order per row has no tree to sit in, so it keeps the flat list. */
const VAULT_ORDER = { clicks: 'visits', lastClicked: 'recent', recent: 'added', name: 'name' };

/** One category section heading, with its Add action preselected to that category. */
function categoryHeading(label, key, count) {
  return el('li', { class: 'category-heading' }, [
    el('h3', { class: 'category-title', text: label }),
    el('span', { class: 'category-count', text: String(count) }),
    el('button', {
      class: 'category-add',
      type: 'button',
      text: t('+ Add'),
      'aria-label': `Add bookmark to ${label}`,
      dataset: { action: 'add-category', category: key === '' ? '' : label }
    })
  ]);
}

/**
 * One vault tree row: a site, a subdomain, a page, or the overflow pill that closes a page group.
 *
 * A site or subdomain row is its homepage: when that homepage is a bookmark the row IS the bookmark
 * and carries its Pin / Edit / Delete actions. A page row that is a bookmark does the same; a page
 * row that is only a visited page of a kept site shows its count and nothing to press.
 */
function vaultTreeRow(node, ctx) {
  if (node.kind === 'more' || node.kind === 'less') return overflowRow(node);

  const bookmark = node.kind === 'page'
    ? node.item.bookmark ?? null
    : ctx.bookmarkByIdentity.get(addressIdentity(node.url)) ?? null;
  const site = siteOf(node.host);
  /* Every pill of a site wears the site's own colour: the tile is the site's mark, not the page's. */
  const { initial, background, foreground } = tileFor({ hostname: site, color: bookmark?.color ?? null });
  const icon = bookmark?.icon ?? ctx.iconBySite.get(site) ?? null;

  const row = el('li', { class: 'row tree-row' });
  row.dataset.kind = node.kind;
  row.dataset.depth = String(node.depth);
  row.dataset.url = node.url;
  row.dataset.host = node.host;
  row.dataset.label = node.label;
  if (node.isParent) row.dataset.parent = 'true';
  row.dataset.categoryKey = node.kind === 'site'
    ? categoryKey(ctx.categories.get(node.key) ?? '')
    : bookmark
      ? categoryKey(bookmark.category)
      : '';
  if (bookmark) row.dataset.id = bookmark.id;
  row.style.setProperty('--tile-seed', background);
  row.style.setProperty('--tile-fg', foreground);

  const href = linkHref(node.url);
  const name = el('span', { class: 'row-name', text: node.label });
  const link = el(
    'a',
    {
      class: 'row-link',
      title: node.url,
      ...(href === null ? { 'aria-disabled': 'true' } : { href, target: '_blank', rel: 'noopener noreferrer' })
    },
    [nodeTile(icon, initial), name]
  );
  link.setAttribute('aria-label', `${node.label} — ${visitsLabel(node.visits)}`);

  /* The Address column keeps the full address for a page; a site row carries the one category badge
     for the whole domain, and a subdomain row names its host so the short label has context. */
  let address;
  if (node.kind === 'site') {
    address = el('span', { class: 'row-host' });
    const category = ctx.categories.get(node.key) ?? '';
    if (category !== '') {
      const badge = el('button', { class: 'row-category site-category', type: 'button', text: category });
      badge.dataset.action = 'site-category';
      badge.dataset.site = node.key;
      badge.setAttribute('aria-label', t('Change the category for ${site}', ['Change the category for ', ''], [node.key]));
      address.append(badge);
    }
  } else if (node.kind === 'host') {
    address = el('span', { class: 'row-host', text: node.key });
  } else {
    address = el('span', { class: 'row-host', text: addressLabel(node.url) });
  }

  const clicks = el('span', { class: 'clicks', text: String(node.visits), 'aria-label': visitsLabel(node.visits) });
  const when = el('span', {
    class: 'row-when',
    text: bookmark ? lastUsedLabel(bookmark) : formatShortDate(node.lastSeenAt)
  });

  const actions = el('span', { class: 'row-actions' });
  if (bookmark) {
    actions.append(
      actionButton('pin', `${bookmark.pinned ? t('Unpin') : t('Pin')} ${labelOf(bookmark)}`, 'pin', {
        pressed: bookmark.pinned
      }),
      actionButton('edit', t("Edit ${labelOf(bookmark)}", ['Edit ', ''], [labelOf(bookmark)]), 'edit'),
      actionButton('remove', t("Delete ${labelOf(bookmark)}", ['Delete ', ''], [labelOf(bookmark)]), 'remove')
    );
  }

  row.append(el('span', { class: 'row-grip', 'aria-hidden': 'true' }), link, address, clicks, when, actions);
  return row;
}

/**
 * The vault as a folded tree, drawn from the same grouping the collected list uses.
 *
 * Every visit to a site the vault keeps counts here: a bookmarked page takes its visits into its row,
 * whether the visit came as http or https, with or without www or a trailing slash; a visited page
 * that is not bookmarked shows as a page row under its site.
 */
function vaultTreeRows(bookmarks) {
  const items = [];
  const seenIdentities = new Set();
  for (const bookmark of bookmarks) {
    const identity = addressIdentity(bookmark.url);
    if (seenIdentities.has(identity)) continue;
    seenIdentities.add(identity);
    items.push({
      url: bookmark.url,
      visits: visitCountFor(bookmark.url),
      lastSeenAt: lastVisitMsFor(bookmark.url),
      addedAt: bookmark.createdAt ?? null,
      bookmark
    });
  }
  /* A page that is a bookmark in the vault stays with that bookmark even while a search or a category
     filter hides its row; it is never added a second time from the visit log. */
  const bookmarkIdentities = new Set((state.document?.bookmarks ?? []).map((bookmark) => addressIdentity(bookmark.url)));
  for (const [identity, page] of vaultCollectedAddresses(bookmarks)) {
    if (seenIdentities.has(identity) || bookmarkIdentities.has(identity)) continue;
    seenIdentities.add(identity);
    items.push({
      url: page.url,
      visits: page.visits,
      lastSeenAt: page.lastSeenAt,
      addedAt: null,
      bookmark: null,
      collected: true
    });
  }

  const rows = foldAddresses(items, {
    mode: groupMode,
    order: VAULT_ORDER[sortInput.value] ?? 'visits',
    expanded: expandedGroups,
    cap: true
  });

  const categories = siteCategoryMap(bookmarks);
  const iconBySite = new Map();
  const bookmarkByIdentity = new Map();
  for (const bookmark of bookmarks) {
    const host = hostOf(bookmark.url);
    const site = siteOf(host);
    if (!bookmarkByIdentity.has(addressIdentity(bookmark.url))) {
      bookmarkByIdentity.set(addressIdentity(bookmark.url), bookmark);
    }
    /* A site's picture is the first one any of its bookmarks stored: one site, one favicon. */
    if (isDataIcon(bookmark.icon) && !iconBySite.has(site)) iconBySite.set(site, bookmark.icon);
  }

  const entries = rows.map((node) => ({
    node,
    element: vaultTreeRow(node, { categories, iconBySite, bookmarkByIdentity })
  }));
  if (categoryView !== 'group') return entries.map((entry) => entry.element);

  /* Grouped by category, each heading holds whole sites in the order the flat tree had them. */
  const blocks = [];
  let block = null;
  for (const entry of entries) {
    if (entry.node.kind === 'site') {
      block = { category: categories.get(entry.node.key) ?? '', rows: [entry.element] };
      blocks.push(block);
    } else if (block) {
      block.rows.push(entry.element);
    }
  }
  const byKey = new Map();
  for (const item of blocks) {
    const key = categoryKey(item.category);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(item);
  }
  const sections = [];
  const addSection = (key, label) => {
    const bucket = byKey.get(key);
    if (!bucket || bucket.length === 0) return;
    const count = bookmarks.filter((bookmark) => categoryKey(bookmark.category) === key).length;
    sections.push(categoryHeading(label, key, count), ...bucket.flatMap((item) => item.rows));
  };
  for (const { key, label } of listCategories(bookmarks)) addSection(key, label);
  addSection('', 'Uncategorized');
  return sections;
}

/* The Group select's words at each width: short on a phone, the full phrase everywhere else. */
const GROUP_LABELS = {
  domains: ['Domains', 'Domains only'],
  hosts: ['Subdomains', 'Domains and subdomains'],
  pages: ['Pages', 'Domains, subdomains and pages']
};

/** Show the short or the full Group option labels for the current window width. */
function fitGroupLabels() {
  if (!groupInput) return;
  const narrow = window.matchMedia?.('(max-width: 40rem)').matches === true;
  for (const option of groupInput.options) {
    const labels = GROUP_LABELS[option.value];
    if (labels) option.textContent = t(narrow ? labels[0] : labels[1]);
  }
  groupInput.title = t('How bookmarks and collected links are grouped');
}

/** Fold or open one of the two sections, and say what the button will do next. */
function applyCollapsed() {
  const vaultClosed = collapsedSections.has('vault');
  const collectedClosed = collapsedSections.has('collected');
  if (vaultBody) vaultBody.hidden = vaultClosed;
  if (collectedBody) collectedBody.hidden = collectedClosed;
  if (vaultToggle) {
    vaultToggle.setAttribute('aria-expanded', String(!vaultClosed));
    vaultToggle.setAttribute('aria-label', t(vaultClosed ? 'Expand bookmarks' : 'Collapse bookmarks'));
  }
  if (collectedToggle) {
    collectedToggle.setAttribute('aria-expanded', String(!collectedClosed));
    collectedToggle.setAttribute('aria-label', t(collectedClosed ? 'Expand collected links' : 'Collapse collected links'));
  }
}

function toggleSection(which) {
  if (collapsedSections.has(which)) collapsedSections.delete(which);
  else collapsedSections.add(which);
  writePref(COLLAPSED_KEY, [...collapsedSections].sort().join(','));
  applyCollapsed();
}

/** Open or fold one page group past the overflow pill; a reading state, never saved. */
function toggleGroup(group) {
  if (typeof group !== 'string' || group === '') return;
  if (expandedGroups.has(group)) expandedGroups.delete(group);
  else expandedGroups.add(group);
  render();
}

function render() {
  if (!state.document) return;
  if (manualDrag) {
    renderDeferred = true;
    return;
  }

  const query = searchInput.value;
  const matched = filterBookmarks(state.document, query);

  const manual = sortInput.value === 'manual';
  if (manual) {
    const normalized = normalizeManualOrder(state.document.bookmarks, manualOrder);
    if (
      normalized.length !== manualOrder.length ||
      normalized.some((id, at) => id !== manualOrder[at])
    ) {
      manualOrder = normalized;
      writeManualOrder(normalized);
    }
  }
  list.dataset.manual = manual ? 'true' : 'false';
  if (groupInput) groupInput.value = groupMode;
  buildCategoryOptions();

  const grouped = categoryView === 'group';
  const filterKey = categoryFilterKey();
  const visible =
    filterKey === null
      ? matched
      : matched.filter((bookmark) => categoryKey(bookmark.category) === filterKey);
  list.dataset.grouped = grouped ? 'true' : 'false';

  /* The list view is a table, so it gets a header. Pills view hides it with CSS. */
  const head = el('li', { class: 'row row-head' }, [
    el('span', { 'aria-hidden': 'true' }),
    el('span', { text: t('Name') }),
    el('span', { text: t('Address') }),
    /* The number counts uses, not clicks: a bookmark opened from the browser's own list rises too. */
    el('span', { class: 'clicks', text: t('Visits') }),
    el('span', { class: 'row-when', text: t('Last used') }),
    /* The last cell holds the row's buttons; it is not a column with a name. */
    el('span', { 'aria-hidden': 'true' })
  ]);

  /* Manual order is a flat list on purpose: an order is kept per row, so it has no tree to sit in. */
  const rows = manual
    ? sortBookmarks({ ...state.document, bookmarks: visible }, 'manual', manualOrder).map(rowFor)
    : vaultTreeRows(visible);
  list.replaceChildren(head, ...rows);

  empty.hidden = visible.length !== 0;
  /* A search that matches nothing is not an empty vault: saying "Nothing here yet" under a query suggested the list
     had been lost, and offered an import for a list that is there. */
  const searching = query.trim() !== '';
  const nothingYet = state.document.bookmarks.length === 0 && !searching;
  const categoryEmpty = !searching && !nothingYet && visible.length === 0;
  /* A calm card, with a mark that says which kind of nothing this is: a vault with no bookmarks, or a
     search that found none. The sentence and the first-run action below are unchanged. */
  empty.replaceChildren(
    el('span', { class: 'empty-mark' }, [icon(nothingYet || categoryEmpty ? 'bookmark' : 'search')]),
    el('span', {
      class: 'empty-sentence',
      text: nothingYet
        ? t('Nothing here yet. If you have an export file, import it from Settings.')
        : searching
          ? t("No bookmark matches “${query.trim()}”.", ["No bookmark matches “","”."], [query.trim()])
          : t('No bookmark in this category.')
    })
  );
  /* The first screen people see carries the action itself, instead of naming a control somewhere above it. */
  if (nothingYet) {
    const start = el('button', { class: 'button button-primary', type: 'button', text: t('Add a bookmark') });
    start.addEventListener('click', () => setAddForm(true));
    empty.append(start);
    /* A first-run fact with no control: Sync is optional, and the server is the part that may want a code. */
    empty.append(
      el('span', {
        class: 'field-hint',
        text: t('Sync across devices is optional — a server may ask for an invite code.')
      })
    );
  }

  renderCollected();
  applyListRoles();
  updateStatusLine();
  updateViewHint(visible.length);
  applyCollapsed();
}

/* --------------------------------------------------------- collected (the extension) */

/* The extension is optional, so every answer can be nothing at all: a request that resolves to null means no
   extension, or one that is disabled, and the section stays hidden rather than announcing an absence. */
const collectorBridge = createBridge();
const visitStore = createVisitStore();
let collectedSnapshot = null;
let collectedVisits = [];
let collectedLegacyRows = [];
/* The counted rows the extension still carries; the migrated ones live in the visit store beside the log. */
let collectedExtensionLegacy = [];
let collectedTimer = null;

/**
 * An extension's earlier-count rows (either bridge version) as earlier-count slots for this device: counts only,
 * never visits. Rows without a source are this device's extension buffer, the same source the old snapshot used.
 */
async function legacyRowsFromExtension(items) {
  const here = deviceId();
  return normalizeEarlierRows(
    (Array.isArray(items) ? items : []).map((item) => ({
      url: item?.url,
      source: typeof item?.source === 'string' && item.source !== '' ? item.source : `ext:${here}`,
      visits: item?.visits,
      firstSeenAt: item?.firstSeenAt,
      lastSeenAt: item?.lastSeenAt
    }))
  );
}

/** Reload the combined earlier-count rows for the section and the bookmark counts. */
async function refreshLegacyRows() {
  const stored = await visitStore.legacyAll().catch(() => []);
  collectedLegacyRows = combineLegacyRows(stored, collectedExtensionLegacy, `ext:${deviceId()}`);
}

/**
 * Move the counts an older vault document carried into the device's earlier-count rows.
 *
 * A bookmark written before counts were derived stored its uses on the record: `clickCount` plus one slot per device
 * (`uses`), or a single legacy `openCount`. Those numbers are history this device really saw and cannot be rebuilt
 * from a visit log that never existed for them, so they are kept once as an earlier-count row for the address
 * (the same shape the extension's pre-visit rows have) and the record itself becomes a marker. The write comes first:
 * a device whose local store refuses keeps the fields on the document rather than losing the counts.
 */
function bookmarkHasOldCounts(bookmark) {
  if (!bookmark || typeof bookmark !== 'object') return false;
  const hasSlots = bookmark.uses && typeof bookmark.uses === 'object' && !Array.isArray(bookmark.uses);
  return hasSlots || 'clickCount' in bookmark || 'openCount' in bookmark || 'lastClickedAt' in bookmark;
}

/**
 * The slot rows an old bookmark's saved counts stand for.
 *
 * Each number keeps the name of the counter it came from: a device's `uses` slot, the old `clickCount`, or the single
 * `openCount` a build before slots wrote. Merging is per source, so two devices' counts add and a copy of the same
 * source keeps the larger number.
 */
function legacySlotsOf(bookmark) {
  const slots = [];
  if (!bookmark || typeof bookmark !== 'object') return slots;
  const hasSlots = bookmark.uses && typeof bookmark.uses === 'object' && !Array.isArray(bookmark.uses);
  const clickCount = Number.isInteger(bookmark.clickCount) && bookmark.clickCount > 0 ? bookmark.clickCount : 0;
  if (clickCount > 0) slots.push({ source: 'click', visits: clickCount });
  let used = 0;
  if (hasSlots) {
    for (const [device, count] of Object.entries(bookmark.uses)) {
      if (typeof device === 'string' && device !== '' && Number.isInteger(count) && count > 0) {
        slots.push({ source: `uses:${device}`, visits: count });
        used += count;
      }
    }
  }
  const openCount = Number.isInteger(bookmark.openCount) && bookmark.openCount > 0 ? bookmark.openCount : 0;
  if (used === 0 && openCount > 0) slots.push({ source: 'open', visits: openCount });
  return slots;
}

/** What an old document and an old visit database would change, before anything is written. */
function legacyMigrationReport(document, oldVisitRows) {
  const report = { bookmarks: 0, uses: 0, oldVisits: Array.isArray(oldVisitRows) ? oldVisitRows.length : 0 };
  for (const bookmark of Array.isArray(document?.bookmarks) ? document.bookmarks : []) {
    if (!bookmarkHasOldCounts(bookmark)) continue;
    report.bookmarks += 1;
    for (const slot of legacySlotsOf(bookmark)) report.uses += slot.visits;
  }
  report.needed = report.bookmarks > 0 || report.oldVisits > 0;
  return report;
}

let olderCopyNoticeShown = false;
let olderCopyNoticePending = false;

/**
 * Tell the person that a server copy came from an older build. The counts were already kept as earlier-visit slots by
 * the time this runs; the message names that and tells them to update any browser still on the old build, which
 * cannot display the new counts. One notice per session, and it waits for any open dialog rather than replacing it.
 */
function noticeOlderCopy(report) {
  if (report.bookmarks === 0 || olderCopyNoticeShown || olderCopyNoticePending) return;
  olderCopyNoticePending = true;
  const show = () => {
    if (olderCopyNoticeShown) return;
    if (!state.key) {
      olderCopyNoticePending = false;
      return;
    }
    if (activeModal) {
      setTimeout(show, 400);
      return;
    }
    olderCopyNoticePending = false;
    olderCopyNoticeShown = true;
    let settled = false;
    let notice = null;
    notice = openModal({
      title: t('An older copy is on the server'),
      body: [
        el('p', {
          class: 'modal-note',
          text: t(
            'The server copy carried saved counts on ${count} bookmarks from an older version. Those counts were kept as earlier-visit totals on this device and written back in the new shape.',
            ['The server copy carried saved counts on ', ' bookmarks from an older version. Those counts were kept as earlier-visit totals on this device and written back in the new shape.'],
            [report.bookmarks]
          )
        }),
        el('p', {
          class: 'modal-note',
          text: t('If another browser is signed in to this vault, update it before making changes there. An older build does not show these earlier counts.')
        })
      ],
      actions: [
        el('button', {
          class: 'button button-primary',
          type: 'button',
          text: t('Continue'),
          onclick: () => {
            settled = true;
            notice.close();
          }
        })
      ],
      dismissible: false,
      /* Another dialog opening over this one closes it programmatically. That is not the person reading it, so put it
         back in the queue once the other dialog is gone; only Continue or a lock ends it. */
      onClose: () => {
        if (settled) return;
        olderCopyNoticeShown = false;
        olderCopyNoticePending = false;
        if (state.key) noticeOlderCopy(report);
      }
    });
  };
  setTimeout(show, 500);
}

function legacySlotsFromDocument(document) {
  const rows = [];
  for (const bookmark of Array.isArray(document?.bookmarks) ? document.bookmarks : []) {
    if (!bookmarkHasOldCounts(bookmark)) continue;
    const firstSeenAt = typeof bookmark.createdAt === 'string' ? bookmark.createdAt : null;
    const lastSeenAt = typeof bookmark.lastClickedAt === 'string' ? bookmark.lastClickedAt : null;
    for (const slot of legacySlotsOf(bookmark)) {
      rows.push({ url: bookmark.url, source: slot.source, visits: slot.visits, firstSeenAt, lastSeenAt });
    }
  }
  return normalizeEarlierRows(rows);
}

async function harvestLegacyCounts(document) {
  if (!document || typeof document !== 'object' || !Array.isArray(document.bookmarks)) return document;

  const rows = [];
  let changed = false;
  const cleaned = [];

  for (const bookmark of document.bookmarks) {
    if (!bookmark || typeof bookmark !== 'object') {
      cleaned.push(bookmark);
      continue;
    }
    if (!bookmarkHasOldCounts(bookmark)) {
      cleaned.push(bookmark);
      continue;
    }
    const firstSeenAt = typeof bookmark.createdAt === 'string' ? bookmark.createdAt : null;
    const lastSeenAt = typeof bookmark.lastClickedAt === 'string' ? bookmark.lastClickedAt : null;
    for (const slot of legacySlotsOf(bookmark)) {
      rows.push({ url: bookmark.url, source: slot.source, visits: slot.visits, firstSeenAt, lastSeenAt });
    }
    const {
      uses: _uses,
      clickCount: _clickCount,
      openCount: _openCount,
      lastClickedAt: _lastClickedAt,
      ...rest
    } = bookmark;
    cleaned.push(rest);
    changed = true;
  }

  if (!changed) return document;

  if (rows.length > 0) {
    try {
      /* A row written before sources existed is the aggregate of the old document's counts for that address. Once
         the slots are written, the aggregate is dropped when it covers no more than they do; `combineLegacyRows`
         keeps the larger of the two either way, so a stale aggregate can never be added on top of its own slots. */
      const existing = await visitStore.legacyAll();
      const slotTotals = new Map();
      for (const row of rows) {
        slotTotals.set(row.url, (slotTotals.get(row.url) ?? 0) + row.visits);
      }
      const superseded = existing
        .filter((row) => row.source === 'legacy' && slotTotals.has(row.url) && slotTotals.get(row.url) >= row.visits)
        .map((row) => ({ url: row.url, source: 'legacy' }));
      /* Write the slots first: if that write is refused the aggregate is still there and the document keeps its
         fields; both present is safe because `combineLegacyRows` takes the larger of the two, never their sum. */
      await visitStore.mergeLegacy(rows);
      if (superseded.length > 0) await visitStore.removeLegacy(superseded);
      await refreshLegacyRows();
      scheduleVisitSync();
    } catch {
      /* The local store refused: keep the record as it came so the counts are not lost before they can be kept. */
      return document;
    }
  }
  return { ...document, bookmarks: cleaned };
}

/** Read a document from a sealed source: the URL rule first, then the earlier counts an old build stored on records. */
async function readDocument(raw) {
  const { document, dropped } = sanitizeDocument(raw);
  return { document: await harvestLegacyCounts(document), dropped };
}

/**
 * Run the old-counts migration for a document that was opened, then check what was written before trusting it.
 *
 * Nothing here saves the vault record or deletes the old visit database until the slots and visits have been read
 * back. Any refusal throws and leaves the stored vault document and the old visit rows where they were; the slot and
 * visit rows already written are idempotent, so a retry or a start-from-backup reaches the same state.
 */
async function performLegacyMigration(document, { oldRows = [], foldOld = true } = {}) {
  const expected = legacySlotsFromDocument(document);
  const migrated = await harvestLegacyCounts(document);
  if (Array.isArray(migrated?.bookmarks) && migrated.bookmarks.some(bookmarkHasOldCounts)) {
    const failed = new Error(t('The saved counts could not be written to this device. Nothing in your vault was replaced.'));
    failed.code = 'MIGRATION_FAILED';
    throw failed;
  }

  if (expected.length > 0) {
    const held = new Map(
      normalizeEarlierRows(await visitStore.legacyAll()).map((row) => [`${row.url}\u0000${row.source}`, row.visits])
    );
    for (const row of expected) {
      if ((held.get(`${row.url}\u0000${row.source}`) ?? 0) < row.visits) {
        const failed = new Error(t('The saved counts could not be verified after writing. Nothing in your vault was replaced.'));
        failed.code = 'MIGRATION_FAILED';
        throw failed;
      }
    }
  }

  if (foldOld && Array.isArray(oldRows) && oldRows.length > 0) {
    /* A row from the old database without a profile name is this device's visit, the same name the backup history
       gives it; keeping the two shapes equal is what lets a restored backup recognise the visit already folded. */
    const here = deviceId();
    const folding = oldRows.map((row) => ({
      ...row,
      profileId: typeof row.profileId === 'string' && row.profileId !== '' ? row.profileId : here
    }));
    await visitStore.merge(folding);
    const stored = await visitStore.all();
    const held = new Set(stored.map((visit) => `${visit.url}\u0000${visit.visitedMs}`));
    for (const row of oldRows) {
      if (!held.has(`${row.url}\u0000${row.visitedMs}`)) {
        const failed = new Error(t('The old visit history could not be verified after writing. Nothing in your vault was replaced.'));
        failed.code = 'MIGRATION_FAILED';
        throw failed;
      }
    }
    await deleteLegacyVisitDatabase();
  }

  return { document: migrated, folded: foldOld ? oldRows.length : 0 };
}

/**
 * Check a saved backup file against the vault and collected history open on this device right now.
 *
 * The file is read locally. The vault comparison uses the same seal-safe shape the backup wrote (pictures are this
 * device's and are kept out of it); the collected history is compared by `compareHistory`, so a new visit taken
 * after the export is reported as a mismatch and the person is asked for a fresh file.
 */
async function verifyProfileBackup(text, { document, key, accountId }) {
  const liveHistory = await profileHistory();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: t('That file is not a backup this page can read.') };
  }

  let backupDocument = null;
  let backupHistory = null;
  if (parsed?.format === PROFILE_SEALED_FORMAT) {
    try {
      const parsedSealed = parseSealedBackup(parsed);
      if (!parsedSealed.historyBox) throw new Error(t('that backup carries no collected history'));
      backupDocument = await openVault(key, parsedSealed.sealed, accountId, parsedSealed.sealed.at ?? 1, {
        allowLegacy: parsedSealed.sealed.at === undefined
      });
      backupHistory = await openHistory(key, parsedSealed.historyBox, accountId);
    } catch (error) {
      const message = clean(error?.message ?? '');
      return {
        ok: false,
        message: /not a sealed|carries no|JSON/i.test(message)
          ? t('That file is not a profile backup made here.')
          : t('That backup could not be opened with this vault’s phrase.')
      };
    }
  } else if (parsed?.format === PROFILE_PLAIN_FORMAT) {
    if (!parsed.document || typeof parsed.document !== 'object' || !Array.isArray(parsed.document.bookmarks)) {
      return { ok: false, message: t('That file is not a profile backup made here.') };
    }
    backupDocument = parsed.document;
    backupHistory = normalizeHistory(parsed.history);
  } else {
    return { ok: false, message: t('That file is not a profile backup made here.') };
  }

  if (fingerprint(documentForSeal(backupDocument)) !== fingerprint(documentForSeal(document))) {
    return {
      ok: false,
      message: t('The vault in this file does not match the vault on this device. Download a fresh backup and choose it again.')
    };
  }

  const history = compareHistory(backupHistory, liveHistory);
  if (!history.matches) {
    const missing =
      history.visits.missingFromCurrent + history.earlier.missingFromCurrent + history.earlier.changed;
    const added = history.visits.newSinceBackup + history.earlier.newSinceBackup;
    return {
      ok: false,
      message: t(
        "The collected history in this file does not match this device (${missing} supplied here, ${added} new since the file was written). Download a fresh backup and choose it again.",
        ['The collected history in this file does not match this device (', ' supplied here, ', ' new since the file was written). Download a fresh backup and choose it again.'],
        [missing, added]
      )
    };
  }

  return {
    ok: true,
    kind: parsed.format === PROFILE_SEALED_FORMAT ? 'sealed' : 'plain',
    document: backupDocument,
    history: backupHistory,
    counts: {
      visits: history.visits.backedUp,
      earlier: history.earlier.backedUp
    }
  };
}

/**
 * The informed migration sheet for a vault written by an older build.
 *
 * Explain → download a sealed or plain backup (both carry the whole profile) and confirm it → choose the saved file
 * and verify it against the vault and collected history → migrate with read-back checks → report success. A refused
 * step stays on the failure screen with Try again, Start fresh from backup and Stay locked; nothing is saved to the
 * vault record by the sheet itself. Resolves with `{ document, migrated }` to open, or null to stay locked.
 */
async function runMigrationWizard({ document, key, accountId, sealed }) {
  const oldRows = await readLegacyVisitRows().catch(() => []);
  const report = legacyMigrationReport(document, oldRows);
  if (!report.needed) return { document, migrated: false };

  let verifiedBackup = null;
  let downloaded = { sealed: null, plain: null };
  let migratedDocument = null;

  const makeButton = (label, onClick, { className = 'button button-quiet', disabled = false } = {}) => {
    const button = el('button', { class: className, type: 'button', text: label });
    button.disabled = disabled;
    button.addEventListener('click', onClick);
    return button;
  };
  const paragraph = (text) => el('p', { class: 'modal-note', text });
  const actions = (...buttons) => el('div', { class: 'modal-actions' }, buttons);

  /* ---- explain ---- */
  const explainList = el('ul', { class: 'modal-note' }, [
    ...(report.bookmarks > 0
      ? [
          el('li', {
            text: t(
              "${count} bookmarks carry saved counts (${uses} uses). Those counts become earlier-visit totals per address; no visit times are made up.",
              ['', ' bookmarks carry saved counts (', ' uses). Those counts become earlier-visit totals per address; no visit times are made up.'],
              [report.bookmarks, report.uses]
            )
          })
        ]
      : []),
    ...(report.oldVisits > 0
      ? [
          el('li', {
            text: t(
              "${count} rows from the old visit database move into this device’s visit log.",
              ['', ' rows from the old visit database move into this device’s visit log.'],
              [report.oldVisits]
            )
          })
        ]
      : []),
    el('li', {
      text: t('Bookmarks, names, categories, settings, your phrase and sync stay as they are. No account is created or changed.')
    }),
    el('li', {
      text: t('Other browser profiles keep their own collected history. Open this page in each profile to back it up and migrate it.')
    })
  ]);
  const explainStep = el('section', {}, [
    paragraph(t('This vault was written by an older version. Look at what will move, keep a backup, then migrate.')),
    explainList,
    paragraph(t('A backup file is the only copy if something goes wrong.')),
    actions(
      makeButton(t('Stay locked'), () => finish(null)),
      makeButton(t('Continue'), () => showStep('backup'), { className: 'button button-primary' })
    )
  ]);

  /* ---- backup ---- */
  let backupStatus = paragraph(t('No backup downloaded yet.'));
  const savedBox = el('input', { type: 'checkbox', id: 'migration-saved', disabled: true });
  const savedLabel = el('label', { class: 'modal-note', for: 'migration-saved' }, [
    savedBox,
    el('span', { text: t(' I have saved this backup file') })
  ]);
  const continueBackupButton = makeButton(t('Continue to verify'), () => showStep('verify'), {
    className: 'button button-primary',
    disabled: true
  });
  const refreshBackupGate = () => {
    savedBox.disabled = downloaded.sealed === null && downloaded.plain === null;
    continueBackupButton.disabled = !(savedBox.checked && (downloaded.sealed !== null || downloaded.plain !== null));
  };
  savedBox.addEventListener('change', refreshBackupGate);

  const downloadSealed = makeButton(
    t('Download sealed backup'),
    async () => {
      try {
        const history = await profileHistory();
        const historyBox = await sealHistory(key, history, accountId);
        const envelope = exportSealedProfile(sealed, historyBox);
        const name = `bookmarks-backup-${today()}.json`;
        download(name, JSON.stringify(envelope, null, 2), 'application/json');
        downloaded.sealed = name;
        backupStatus.textContent = t(
          'Saved ${name}. It is encrypted with your phrase and carries this vault and this profile’s collected history.',
          ['Saved ', '. It is encrypted with your phrase and carries this vault and this profile’s collected history.'],
          [name]
        );
        refreshBackupGate();
        track('bm:export', 'sealed');
      } catch (error) {
        backupStatus.textContent = t(
          'Could not write the backup: ${reason}',
          ['Could not write the backup: ', ''],
          [clean(error?.message ?? '')]
        );
      }
    },
    { className: 'button button-primary' }
  );

  const downloadPlain = makeButton(t('Download plain text backup'), async () => {
    try {
      const history = await profileHistory();
      const envelope = exportPlainProfile(documentForSeal(document), history);
      const name = `bookmarks-${today()}.json`;
      download(name, JSON.stringify(envelope, null, 2), 'application/json');
      downloaded.plain = name;
      backupStatus.textContent = t(
        'Saved ${name}. It is not encrypted; anyone who opens it can read it. It carries this vault and this profile’s collected history.',
        ['Saved ', '. It is not encrypted; anyone who opens it can read it. It carries this vault and this profile’s collected history.'],
        [name]
      );
      refreshBackupGate();
      track('bm:export', 'plain');
    } catch (error) {
      backupStatus.textContent = t(
        'Could not write the backup: ${reason}',
        ['Could not write the backup: ', ''],
        [clean(error?.message ?? '')]
      );
    }
  });

  const backupStep = el('section', {}, [
    paragraph(
      t('Download one backup file before changing anything. Both choices carry this browser profile’s vault and collected history: the visit log, earlier counts and any rows the extension holds.')
    ),
    actions(downloadSealed, downloadPlain),
    backupStatus,
    savedLabel,
    actions(
      makeButton(t('Back'), () => showStep('explain')),
      makeButton(t('Stay locked'), () => finish(null)),
      continueBackupButton
    )
  ]);

  /* ---- verify ---- */
  const verifyResult = el('p', { class: 'modal-note', role: 'status', 'aria-live': 'polite' });
  const migrateButton = makeButton(t('Migrate now'), () => void migrate(), {
    className: 'button button-primary',
    disabled: true
  });
  const chooseBackupButton = makeButton(t('Choose backup file'), async () => {
    const file = await pickFile('.json,application/json');
    if (!file) return;
    verifyResult.textContent = t('Checking the backup file…');
    verifiedBackup = null;
    migrateButton.disabled = true;
    let checked;
    try {
      checked = await verifyProfileBackup(await file.text(), { document, key, accountId });
    } catch {
      checked = { ok: false, message: t('That backup could not be checked. Try choosing it again.') };
    }
    if (!checked.ok) {
      verifyResult.textContent = checked.message;
      return;
    }
    verifiedBackup = checked;
    verifyResult.textContent = t(
      'Backup matches this vault (${bookmarks} bookmarks) and this profile’s collected history (${visits} visits, ${earlier} earlier counts).',
      ['Backup matches this vault (', ' bookmarks) and this profile’s collected history (', ' visits, ', ' earlier counts).'],
      [(document.bookmarks ?? []).length, checked.counts.visits, checked.counts.earlier]
    );
    migrateButton.disabled = false;
  });
  const verifyStep = el('section', {}, [
    paragraph(t('Check the file you saved. It is read on this device and nothing is uploaded.')),
    actions(chooseBackupButton),
    verifyResult,
    actions(
      makeButton(t('Back'), () => {
        verifiedBackup = null;
        migrateButton.disabled = true;
        verifyResult.textContent = '';
        showStep('backup');
      }),
      makeButton(t('Stay locked'), () => finish(null)),
      migrateButton
    )
  ]);

  /* ---- working ---- */
  const workingText = paragraph(t('Migrating…'));
  const workingStep = el('section', {}, [workingText]);

  /* ---- success ---- */
  const successBody = el('div', {});
  const successStep = el('section', {}, [successBody]);

  /* ---- failure ---- */
  const failureText = paragraph('');
  const retryButton = makeButton(t('Try again'), () => void migrate(), { className: 'button button-primary' });
  const freshButton = makeButton(t('Start fresh from backup'), () => void startFresh(), {});
  const failureStep = el('section', {}, [
    failureText,
    paragraph(t('Nothing in your vault was replaced, and your backup file is untouched.')),
    actions(
      makeButton(t('Stay locked'), () => finish(null)),
      freshButton,
      retryButton
    )
  ]);

  const steps = {
    explain: explainStep,
    backup: backupStep,
    verify: verifyStep,
    working: workingStep,
    success: successStep,
    failed: failureStep
  };

  let modal = null;
  let resolveWizard = null;
  const titleFor = (name) =>
    name === 'backup'
      ? t('Back up before migrating')
      : name === 'verify'
        ? t('Check your backup file')
        : name === 'working'
          ? t('Migrating…')
          : name === 'success'
            ? t('Migration complete')
            : name === 'failed'
              ? t('Migration failed')
              : t('Migrate this vault?');

  function showStep(name) {
    for (const [keyName, node] of Object.entries(steps)) node.hidden = keyName !== name;
    if (modal) {
      const titleNode = modal.dialog.querySelector('.modal-title');
      if (titleNode) titleNode.textContent = titleFor(name);
    }
  }

  function finish(result) {
    if (resolveWizard === null) return;
    const done = resolveWizard;
    resolveWizard = null;
    modal?.close();
    done(result);
  }

  function showSuccess({ bookmarks, uses, oldVisits }) {
    successBody.replaceChildren(
      ...(bookmarks > 0
        ? [
            paragraph(
              t(
                'Moved ${uses} earlier counts across ${bookmarks} bookmarks into earlier-visit totals.',
                ['Moved ', ' earlier counts across ', ' bookmarks into earlier-visit totals.'],
                [uses, bookmarks]
              )
            )
          ]
        : []),
      ...(oldVisits > 0
        ? [
            paragraph(
              t(
                'Folded ${visits} rows from the old visit database into the visit log.',
                ['Folded ', ' rows from the old visit database into the visit log.'],
                [oldVisits]
              )
            )
          ]
        : []),
      paragraph(t('Your vault, phrase, account and sync were not changed. The backup file is yours to keep.')),
      actions(makeButton(t('Open vault'), () => finish({ document: migratedDocument, migrated: true }), { className: 'button button-primary' }))
    );
    showStep('success');
  }

  async function migrate() {
    showStep('working');
    try {
      const result = await performLegacyMigration(document, { oldRows, foldOld: true });
      migratedDocument = result.document;
      showSuccess({ bookmarks: report.bookmarks, uses: report.uses, oldVisits: report.oldVisits });
    } catch (error) {
      failureText.textContent = t(
        'Migration failed: ${reason}',
        ['Migration failed: ', ''],
        [clean(error?.message ?? t('Something went wrong.'))]
      );
      freshButton.disabled = verifiedBackup === null;
      retryButton.disabled = false;
      showStep('failed');
    }
  }

  async function startFresh() {
    if (verifiedBackup === null) return;
    showStep('working');
    try {
      /* Merge the verified backup's history instead of clearing first: anything collected since verification stays
         where it is, the restore is idempotent, and a refusal cannot empty a store. The old visit database's rows are
         already in the verified history, so the database can go once they are restored. */
      const fresh = sanitizeDocument(verifiedBackup.document).document;
      await restoreHistory(verifiedBackup.history);
      await deleteLegacyVisitDatabase();
      const result = await performLegacyMigration(fresh, { oldRows: [], foldOld: false });
      migratedDocument = result.document;
      const freshReport = legacyMigrationReport(fresh, []);
      showSuccess({ bookmarks: freshReport.bookmarks, uses: freshReport.uses, oldVisits: report.oldVisits });
    } catch (error) {
      failureText.textContent = t(
        'Starting fresh from the backup failed: ${reason}',
        ['Starting fresh from the backup failed: ', ''],
        [clean(error?.message ?? t('Something went wrong.'))]
      );
      freshButton.disabled = false;
      retryButton.disabled = false;
      showStep('failed');
    }
  }

  return new Promise((resolve) => {
    resolveWizard = resolve;
    modal = openModal({
      title: t('Migrate this vault?'),
      body: [explainStep, backupStep, verifyStep, workingStep, successStep, failureStep],
      dismissible: false
    });
    showStep('explain');
  });
}

/** What the section would draw, in one string: the same answer must not repaint the list. */
function collectedKey(snapshot) {
  const local = `${collectedVisits.length}|${collectedLegacyRows.reduce((sum, row) => sum + (row.visits ?? 0), 0)}`;
  /* A browser without the extension draws only the page's own log, so its size is the whole shape of the answer:
     a constant 'none' left an import or a cleared list unpainted until the next reload. */
  if (snapshot === null) return `none|${local}`;

  /* The settings are part of the shape of what is drawn, not only of what is counted: switching collection on or off
     changes whether the section appears at all, and the section used to stay as it was until the page was reloaded. */
  return `${snapshot.policy?.enabled === true ? 'on' : 'off'}|${(snapshot.visits ?? []).length}|${local}`;
}

let collectedFingerprint = null;

/**
 * Move the extension's totals onto the bookmarks the vault already holds.
 *
 * A saved bookmark keeps counting when it is opened from the browser's own bookmarks or history, because the
 * extension counts the address and not the route. Returns whether anything moved, which is what tells the page to
 * repaint the vault as well as the section.
 */
/** This device's visits per address, from the visit log the page holds (the extension's rows and its own). */
function visitCountsByUrl() {
  const counts = new Map();
  for (const visit of collectedVisits) {
    if (!visit || typeof visit.url !== 'string') continue;
    counts.set(visit.url, (counts.get(visit.url) ?? 0) + 1);
  }
  return [...counts].map(([url, visits]) => ({ url, visits }));
}

/** One list of visits, oldest first: the extension's rows and the ones this page made itself. */
function mergeVisits(...lists) {
  return lists.flat().sort((left, right) => left.visitedMs - right.visitedMs);
}

/**
 * The collected history this browser profile holds, in the backup shape.
 *
 * A backup has to carry both halves of what a person would lose: the vault document, and everything the collection
 * gathered beside it — the page's own visit log, its earlier-count rows, any old unmigrated visit database, and the
 * extension's buffer. The old database is read before the store folds it, so a backup taken before a migration still
 * contains the rows it is about to move.
 */
async function profileHistory() {
  const oldVisits = await readLegacyVisitRows().catch(() => []);
  const pageVisits = await visitStore.all().catch(() => []);
  const earlier = [...(await visitStore.legacyAll().catch(() => []))];

  let extensionRows = [];
  const reply = await collectorBridge.backup();
  if (reply?.ok === true && Array.isArray(reply.items)) extensionRows = reply.items;
  else if (Array.isArray(collectedSnapshot?.visits)) {
    extensionRows = [
      ...(Array.isArray(collectedSnapshot.legacy) ? collectedSnapshot.legacy : []),
      ...collectedSnapshot.visits
    ];
  }

  const here = deviceId();
  const visits = [];
  const addVisit = (visit, fallbackProfile) => {
    if (!visit || typeof visit !== 'object' || typeof visit.url !== 'string' || !Number.isFinite(visit.visitedMs)) {
      return;
    }
    const profileId =
      typeof visit.profileId === 'string' && visit.profileId !== '' ? visit.profileId : fallbackProfile;
    visits.push({ url: visit.url, visitedMs: visit.visitedMs, ...(profileId === '' ? {} : { profileId }) });
  };
  for (const visit of pageVisits) addVisit(visit, here);
  for (const visit of oldVisits) addVisit(visit, here);

  const extensionVisits = [];
  const extensionEarlier = [];
  for (const row of extensionRows) {
    if (!row || typeof row !== 'object') continue;
    if (Number.isFinite(row.visitedMs)) {
      extensionVisits.push({ url: row.url, visitedMs: row.visitedMs, profileId: here });
    } else if (typeof row.url === 'string') {
      extensionEarlier.push({
        ...row,
        source:
          typeof row.source === 'string' && row.source !== '' ? row.source : `ext:${here}`
      });
    }
  }

  return normalizeHistory({
    visits,
    earlier,
    extension: { visits: extensionVisits, earlier: extensionEarlier }
  });
}

/**
 * Put a backup's or import file's collected history back into this device's stores.
 *
 * Visits are appended by (profile, address, moment) and earlier-count rows merged by address, so the same file
 * restored twice changes nothing. Returns what was added and what the device already held, for the sentence a
 * person reads afterwards.
 */
async function restoreHistory(raw) {
  /* A file written before extension rows carried a source gets one before validation, so its counts stay a separate
     extension slot instead of folding into the old-document aggregate. */
  const prepared =
    raw && typeof raw === 'object' && Array.isArray(raw.extension?.earlier)
      ? {
          ...raw,
          extension: {
            ...raw.extension,
            earlier: raw.extension.earlier.map((row) =>
              row && typeof row === 'object' && (typeof row.source !== 'string' || row.source === '')
                ? { ...row, source: 'ext:backup' }
                : row
            )
          }
        }
      : raw;
  const history = normalizeHistory(prepared);
  const extension = history.extension;
  const extensionVisits = extension.visits;
  const extensionEarlier = extension.earlier;
  const earlierRows = normalizeEarlierRows([...history.earlier, ...extensionEarlier]);
  if (history.visits.length === 0 && earlierRows.length === 0 && extensionVisits.length === 0) return null;

  const here = deviceId();
  const keyOf = (visit) => `${visit.profileId ?? ''}|${visit.url}|${visit.visitedMs}`;
  let addedVisits = 0;
  let duplicateVisits = 0;
  let addedEarlier = 0;
  let duplicateEarlier = 0;
  let addedExtension = 0;
  let duplicateExtension = 0;
  let skippedExtension = 0;

  const before = new Set((await visitStore.all().catch(() => [])).map(keyOf));
  const incoming = history.visits.map((visit) => ({ ...visit, profileId: visit.profileId || here }));
  const fresh = incoming.filter((visit) => !before.has(keyOf(visit)));
  if (fresh.length > 0) await visitStore.merge(fresh);
  addedVisits += fresh.length;
  duplicateVisits += incoming.length - fresh.length;
  if (earlierRows.length > 0) {
    const held = new Map(
      (await visitStore.legacyAll().catch(() => [])).map((row) => [`${row.url}\u0000${row.source}`, row])
    );
    for (const row of earlierRows) {
      const beforeRow = held.get(`${row.url}\u0000${row.source}`);
      if (beforeRow) {
        const mergedVisits = Math.max(beforeRow.visits, row.visits);
        const mergedFirst = [beforeRow.firstSeenAt, row.firstSeenAt].filter(Boolean).sort()[0] ?? null;
        const mergedLast = [beforeRow.lastSeenAt, row.lastSeenAt].filter(Boolean).sort().pop() ?? null;
        const unchanged =
          beforeRow.visits === mergedVisits &&
          (beforeRow.firstSeenAt ?? null) === mergedFirst &&
          (beforeRow.lastSeenAt ?? null) === mergedLast;
        if (unchanged) duplicateEarlier += 1;
        else addedEarlier += 1;
      } else {
        addedEarlier += 1;
      }
    }
    await visitStore.mergeLegacy(earlierRows);
  }

  if (extensionVisits.length > 0) {
    let reply = null;
    try {
      reply = await collectorBridge.restore(
        extensionVisits.map((visit) => ({ url: visit.url, visitedMs: visit.visitedMs }))
      );
    } catch {
      reply = null;
    }
    if (reply?.ok === true && reply.counts && Number.isInteger(reply.counts.added)) {
      addedExtension += reply.counts.added + (Number.isInteger(reply.counts.merged) ? reply.counts.merged : 0);
      duplicateExtension += Number.isInteger(reply.counts.duplicate) ? reply.counts.duplicate : 0;
      skippedExtension += Number.isInteger(reply.counts.skipped) ? reply.counts.skipped : 0;
    } else {
      /* No extension here (or one that refused): the visits stay in this page's own log, so the file still restores
         both halves of the history on a browser without the companion installed. */
      const fallback = extensionVisits.map((visit) => ({ ...visit, profileId: visit.profileId || here }));
      const after = new Set((await visitStore.all().catch(() => [])).map(keyOf));
      const freshFallback = fallback.filter((visit) => !after.has(keyOf(visit)));
      if (freshFallback.length > 0) await visitStore.merge(freshFallback);
      addedVisits += freshFallback.length;
      duplicateVisits += fallback.length - freshFallback.length;
    }
  }

  await refreshLegacyRows().catch(() => {});
  scheduleVisitSync();
  const added = addedVisits + addedEarlier + addedExtension;
  const duplicate = duplicateVisits + duplicateEarlier + duplicateExtension;
  return { added, duplicate, skipped: skippedExtension, earlier: addedEarlier };
}

/**
 * Record a visit the vault page made itself: a bookmark opened from the list, or one added by hand.
 *
 * While the collector is counting this browser the page load is already a visit the extension writes, so the page
 * does not add a second one beside it.
 */
async function recordManualVisit(url, { onlyIfNone = false } = {}) {
  if (!state.document) return;
  if (onlyIfNone && collectedVisits.some((visit) => visit.url === url)) return;
  const visit = { url, visitedMs: Date.now(), profileId: deviceId() };
  await visitStore.merge([visit]);
  collectedVisits = mergeVisits(collectedVisits, [visit]);
  if (insightsPageOpen) drawInsights();
  /* The vault's own counts, last-used dates and visit orders are derived from this list, so the list is redrawn too —
     a visit written here used to leave the row reading its old count until some other render. */
  render();
  scheduleVisitSync();
}

/* --------------------------------------------------------- visits sync (sealed chunks) */

/* Visits sync only while sync is on: the local log stays this device's until then. The chunks are sealed under the
   vault key, appended in order, and the server holds nothing but the ciphertext, its sequence number and arrival. */
let visitSyncTimer = null;
let visitSyncBusy = false;
const VISIT_PUSH_IDLE_MS = 8000;
const VISIT_PUSH_BATCH = 50;

function visitSyncMetaKey() {
  return state.accountId ? `visits-sync:${state.accountId}` : null;
}

async function readVisitSync() {
  const key = visitSyncMetaKey();
  if (!key) return { cursors: {}, afterSeq: 0, earlierDigest: '' };
  const saved = await visitStore.meta(key).catch(() => null);
  return {
    cursors: saved && typeof saved.cursors === 'object' && saved.cursors ? saved.cursors : {},
    afterSeq: Number.isInteger(saved?.afterSeq) ? saved.afterSeq : 0,
    earlierDigest: typeof saved?.earlierDigest === 'string' ? saved.earlierDigest : ''
  };
}

/** Every earlier-count slot this device knows: the stored rows and the extension's pre-visit rows, by source. */
async function currentEarlierRows() {
  const stored = await visitStore.legacyAll().catch(() => []);
  const here = deviceId();
  const extension = (Array.isArray(collectedExtensionLegacy) ? collectedExtensionLegacy : []).map((row) => ({
    ...row,
    source: typeof row.source === 'string' && row.source !== '' ? row.source : `ext:${here}`
  }));
  return normalizeEarlierRows([...stored, ...extension]);
}

async function writeVisitSync(meta) {
  const key = visitSyncMetaKey();
  if (key) await visitStore.setMeta(key, meta).catch(() => null);
}

/** Put off a visit sync until the page has been idle for a moment, or until a batch is ready. */
function scheduleVisitSync(delay = VISIT_PUSH_IDLE_MS) {
  if (!syncEnabled() || !state.key || !authMaterial()) return;
  if (visitSyncTimer !== null) return;
  visitSyncTimer = setTimeout(() => {
    visitSyncTimer = null;
    void syncVisits();
  }, delay);
}

/**
 * One pass over the sealed visit chunks: read what other devices appended, fold it into the local log, then send
 * whatever this device has not sent yet. Best effort: a failure waits for the next tick rather than blocking the vault.
 */
async function syncVisits() {
  if (!syncEnabled() || !state.key || !state.accountId || !authMaterial()) return;
  if (visitSyncBusy || !sync.signedIn) return;
  visitSyncBusy = true;
  try {
    const meta = await readVisitSync();
    let afterSeq = meta.afterSeq;
    let cursors = meta.cursors;
    let earlierDigestValue = meta.earlierDigest;

    /* Whether this device had earlier-count changes waiting before it reads the feed. If it did, the push below
       sends the merged set (including anything just pulled); if not, pulled rows are recorded as already on the
       server instead of being echoed straight back as a chunk of this device's own. */
    const pendingEarlierBefore = (await digestEarlierRows(await currentEarlierRows())) !== earlierDigestValue;

    let pulledEarlier = false;
    let pulledVisits = false;
    const incomingEarlier = [];

    for (let round = 0; round < 20; round += 1) {
      const feed = await sync.pullVisitChunks(afterSeq);
      if (feed.chunks.length === 0) break;
      const incomingVisits = [];
      for (const chunk of feed.chunks) {
        try {
          const opened = await openFeedChunk(state.key, chunk, state.accountId);
          if (opened.kind === 'earlier') {
            incomingEarlier.push(...opened.rows);
            pulledEarlier = true;
          } else {
            incomingVisits.push(...opened.visits);
          }
        } catch {
          /* A chunk this key cannot open is left unread; the next chunk may still open. */
        }
        if (Number.isInteger(chunk.seq) && chunk.seq > afterSeq) afterSeq = chunk.seq;
      }
      if (incomingVisits.length > 0) {
        await visitStore.merge(incomingVisits);
        collectedVisits = await visitStore.all();
        pulledVisits = true;
      }
      /* A pulled visit is already on the server: moving the cursors past what came in is what stops this device
         from pushing the other device's visits back up as a chunk of its own. */
      cursors = advanceCursors(cursors, incomingVisits);
      if (afterSeq >= feed.head || feed.chunks.length < 20) break;
    }

    if (incomingEarlier.length > 0) {
      await visitStore.mergeLegacy(incomingEarlier);
      await refreshLegacyRows();
    }
    if (pulledVisits || incomingEarlier.length > 0) {
      /* The vault rows derive their counts from these logs, so a pulled chunk redraws the list as well. */
      if (state.document) render();
      else renderCollected();
      if (insightsPageOpen) drawInsights();
    }

    const all = await visitStore.all();
    const chunks = chunkVisits(all, cursors, VISIT_PUSH_BATCH);
    for (const chunk of chunks) {
      const sealed = await sealVisitChunk(state.key, chunk, state.accountId);
      await sync.pushVisitChunk(sealed);
      cursors = advanceCursors(cursors, chunk);
      await writeVisitSync({ cursors, afterSeq, earlierDigest: earlierDigestValue });
    }

    const earlierRows = await currentEarlierRows();
    const currentDigest = await digestEarlierRows(earlierRows);
    if (pulledEarlier && !pendingEarlierBefore) {
      earlierDigestValue = currentDigest;
    } else if (currentDigest !== earlierDigestValue) {
      for (const rows of chunkEarlierRows(earlierRows)) {
        const sealed = await sealEarlierChunk(state.key, rows, state.accountId);
        await sync.pushVisitChunk(sealed);
      }
      earlierDigestValue = currentDigest;
    }

    if (
      afterSeq !== meta.afterSeq ||
      JSON.stringify(cursors) !== JSON.stringify(meta.cursors) ||
      earlierDigestValue !== meta.earlierDigest
    ) {
      await writeVisitSync({ cursors, afterSeq, earlierDigest: earlierDigestValue });
    }
  } catch {
    /* the next tick or unlock tries again */
  } finally {
    visitSyncBusy = false;
  }
}

/**
 * Automatic add: every collected address gets the vault entry a press on "Add to vault" would make, so the collected
 * list shows only what the vault does not hold yet.
 */
function autoAddCollected(urls) {
  if (!state.document) return;
  const held = new Set(collectedHeld());
  const fresh = [...new Set(urls)].filter((url) => !held.has(url));
  if (fresh.length === 0) return;
  let next = state.document;
  let added = 0;
  for (const url of fresh) {
    try {
      const result = addBookmark(next, { url, name: nameForCollected({ url }) }, Date.now);
      next = result.document;
      added += 1;
      fetchAndStoreIcon(result.bookmark.id, result.bookmark.hostname);
    } catch {
      /* A URL the vault will not take (or already holds) is left for the list to show as it is. */
    }
  }
  if (added === 0) return;
  state.document = next;
  render();
  saveNow();
  announce(t("Added ${added} ${added === 1 ? 'page' : 'pages'} to the vault.", ['Added ', ' ', ' to the vault.'], [added, added === 1 ? t('page') : t('pages')]));
}

/* Whether an extension answered on this page. A browser without it gets no collected section, rather than a set of
   controls for something that is not installed. */
let collectorPresent = false;
/* Something answered the bridge in another protocol version: an older extension, not a missing one. */
let collectorOutdated = false;

/** Keep the persistent notice in step with whether the installed extension speaks this page's protocol. */
function updateCollectorOutdatedNotice() {
  if (!collectorOutdatedNotice) return;
  collectorOutdatedNotice.hidden = !(state.document && collectorOutdated);
}

async function loadCollected() {
  const autoAdd = collectorPrefs().autoAdd;
  let next = null;

  /* With auto-add on, two open tabs must not each drain the same visits: the lock holds the read, append and
     acknowledgement together so a visit is saved once and acknowledged once. */
  const drain = async () => {
    const reply = await collectorBridge.request();
    const legacyReply = !isSnapshot(reply) && isLegacySnapshot(reply) ? reply : null;
    next = isSnapshot(reply)
      ? reply
      : legacyReply
        ? { policy: legacyReply.policy, visits: [], legacy: legacyReply.items, legacyItems: true }
        : null;

    if (next === null) {
      collectedVisits = await visitStore.all();
      collectedExtensionLegacy = [];
      await refreshLegacyRows();
      return;
    }

    if (next.legacyItems) {
      /* An older extension answered. Its rows are per-address counts with first and last sighting: they join the
         earlier-count slots beside whatever this device already kept, merged by source so a poll cannot double them.
         With automatic add on, the addresses it holds are promoted like collected pages are. */
      const legacyRows = await legacyRowsFromExtension(next.legacy);
      if (legacyRows.length > 0) await visitStore.mergeLegacy(legacyRows);
      collectedVisits = await visitStore.all();
      collectedExtensionLegacy = [];
      await refreshLegacyRows();
      scheduleVisitSync();
      if (autoAdd && legacyRows.length > 0) autoAddCollected(legacyRows.map((row) => row.url));
      return;
    }

    if (autoAdd) {
      /* The buffer is the queue: whatever it holds is merged into this vault's log (append-only by key, so a second
         delivery of the same visit changes nothing) and then acknowledged, so the extension deletes it. */
      const incoming = (Array.isArray(next.visits) ? next.visits : []).map((visit) => ({
        url: visit.url,
        visitedMs: visit.visitedMs,
        profileId: deviceId()
      }));
      if (incoming.length > 0) {
        await visitStore.merge(incoming);
        await collectorBridge.ack((Array.isArray(next.visits) ? next.visits : []).map((visit) => visit.key));
      }
      collectedVisits = await visitStore.all();
      autoAddCollected(collectedVisits.map((visit) => visit.url));
    } else {
      collectedVisits = mergeVisits(Array.isArray(next.visits) ? next.visits : [], await visitStore.all());
    }
    collectedExtensionLegacy = Array.isArray(next.legacy) ? next.legacy : [];
    if (collectedExtensionLegacy.length > 0) {
      /* Earlier counts the extension still holds are kept in this page's slots too, under the same source as the
         page's own: a count survives the extension being removed, and a later poll merges by source rather than adding
         twice. With automatic add on, its addresses are promoted like collected pages. */
      const legacyRows = await legacyRowsFromExtension(collectedExtensionLegacy);
      if (legacyRows.length > 0) await visitStore.mergeLegacy(legacyRows);
      collectedExtensionLegacy = [];
      await refreshLegacyRows();
      if (autoAdd && legacyRows.length > 0) autoAddCollected(legacyRows.map((row) => row.url));
    } else {
      await refreshLegacyRows();
    }
  };

  if (autoAdd && typeof navigator.locks?.request === 'function') {
    await navigator.locks.request('bookmarks-visits-drain', drain);
  } else {
    await drain();
  }
  scheduleVisitSync();

  /* Truthiness, not `!== null`: a bridge that is absent answers `undefined` on some paths, and `undefined !== null`
     was enough to show every control to a browser with nothing installed. */
  const wasPresent = collectorPresent;
  collectorPresent = Boolean(next) && !next?.legacyItems;
  collectorOutdated = Boolean(next?.legacyItems) || (!collectorPresent && collectorBridge.outdated());
  updateCollectorOutdatedNotice();

  const key = collectedKey(next);

  if (key === collectedFingerprint) return;

  collectedSnapshot = next;

  /* A pane built before the extension answered says “not installed” over a status line that already
     has counts. When presence itself changes, rebuild the pane instead of only refreshing its line. */
  if (settingsOpen() && collectorPresent !== wasPresent) repaintSettings();


  /* Remember the answer only once it is on the page. The fingerprint used to be recorded before the paint, so a reply
     that arrived while the vault was still opening could be remembered without being drawn — and every later poll then
     matched its own fingerprint and returned early, leaving the section empty for the rest of the session. A paint that
     throws leaves the fingerprint alone, so the next poll tries again instead of caching a failure. */
  /* The vault rows derive their counts and last-used dates from the visit log, so a log that moved redraws the list
     too (render() draws the collected section as well); an unchanged fingerprint returned above. */
  if (state.document) render();
  else renderCollected();
  /* A snapshot can arrive while the collected pane is open: its selected count moves with the list. */
  if (settingsOpen()) refreshCollectorStatus();
  if (insightsPageOpen) drawInsights();
  collectedFingerprint = key;
}

/* A worker that was just switched on has announced nothing, so a page that was already open would never hear about
   it. Reading on a slow tick while the tab is visible is what makes "turn it on and watch the section fill" work
   without a reload; the fingerprint above means an unchanged answer costs nothing on screen. */
const COLLECTED_POLL_MS = 5000;

setInterval(() => {
  if (!state.document || document.visibilityState !== 'visible') return;
  void loadCollected();
}, COLLECTED_POLL_MS);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.document) void loadCollected();
});

/* A tab opening in another window, an approval or an exclusion all arrive as one hint. The section re-reads
   rather than patching a copy it cannot trust. */
collectorBridge.onChange(() => {
  clearTimeout(collectedTimer);
  collectedTimer = setTimeout(() => {
    if (state.document) void loadCollected();
  }, 200);
});

/* Everything about collection is a vault preference: whether it runs, the retention window, automatic add and how
   the list is rolled up. It is sealed with the vault, travels with the phrase, and is pushed to the extension
   whenever it changes — the page is the only writer of that policy. */
const COLLECTOR_DEFAULTS = { level: 'pages', retentionDays: 365, autoAdd: false };
/* Three fold levels: one row per domain, domains with their subdomains, and every page under both. */
const COLLECTOR_LEVELS = ['domains', 'hosts', 'pages'];

/** Read a stored rollup choice: `grouped` and `addresses` were the older names of `pages`. */
function levelPref(value) {
  if (COLLECTOR_LEVELS.includes(value)) return value;
  if (value === 'grouped' || value === 'addresses') return 'pages';
  return COLLECTOR_DEFAULTS.level;
}

function collectorPrefs() {
  const prefs = state.document?.prefs?.collector ?? {};
  const bounded = (value, fallback) => (Number.isInteger(value) && value >= 0 ? value : fallback);

  return {
    enabled: prefs.enabled === true,
    grouped: prefs.grouped === true,
    level: levelPref(prefs.level),
    retentionDays: bounded(prefs.retentionDays, COLLECTOR_DEFAULTS.retentionDays),
    autoAdd: prefs.autoAdd === true,
    historyImportedAt: typeof prefs.historyImportedAt === 'string' ? prefs.historyImportedAt : null
  };
}

/**
 * The collected pane's status line, and the one place its sentence is written.
 *
 * A preference changed while Settings is open used to leave the old sentence on screen — "Collection is off" after the
 * switch was turned on — because a pane is built once. `setCollectorPrefs` repaints this line now.
 */
function collectorStatusText() {
  if (!collectorPresent) {
    return collectorOutdated
      ? t('The extension is out of date — update it, then reload this page')
      : t('The extension is not installed in this browser');
  }

  /* The pane's one status line carries the size of the list it is talking about, so a person can
     tell an empty collection from a full one without scrolling to the rows. */
  const count = (() => {
    const shown = collectedShownVisits();
    if (shown.length === 0) return '';
    const totals = summariseVisits(shown);
    const addresses = `${totals.addresses} ${totals.addresses === 1 ? t('address') : t('addresses')}`;
    const visits = `${totals.total} ${totals.total === 1 ? t('visit') : t('visits')}`;
    return ` · ${addresses} · ${visits}`;
  })();

  if (pausedNow > Date.now()) {
    return t("Paused until ${formatClock(pausedNow)} — new visits are not counted${count}", ['Paused until ', ' — new visits are not counted', ''], [formatClock(pausedNow), count]);
  }
  return collectorPrefs().enabled
    ? `Counting visits on this device${count}`
    : t("Collection is off — new visits are not counted${count}", ["Collection is off — new visits are not counted",""], [count]);
}

/** Repaint the collected pane's status line where it stands when its snapshot or a preference changes. */
function refreshCollectorStatus() {
  const node = document.querySelector('.settings-pane[data-pane="collected"] .settings-pane-status');
  if (node) node.textContent = collectorStatusText();
}

function setCollectorPrefs(patch) {
  if (!state.document) return;

  state.document = {
    ...state.document,
    /* The same stamp `setPrefs` writes: preferences travel as one object, and a collector change with no stamp loses
       every merge to a copy that has one. */
    prefs: { ...state.document.prefs, collector: { ...collectorPrefs(), ...patch }, updatedAt: Date.now() }
  };
  saveNow();
  pushCollectorPolicy();
  render();
  /* The pane is built once; a switch that changes its own status line has to repaint that line. */
  refreshCollectorStatus();
  /* Product usage only: the chosen rollup is one of four fixed words, never a site, a URL or a visit. */
  if (typeof patch?.level === 'string' && COLLECTOR_LEVELS.includes(patch.level)) track('bm:collected_level', patch.level);
}

/** Tell the extension what to count and what to leave out. Grouping is a view preference and is not sent. */
function pushCollectorPolicy(attempt = 0) {
  const prefs = collectorPrefs();
  return collectorBridge.setPolicy({
    enabled: prefs.enabled,
    includeIncognito: incognitoAllowed === true,
    retentionDays: prefs.retentionDays,
    pausedUntil: pausedNow > Date.now() ? pausedNow : 0
  }).then((reply) => {
    /* No reply is what an absent extension looks like, and also what a missed message looks like. One retry costs
       nothing and turns the second case into a second chance rather than a silently switched-off collection. */
    if (reply === null && attempt < 2) {
      setTimeout(() => pushCollectorPolicy(attempt + 1), 900);
      return;
    }
    /* The extension has just been told what to collect, so ask it again: switching collection on used to leave the
       section empty until the page was reloaded. */
    void loadCollected();
  });
}

/* The section follows the toolbar it shares: the same search box narrows both lists, and the same sort control orders
   both. "Group by domain" is the one choice the toolbar has no room for, so it lives in Settings. */
const SORT_TO_ORDER = { clicks: 'visits', lastClicked: 'recent', recent: 'recent', name: 'name' };

/* The vault's words for the three exclusion scopes, used by Settings. */
function collectedOrder() {
  return SORT_TO_ORDER[sortInput.value] ?? 'visits';
}

/* Whether this browser allows the extension in Incognito, and the line Settings shows for it. The toggle is the
   person's; the page only reports it and says where it lives. */
let incognitoAllowed = null;
let incognitoNote = null;

async function loadIncognitoState() {
  /* Asked once, and the answer is kept: the row used to say "Checking…" for the life of the page because nothing ever
     called this. A browser with no extension, or an extension that does not answer, gets a sentence that says so
     instead of a question that never resolves. */
  if (incognitoNote !== null) return;
  const reply = await collectorBridge.incognito();
  incognitoAllowed = typeof reply?.allowed === 'boolean' ? reply.allowed : null;
  /* A reply is the only proof the extension is there; the old `available()` check was never part of the bridge,
     so every installed extension was described as missing here. */
  incognitoNote = reply === null
    ? collectorPresent
      ? t('The extension did not answer about private windows. Open its page from the browser’s extensions list to check.')
      : t('This browser has no extension, so private windows are not counted.')
    : reply.allowed === true
      ? t('Allowed: visits in private windows are counted like any other.')
      : reply.allowed === false
        ? t('Not counted. Allow this extension in private windows in the browser’s extensions page to count them.')
        : t('The extension did not say. Open its page from the browser’s extensions list to check.');
  /* The extension only counts a private window when the browser allows it and the policy says so: the browser's
     answer is the switch, so the policy is pushed again now that the answer is in. */
  if (state.document) pushCollectorPolicy();
  if (settingsPageOpen) repaintSettings();
  else render();
}

/**
 * Bring this profile's history in, once.
 *
 * The extension reads the history and folds it with the rules the vault already set, so the warnings the vault
 * gives about a site are the warnings the import obeys. The count it answers with is what was written, which is
 * the honest number to show: a history of ten thousand addresses can land as four hundred rows.
 */
async function importProfileHistory() {
  if (!state.document) return;
  /* A history import is the person asking for those visits to be kept, and the extension only writes visits while
     collection is on: turn it on and make sure the extension has the policy before asking for the read. */
  if (!collectorPrefs().enabled) {
    setCollectorPrefs({ enabled: true });
    await pushCollectorPolicy();
  }
  const reply = await collectorBridge.importHistory();
  /* History is an optional permission. Without it the extension opens its own tab, where the button that asks for it
     lives: a request needs a gesture, and a page behind a vault cannot supply one. */
  if (reply?.reason === 'permission') {
    announce(t('A tab opened to ask for history permission. Come back here when it says it is done; this list fills itself.'), {
      duration: 10000
    });
    return;
  }
  if (!reply || !reply.counts) {
    announce(
      reply?.ok === false
        ? t('The extension refused the history import.')
        : t('The extension did not answer. Is it installed in this browser?')
    );
    return;
  }

  /* A count this page cannot read is not an import. It used to reach the sentence as `undefined` and still stamp the
     device as "history already brought in", which then hid the row that would have tried again. */
  const keys = ['imported', 'duplicate', 'skipped', 'invalid'];
  const usable = keys.every((key) => Number.isInteger(reply.counts[key]) && reply.counts[key] >= 0);
  if (!usable) {
    announce(t('The extension sent counts this page cannot read. Update it, then try again.'), { duration: 8000 });
    return;
  }

  const { imported, duplicate, skipped, invalid } = reply.counts;
  track('bm:history_import', 'done');
  setCollectorPrefs({ historyImportedAt: new Date().toISOString() });
  announce(
    `History: ${imported} visits brought in` +
      (duplicate ? `, ${duplicate} already in the list` : '') +
      (skipped ? `, ${skipped} left out (the vault's own pages)` : '') +
      (invalid ? t(", ${invalid} unreadable", [", "," unreadable"], [invalid]) : '') +
      '.'
  );
  void loadCollected();
}

function collectedHeld() {
  return (state.document?.bookmarks ?? []).map((bookmark) => bookmark.url);
}

/** The registrable sites a list of bookmarks keeps: any visit to one of these belongs to the vault. */
function sitesOf(bookmarks) {
  const sites = new Set();
  for (const bookmark of Array.isArray(bookmarks) ? bookmarks : []) {
    const host = hostOf(bookmark.url);
    if (host !== '') sites.add(siteOf(host));
  }
  return sites;
}

/** The sites the vault keeps, as registrable names. */
function vaultSites() {
  return sitesOf(state.document?.bookmarks);
}

/** The visits the collected section shows: nothing on a site the vault already keeps, so a kept site
    never appears in both lists. */
function collectedShownVisits() {
  const sites = vaultSites();
  return collectedVisits.filter((visit) => !sites.has(siteOf(hostOf(visit.url))));
}

/* Address counts and last-seen moments by page identity (http/https, www, trailing slash are one page),
   rebuilt only when the visit log or the earlier rows are replaced. */
let identityIndex = null;
let identityIndexFor = null;
function identityVisitIndex() {
  if (
    identityIndex &&
    identityIndexFor &&
    identityIndexFor.visits === collectedVisits &&
    identityIndexFor.legacy === collectedLegacyRows
  ) {
    return identityIndex;
  }
  const counts = new Map();
  const seen = new Map();
  const add = (rawUrl, visits, lastSeenAt) => {
    if (typeof rawUrl !== 'string' || rawUrl === '' || !(visits > 0)) return;
    const key = addressIdentity(rawUrl);
    counts.set(key, (counts.get(key) ?? 0) + visits);
    if (lastSeenAt !== null && lastSeenAt !== undefined) {
      const before = seen.get(key);
      if (before === undefined || lastSeenAt > before) seen.set(key, lastSeenAt);
    }
  };
  for (const visit of collectedVisits) add(visit.url, 1, visit.visitedMs);
  for (const row of collectedLegacyRows) {
    const at = typeof row?.lastSeenAt === 'string' ? Date.parse(row.lastSeenAt) : NaN;
    add(row?.url, Number.isInteger(row?.visits) ? row.visits : 0, Number.isFinite(at) ? at : null);
  }
  identityIndex = { counts, seen };
  identityIndexFor = { visits: collectedVisits, legacy: collectedLegacyRows };
  return identityIndex;
}

/** How many times this device has seen an address: its visit rows plus earlier counts, matched by page
    identity so http/https, www and a trailing slash are the same page. */
function visitCountFor(url) {
  return identityVisitIndex().counts.get(addressIdentity(url)) ?? 0;
}

/** The last moment an address was seen, or null. */
function lastVisitMsFor(url) {
  const at = identityVisitIndex().seen.get(addressIdentity(url));
  return at === undefined ? null : at;
}

/**
 * Every address the collected section can show, counted once: one visit row per page load, plus the
 * earlier counts kept for an address from before per-visit history. Every address on a site the vault
 * keeps belongs to the vault instead, so the collected list only holds sites it does not keep.
 */
function collectedAddressItems() {
  if (collectedSnapshot?.policy?.enabled !== true) return [];

  const sites = vaultSites();
  const byIdentity = new Map();
  const add = (rawUrl, visits, lastSeenAt) => {
    const url = canonicalUrl(rawUrl);
    if (visits <= 0 || sites.has(siteOf(hostOf(url)))) return;
    const key = addressIdentity(url);
    const seen = byIdentity.get(key);
    if (seen === undefined) {
      byIdentity.set(key, { url, visits, lastSeenAt });
      return;
    }
    seen.visits += visits;
    if (lastSeenAt !== null && (seen.lastSeenAt === null || lastSeenAt > seen.lastSeenAt)) seen.lastSeenAt = lastSeenAt;
  };

  for (const visit of collectedVisits) add(visit.url, 1, visit.visitedMs);
  for (const row of collectedLegacyRows) {
    const at = typeof row?.lastSeenAt === 'string' ? Date.parse(row.lastSeenAt) : NaN;
    add(row?.url, Number.isInteger(row?.visits) ? row.visits : 0, Number.isFinite(at) ? at : null);
  }
  return [...byIdentity.values()];
}

/**
 * Visits and earlier counts on sites these bookmarks keep, by page identity. Those addresses belong
 * in the vault: a bookmarked page takes the count into its own row, and a page that is not bookmarked
 * becomes a page row under its site.
 */
function vaultCollectedAddresses(bookmarks) {
  const sites = sitesOf(bookmarks);
  const byIdentity = new Map();
  const add = (rawUrl, visits, lastSeenAt) => {
    const url = canonicalUrl(rawUrl);
    if (visits <= 0 || !sites.has(siteOf(hostOf(url)))) return;
    const key = addressIdentity(url);
    const seen = byIdentity.get(key);
    if (seen === undefined) {
      byIdentity.set(key, { url, visits, lastSeenAt });
      return;
    }
    seen.visits += visits;
    if (lastSeenAt !== null && (seen.lastSeenAt === null || lastSeenAt > seen.lastSeenAt)) seen.lastSeenAt = lastSeenAt;
  };
  for (const visit of collectedVisits) add(visit.url, 1, visit.visitedMs);
  for (const row of collectedLegacyRows) {
    const at = typeof row?.lastSeenAt === 'string' ? Date.parse(row.lastSeenAt) : NaN;
    add(row?.url, Number.isInteger(row?.visits) ? row.visits : 0, Number.isFinite(at) ? at : null);
  }
  return byIdentity;
}

/** The rows the collected section draws: a read-time fold over the addresses above, same as the vault. */
function collectedRows() {
  return foldAddresses(collectedAddressItems(), {
    mode: groupMode,
    order: collectedOrder(),
    query: searchInput.value,
    expanded: expandedGroups,
    cap: true
  });
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/* Icons for the collected rows come from the same server endpoint the vault's own icons use, and
   are kept with the other device pictures. They describe a page the vault does not hold, so they
   never enter the sealed copy or a sync. `collectedIconTries` below is only this page's record of
   which requests are in flight. */
const collectedIconTries = new Set();

function collectedIcon(host) {
  return collectedIconFor(state.document, host);
}

/**
 * One collected row's icon.
 *
 * The host is marked while its request is in flight, so a re-render does not open a second one.
 * The mark is dropped again unless the host actually answered: a refusal during the burst a clear
 * leaves behind is exactly when a retry matters, and a mark left standing would keep the lettered
 * tile until the page was reloaded.
 */
async function loadCollectedIcon(host, { attempt = 0 } = {}) {
  /* Nothing to look in before the vault is open: the row keeps its letter, and no request is
     opened to fill a gap that only the sealed document can fill. */
  if (!state.document) return;
  if (host === '' || collectedIconTries.has(host)) return;
  collectedIconTries.add(host);

  const outcome = await fetchIconOutcome(host);

  if (outcome.kind !== OUTCOME_VALUE) {
    /* A host that answered "no icon" keeps its mark: the lettered tile is its answer for this
       page, and re-asking on every render would spend the budget on hosts with nothing to give. */
    if (isAnswer(outcome)) return;

    /* The edge refused us, or the request never left. That says nothing about the host, so the
       mark goes and it is asked again after the backoff icons.js derives — a few seconds,
       doubling — no more than a few times. */
    collectedIconTries.delete(host);
    if (attempt < ICON_RETRY_ATTEMPTS) {
      setTimeout(() => {
        void loadCollectedIcon(host, { attempt: attempt + 1 });
      }, retryDelayMs(attempt, outcome.retryAfterMs));
    }
    return;
  }

  const icon = outcome.value;

  /* The request may outlive the vault: a lock can arrive while it is in flight. There is no
     document to put the picture in then, and `withCollectedIcon` would build a partial one that
     holds the map and nothing else. The row keeps its letter, the mark goes, and the next open
     asks again. */
  if (!state.document) {
    collectedIconTries.delete(host);
    return;
  }

  /* This map is stripped before the seal, so the picture belongs to the device store, not the
     vault and not a sync. */
  state.document = withCollectedIcon(state.document, host, icon);
  void rememberLocalIcons();

  for (const row of collectedList.querySelectorAll(`[data-host="${CSS.escape(host)}"] .tile`)) {
    row.replaceChildren(el('img', { src: icon, alt: '' }));
  }
}

/** The day a visit was last seen, short enough for a column. */
function seenLabel(stamp) {
  return formatShortDate(stamp);
}

/**
 * One collected row: the same tree shape as the vault, with the checkbox, the Add button and the ⋯
 * menu the collected list owns. The tile, the label and the count read exactly like the vault's rows.
 */
function collectedRowFor(node) {
  if (node.kind === 'more' || node.kind === 'less') return overflowRow(node);

  const isPage = node.kind === 'page';
  const host = isPage ? hostOf(node.url) : node.key;
  const site = siteOf(host);
  const { initial, background, foreground } = tileFor({ hostname: site, color: null });
  /* A subdomain or page without its own picture wears the site's, so one site has one mark. */
  const icon = collectedIcon(host) ?? collectedIcon(site);

  const tile = nodeTile(icon, initial);
  if (!isDataIcon(icon)) void loadCollectedIcon(host);

  const href = linkHref(node.url);
  const name = el('span', { class: 'row-name', text: node.label });
  const link = el(
    'a',
    {
      class: 'row-link',
      title: node.url,
      ...(href === null
        ? { 'aria-disabled': 'true' }
        : { href, target: '_blank', rel: 'noopener noreferrer' })
    },
    [tile, name]
  );
  link.setAttribute('aria-label', `${node.label} — ${visitsLabel(node.visits)}`);

  const row = el('li', { class: 'row collected-row' });
  row.dataset.url = node.url;
  row.dataset.host = host;
  row.dataset.kind = node.kind;
  row.dataset.depth = String(node.depth);
  row.dataset.visits = String(node.visits);
  row.dataset.label = node.label;
  /* A parent row is a fold heading, not an address the person can act on: the selectors that count rows the
     person can add or dismiss read this instead of guessing from the depth. */
  if (node.isParent) row.dataset.parent = 'true';
  row.style.setProperty('--tile-seed', background);
  row.style.setProperty('--tile-fg', foreground);

  const address = el('span', {
    class: 'row-host',
    text: isPage ? addressLabel(node.url) : node.kind === 'host' ? node.key : ''
  });
  const visits = el('span', {
    class: 'clicks',
    text: String(node.visits),
    'aria-label': visitsLabel(node.visits)
  });
  const when = el('span', { class: 'row-when', text: seenLabel(node.lastSeenAt) });

  const actions = el('span', { class: 'row-actions' });
  if (node.kind === 'site') {
    /* Add lives on the domain row: one press keeps the whole site — every page and subdomain collected for it. */
    const add = el('button', { class: 'button button-quiet collected-add', type: 'button', text: t('Add') });
    add.dataset.action = 'collect-site';
    add.dataset.site = node.key;
    add.setAttribute('aria-label', t('Add every collected link on ${site}', ['Add every collected link on ', ''], [node.key]));
    actions.append(add);
  } else if (isPage) {
    const more = el('button', {
      class: 'button button-quiet collected-more',
      type: 'button',
      text: '⋯',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false'
    });
    more.dataset.action = 'more';
    more.setAttribute('aria-label', t("More for ${item.label}", ['More for ', ''], [node.label]));
    actions.append(more);
  }

  let pickCell = el('span', { class: 'row-pick', 'aria-hidden': 'true' });
  if (isPage) {
    const pick = el('input', { type: 'checkbox' });
    pick.dataset.pick = node.url;
    pick.checked = collectedPicked.has(node.url);
    pick.setAttribute('aria-label', t("Select ${item.label}", ['Select ', ''], [node.label]));
    /* A label, not a span: the box itself is 13 px, and the cell around it is what a thumb actually aims at. */
    pickCell = el('label', { class: 'row-pick' }, [pick]);
  }

  row.append(pickCell, link, address, visits, when, actions);
  return row;
}

/* Selection belongs to the list view only: in pills there is nothing to tick and nothing to press. */
const collectedPicked = new Set();

/**
 * The bar is an action bar, so it is on screen only while there is something to act on.
 *
 * It used to stand for the section itself — `${rows.length} collected` with every button disabled — and after a bulk
 * add it stayed that way under a list that no longer had a ticked row: a bar that offered three actions, none of them
 * possible. The heading already says how many rows the section holds, so the bar speaks only for the selection.
 */
function updateCollectedBar(rows = collectedRows().filter((row) => row.kind === 'page')) {
  const bar = barState({ picked: [...collectedPicked], rows, view: currentView });
  collectedBar.hidden = !bar.showing;
  collectedBarCount.textContent = bar.label;
  if (!bar.showing) return;


  for (const button of [collectedAddButton, collectedDismissButton]) {
    button.disabled = false;
  }
}

/** Add every selected row, in one save rather than one per row. */
function approveMany(rows) {
  let next = state.document;
  let added = 0;
  let skipped = 0;

  for (const row of rows) {
    try {
      const result = addBookmark(
        next,
        { url: row.url, name: nameForCollected(row) },
        Date.now
      );
      next = result.document;
      added += 1;
    } catch (error) {
      if (error.code === 'DUPLICATE') {
        skipped += 1;
        continue;
      }
      announce(clean(error.message));
      return;
    }
  }

  /* The selection is cleared before the repaint, so the bar goes with the rows it selected. */
  collectedPicked.clear();

  if (added > 0) {
    state.document = next;
    render();
    saveNow();
    /* One event for the handoff, never the number of rows or a name from them. */
    track('bm:item_added', 'collected');
  } else {
    renderCollected();
  }

  announce(
    added === 0
      ? t('Nothing new to add — those are already in the vault.')
      : t("Added ${added} ${added === 1 ? 'link' : 'links'}${skipped > 0 ? `, ${skipped} already saved` : ''}.", ['Added ', ' ', '', '.'], [added, added === 1 ? 'link' : 'links', skipped > 0 ? t(", ${skipped} already saved", [', ', ' already saved'], [skipped]) : ''])
  );
  void loadCollected();
}

function pickedRows() {
  return collectedRows().filter((row) => row.kind === 'page' && collectedPicked.has(row.url));
}

collectedBar.addEventListener('click', (event) => {
  const picked = pickedRows();
  if (picked.length === 0) return;

  if (event.target === collectedAddButton) {
    approveMany(picked);
    return;
  }

  if (event.target === collectedDismissButton) {
    const urls = picked.map((row) => row.url);
    /* Dismiss sits beside Add to vault in one bar, and it is the one control there that cannot be undone: the
       extension forgets the addresses, and nothing in the vault can bring them back. */
    void (async () => {
      const one = urls.length === 1;
      const sure = await askModal({
        title: t("Dismiss ${one ? 'this collected link' : `${urls.length} collected links`}?", ['Dismiss ', '?'], [one ? 'this collected link' : t("${urls.length} collected links", ['', ' collected links'], [urls.length])]),
        body: [
          el('p', {
            class: 'modal-note',
            text: t("The extension forgets ${one ? 'it' : 'them'} on this device. Your bookmarks are not touched, and ${ one ? 'the address' : 'the addresses' } will be collected again if you visit.", ['The extension forgets ', ' on this device. Your bookmarks are not touched, and ', ' will be collected again if you visit.'], [one ? 'it' : 'them', 
              one ? 'the address' : 'the addresses'
            ])
          })
        ],
        confirmLabel: t('Dismiss'),
        danger: true
      });
      if (!sure) return;
      collectedPicked.clear();
      await collectorBridge.dismiss(urls);
      await loadCollected();
      announce(t("Dismissed ${urls.length}.", ['Dismissed ', '.'], [urls.length]));
    })();
    return;
  }

});

collectedList.addEventListener('change', (event) => {
  const all = event.target.closest?.('#collected-all');
  if (all) {
    const rows = collectedRows().filter((row) => row.kind === 'page');
    collectedPicked.clear();
    if (all.checked) for (const row of rows) collectedPicked.add(row.url);
    for (const box of collectedList.querySelectorAll('[data-pick]')) box.checked = all.checked;
    updateCollectedBar();
    return;
  }

  const box = event.target.closest?.('[data-pick]');
  if (!box) return;

  if (box.checked) collectedPicked.add(box.dataset.pick);
  else collectedPicked.delete(box.dataset.pick);
  updateCollectedBar();
});

function renderLegacyBlock() {
  if (!collectedLegacy) return;
  const legacy = legacyTotal(collectedLegacyRows);
  if (legacy.visits === 0) {
    collectedLegacy.hidden = true;
    collectedLegacy.textContent = '';
    return;
  }
  const addresses = `${legacy.addresses} ${legacy.addresses === 1 ? t('address') : t('addresses')}`;
  const visits = `${legacy.visits} ${legacy.visits === 1 ? t('visit') : t('visits')}`;
  /* The counts now ride in the same rows as every visit; the sentence stays so the numbers without a
     per-visit time are still explained rather than silently mixed into the timeline. */
  collectedLegacy.textContent = t(
    'Earlier visits, counted before per-visit history: ${visits} across ${addresses}. They have no per-visit time.',
    ['Earlier visits, counted before per-visit history: ', ' across ', '. They have no per-visit time.'],
    [visits, addresses]
  );
  collectedLegacy.hidden = false;
}

/* ---------------------------------------------------------- insights page */

let insightsPageOpen = false;
let insightsCharts = [];
let insightsTracked = false;

function insightsTheme() {
  const styles = getComputedStyle(document.documentElement);
  const read = (name, fallback) => styles.getPropertyValue(name).trim() || fallback;
  return {
    accent: read('--accent', '#58a6ff'),
    alt: read('--accent-alt', '#a371f7'),
    text: read('--text-muted', '#9198a1'),
    border: read('--border', '#30363d'),
    bg: read('--bg-inset', '#0d1117'),
    font: getComputedStyle(document.body).fontFamily
  };
}

const SERIES_COLORS = ['#58a6ff', '#a371f7', '#3fb950', '#f0883e', '#f85149', '#39c5cf', '#d2a8ff', '#7ee787', '#ffa657', '#79c0ff'];

function withAlpha(color, alpha) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(color).trim());
  if (!match) return color;
  const value = parseInt(match[1], 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

function prepareCharts() {
  if (typeof Chart === 'undefined') return false;
  const theme = insightsTheme();
  Chart.defaults.color = theme.text;
  Chart.defaults.borderColor = theme.border;
  Chart.defaults.font.family = theme.font;
  Chart.defaults.font.size = 11;
  Chart.defaults.maintainAspectRatio = false;
  Chart.defaults.plugins.legend.labels.boxWidth = 10;
  Chart.defaults.plugins.legend.labels.usePointStyle = true;
  Chart.defaults.plugins.tooltip.backgroundColor = theme.bg;
  Chart.defaults.plugins.tooltip.titleColor = theme.text;
  Chart.defaults.plugins.tooltip.bodyColor = theme.text;
  Chart.defaults.plugins.tooltip.borderColor = theme.border;
  Chart.defaults.plugins.tooltip.borderWidth = 1;
  return true;
}

function destroyInsights() {
  for (const chart of insightsCharts) chart.destroy();
  insightsCharts = [];
}

function insightPanel(title, { size = 'is-4', note = '', height = 220, chart = true } = {}) {
  const canvas = chart ? el('canvas') : null;
  const node = el('section', { class: `insight-panel ${size}`.trim() }, [
    el('h2', { class: 'insight-panel-title', text: title }),
    ...(note === '' ? [] : [el('p', { class: 'insight-panel-note', text: note })]),
    ...(chart ? [el('div', { class: 'insight-canvas', style: `height:${height}px` }, [canvas])] : [])
  ]);
  return { node, canvas };
}

function addChart(canvas, config) {
  const chart = new Chart(canvas, config);
  insightsCharts.push(chart);
  return chart;
}

function addToVaultButton(url, visits) {
  const button = el('button', { class: 'button button-quiet insight-add', type: 'button', text: t('Add') });
  button.addEventListener('click', () => approveCollected(url, visits, nameForCollected({ url })));
  return button;
}

function insightRow(label, meta, url, visits) {
  const button = el('button', { class: 'button button-quiet insight-add', type: 'button', text: t('Add') });
  button.addEventListener('click', () => approveCollected(url, visits, nameForCollected({ url })));
  return el('li', { class: 'insight-action-row' }, [
    el('span', { class: 'insight-action-label', text: label }),
    el('span', { class: 'insight-action-meta', text: meta }),
    button
  ]);
}

function openInsights() {
  if (!state.document) return;
  if (settingsOpen()) closeSettings();
  insightsPageOpen = true;
  insightsView.hidden = false;
  appView.hidden = true;
  document.body.classList.add('insights-open');
  drawInsights();
  if (!insightsTracked) {
    insightsTracked = true;
    track('bm:insights_view');
  }
  insightsBack?.focus();
}

function closeInsights() {
  if (!insightsPageOpen) return;
  insightsPageOpen = false;
  document.body.classList.remove('insights-open');
  destroyInsights();
  insightsView.hidden = true;
  insightsBody.replaceChildren();
  if (state.document) appView.hidden = false;
}

/** The insights page: charts drawn on this device from the local visit log. No request leaves the page. */
function drawInsights() {
  if (!insightsBody) return;
  destroyInsights();
  insightsBody.replaceChildren();

  const all = collectedVisits;
  if (!prepareCharts()) {
    insightsBody.append(el('section', { class: 'insight-panel is-full' }, [el('p', { class: 'view-hint', text: t('The chart renderer did not load. Reload the page.') })]));
    return;
  }
  if (all.length === 0) {
    insightsBody.append(el('section', { class: 'insight-panel is-full' }, [
      el('p', { class: 'view-hint', text: t('No visits yet. Charts appear here once the extension records a page load; everything stays on this device.') })
    ]));
    return;
  }

  const theme = insightsTheme();
  const now = Date.now();
  const nodes = [];
  const delta = deltaSummary(all, { now });
  const activeDays28 = new Set(inRange(all, { from: now - 28 * 86_400_000 }).map((visit) => new Date(visit.visitedMs).toDateString())).size;

  /* Hero: the week against the usual, as a bar chart with the usual line. */
  const heroCanvas = el('canvas');
  const heroVerdict = delta.usual > 0
    ? `${delta.verdict} · ${delta.change >= 0 ? '+' : '−'}${Math.abs(delta.change)}% vs usual (${delta.low}–${delta.high})`
    : t('your first week');
  nodes.push(el('section', { class: 'insight-panel insight-hero is-8' }, [
    el('div', { class: 'insight-hero-kpi' }, [
      el('span', { class: 'insight-big', text: String(delta.current.visits) }),
      el('span', { class: 'insight-unit', text: t('visits this week') }),
      el('span', { class: 'insight-verdict', text: heroVerdict })
    ]),
    el('div', { class: 'insight-hero-chart' }, [heroCanvas])
  ]));
  addChart(heroCanvas, {
    type: 'bar',
    data: {
      labels: ['-4w', '-3w', '-2w', t('last week'), t('this week')],
      datasets: [
        {
          label: t('visits'),
          data: delta.series.map((week) => week.visits),
          backgroundColor: delta.series.map((_, index) => (index === delta.series.length - 1 ? theme.accent : withAlpha(theme.accent, 0.45))),
          borderRadius: 5,
          barPercentage: 0.7
        },
        {
          type: 'line',
          label: 'usual',
          data: delta.series.map(() => delta.usual),
          borderColor: theme.text,
          borderDash: [5, 4],
          borderWidth: 1.5,
          pointRadius: 0,
          fill: false
        }
      ]
    },
    options: {
      plugins: { legend: { position: 'bottom' } },
      scales: { x: { grid: { display: false } }, y: { beginAtZero: true, grid: { color: theme.border }, ticks: { precision: 0 } } }
    }
  });

  /* Top sites this week as a doughnut. */
  const weekVisits = inRange(all, { from: now - 7 * 86_400_000, to: now });
  const siteCounts = new Map();
  for (const visit of weekVisits) {
    const site = siteOf(visit.host || hostOf(visit.url));
    siteCounts.set(site, (siteCounts.get(site) ?? 0) + 1);
  }
  const orderedSites = [...siteCounts.entries()].sort((left, right) => right[1] - left[1]);
  const topSites = orderedSites.slice(0, 6);
  const restSites = orderedSites.slice(6).reduce((sum, entry) => sum + entry[1], 0);
  const sitesPanel = insightPanel(t('Top sites this week'), { size: 'is-4', height: 220 });
  nodes.push(sitesPanel.node);
  addChart(sitesPanel.canvas, {
    type: 'doughnut',
    data: {
      labels: [...topSites.map(([site]) => site), ...(restSites > 0 ? ['other'] : [])],
      datasets: [{ data: [...topSites.map(([, count]) => count), ...(restSites > 0 ? [restSites] : [])], backgroundColor: SERIES_COLORS, borderWidth: 0, hoverOffset: 4 }]
    },
    options: { cutout: '62%', plugins: { legend: { position: 'right' } } }
  });

  /* One thing that stands out, when there is one. */
  const surprise = findSurprise(all, { now });
  if (surprise !== null) {
    nodes.push(el('section', { class: 'insight-panel insight-banner is-full' }, [
      el('span', { class: 'insight-banner-mark', text: '!' }),
      el('span', { class: 'insight-banner-text', text: surprise.text })
    ]));
  }

  /* Movers: diverging horizontal bars. */
  const moved = movers(all, { now, limit: 4 });
  const moversPanel = insightPanel(t('Movers vs usual'), { size: 'is-4', height: 220 });
  nodes.push(moversPanel.node);
  if (moved.length === 0) {
    moversPanel.node.querySelector('.insight-canvas').replaceChildren(el('p', { class: 'view-hint', text: t('Nothing moved much this week.') }));
  } else {
    addChart(moversPanel.canvas, {
      type: 'bar',
      data: {
        labels: moved.map((row) => row.site),
        datasets: [{
          data: moved.map((row) => row.delta),
          backgroundColor: moved.map((row) => (row.delta > 0 ? '#3fb950' : '#f0883e')),
          borderRadius: 4
        }]
      },
      options: {
        indexAxis: 'y',
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: (context) => `${context.raw > 0 ? '+' : ''}${context.raw} vs usual · ${moved[context.dataIndex].current} now` } }
        },
        scales: { x: { grid: { color: theme.border }, ticks: { precision: 0 } }, y: { grid: { display: false } } }
      }
    });
  }

  /* Rhythm: weekday × hour bubble heatmap. */
  const heat = rhythmHeatmap(all, { now });
  const rhythmPanel = insightPanel(t('When you browse'), { size: 'is-8', height: 230, note: '' });
  nodes.push(rhythmPanel.node);
  const points = [];
  heat.cells.forEach((row, rowIndex) => row.forEach((count, hour) => {
    if (count > 0) points.push({ x: hour, y: 6 - rowIndex, r: 3 + Math.round((count / Math.max(1, heat.max)) * 11), visits: count });
  }));
  addChart(rhythmPanel.canvas, {
    type: 'bubble',
    data: { datasets: [{ data: points, backgroundColor: withAlpha(theme.accent, 0.65), borderColor: theme.accent, borderWidth: 0 }] },
    options: {
      plugins: {
        legend: { display: false },
        tooltip: { callbacks: {
          title: (items) => `${heat.rows[6 - Math.round(items[0].raw.y)]} ${String(items[0].raw.x).padStart(2, '0')}:00`,
          label: (item) => `${item.raw.visits} visits`
        } }
      },
      scales: {
        x: { min: 0, max: 23, offset: true, grid: { display: false }, ticks: { stepSize: 3, autoSkip: false, callback: (value) => `${Math.round(value)}:00` } },
        y: { min: 0, max: 6, offset: true, grid: { display: false }, ticks: { stepSize: 1, autoSkip: false, callback: (value) => heat.rows[6 - Math.round(value)] ?? '' } }
      }
    }
  });

  /* Sites by time of day as stacked bars. */
  const matrix = siteTimeMatrix(all, { limit: 5 });
  const daypartPanel = insightPanel(t('Sites by time of day'), { size: 'is-6', height: 230 });
  nodes.push(daypartPanel.node);
  addChart(daypartPanel.canvas, {
    type: 'bar',
    data: {
      labels: matrix.map((row) => row.site),
      datasets: DAY_PARTS.map((part, index) => ({
        label: part.label,
        data: matrix.map((row) => row.parts[part.key]),
        backgroundColor: SERIES_COLORS[index],
        borderRadius: 3
      }))
    },
    options: {
      plugins: { legend: { position: 'bottom' } },
      scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, beginAtZero: true, grid: { color: theme.border }, ticks: { precision: 0 } } }
    }
  });

  /* Daily visits over the last month. */
  const dayCounts = new Map();
  for (const visit of inRange(all, { from: now - 30 * 86_400_000 })) {
    const day = new Date(visit.visitedMs);
    dayCounts.set(day.toDateString(), (dayCounts.get(day.toDateString()) ?? 0) + 1);
  }
  const dailyLabels = [];
  const dailyData = [];
  for (let index = 29; index >= 0; index -= 1) {
    const day = new Date(now - index * 86_400_000);
    dailyLabels.push(`${day.getDate()}/${day.getMonth() + 1}`);
    dailyData.push(dayCounts.get(day.toDateString()) ?? 0);
  }
  const dailyPanel = insightPanel(t('Daily visits · last month'), { size: 'is-6', height: 230 });
  nodes.push(dailyPanel.node);
  addChart(dailyPanel.canvas, {
    type: 'bar',
    data: { labels: dailyLabels, datasets: [{ data: dailyData, backgroundColor: withAlpha(theme.accent, 0.7), borderRadius: 3, barPercentage: 0.8 }] },
    options: {
      plugins: { legend: { display: false } },
      scales: { x: { grid: { display: false }, ticks: { maxTicksLimit: 10, autoSkip: true } }, y: { beginAtZero: true, grid: { color: theme.border }, ticks: { precision: 0 } } }
    }
  });

  /* Profiles as a doughnut over the last month. */
  const split = profileSplit(all, { now });
  const profilePanel = insightPanel(t('Profiles · last month'), { size: 'is-4', height: 220 });
  nodes.push(profilePanel.node);
  if (split.profiles.length === 0) {
    profilePanel.node.querySelector('.insight-canvas').replaceChildren(el('p', { class: 'view-hint', text: t('No visits in the last month.') }));
  } else {
    addChart(profilePanel.canvas, {
      type: 'doughnut',
      data: {
        labels: split.profiles.map((row) => row.id),
        datasets: [{ data: split.profiles.map((row) => row.visits), backgroundColor: SERIES_COLORS, borderWidth: 0, hoverOffset: 4 }]
      },
      options: {
        cutout: '62%',
        plugins: {
          legend: { position: 'bottom' },
          tooltip: { callbacks: { label: (context) => `${context.label}: ${Math.round(split.profiles[context.dataIndex].share * 100)}% (${context.raw} visits)` } }
        }
      }
    });
  }

  /* Action cards: worth saving and rediscover, compact rows with one Add button each. */
  const held = collectedHeld();
  const worth = saveWorthy(all, { held, now, limit: 3 });
  const worthPanel = insightPanel(t('Worth saving'), { size: 'is-4', chart: false });
  worthPanel.node.append(worth.length === 0
    ? el('p', { class: 'view-hint', text: t('Nothing unsaved is reopened often enough yet.') })
    : el('ul', { class: 'insight-action-list' }, worth.map((row) =>
        insightRow(addressLabel(row.url), `${row.visits}× · ${row.days} days`, row.url, row.visits)
      )));
  nodes.push(worthPanel.node);

  const found = rediscover(all, { held, now, limit: 3 });
  const rediscoverPanel = insightPanel(t('Rediscover'), { size: 'is-4', chart: false });
  rediscoverPanel.node.append(found.gems.length === 0 && found.onThisDay.length === 0
    ? el('p', { class: 'view-hint', text: t('Nothing old enough to resurface yet.') })
    : el('ul', { class: 'insight-action-list' }, [
        ...found.gems.map((row) =>
          el('li', { class: 'insight-action-row' }, [
            el('span', { class: 'insight-action-label', text: addressLabel(row.url) }),
            el('span', { class: 'insight-action-meta', text: `${row.visits}× · ${row.daysAgo}d ago` }),
            addToVaultButton(row.url, row.visits)
          ])
        ),
        ...found.onThisDay.map((row) =>
          el('li', { class: 'insight-action-row' }, [
            el('span', { class: 'insight-action-label', text: addressLabel(row.url) }),
            el('span', { class: 'insight-action-meta', text: shortDate(row.visitedMs) }),
            addToVaultButton(row.url, 1)
          ])
        )
      ]));
  nodes.push(rediscoverPanel.node);

  if (activeDays28 < 14) {
    nodes.push(el('section', { class: 'insight-panel is-full' }, [
      el('p', { class: 'view-hint', text: t('Early days — ${activeDays28} of 14 active days of history. Deltas and routines sharpen as more visits accumulate.', ['Early days — ', ' of 14 active days of history. Deltas and routines sharpen as more visits accumulate.'], [activeDays28]) })
    ]));
  }

  insightsBody.append(...nodes);
}

function renderCollected() {
  const rows = collectedRows();
  const prefs = collectorPrefs();
  const legacy = legacyTotal(collectedLegacyRows);

  collectedList.dataset.view = currentView;
  collected.hidden = rows.length === 0 && legacy.visits === 0;

  if (collectedHint) {
    collectedHint.textContent = prefs.autoAdd
      ? t('Kept by the browser extension: one row per visit with its address and time. Automatic add is on — each new visit is saved in this vault while it is open and unlocked. The ⋯ menu on a row can remove it.')
      : t('Kept by the browser extension: one row per visit with its address and time. Visits stay in this browser until you add them. The ⋯ menu on a row can remove it.');
  }

  renderLegacyBlock();

  if (rows.length === 0) {
    collectedList.replaceChildren();
    collectedCount.textContent = '';
    collectedPicked.clear();
    updateCollectedBar(rows);
    return;
  }

  const pages = rows.filter((row) => row.kind === 'page');
  const all = el('input', { type: 'checkbox' });
  all.id = 'collected-all';
  all.checked = pages.length > 0 && pages.every((row) => collectedPicked.has(row.url));
  all.setAttribute('aria-label', t('Select every collected row'));

  /* The list is a table, so it gets a header; the pills view hides it with the rest of the furniture. */
  const head = el('li', { class: 'row row-head' }, [
    el('label', { class: 'row-pick' }, [all]),
    el('span', { 'aria-hidden': 'true' }),
    el('span', { text: t('Name') }),
    el('span', { text: t('Address') }),
    el('span', { class: 'clicks', text: t('Visits') }),
    el('span', { class: 'row-when', text: t('Last seen') }),
    el('span', { 'aria-hidden': 'true' })
  ]);

  collectedList.replaceChildren(head, ...rows.map(collectedRowFor));
  const items = collectedAddressItems();
  const addresses = items.length;
  const total = items.reduce((sum, item) => sum + item.visits, 0);
  collectedCount.textContent = `${addresses} ${addresses === 1 ? t('address') : t('addresses')} · ${
    total
  } ${total === 1 ? t('visit') : t('visits')}`;
  updateCollectedBar(pages);
  applyListRoles();
}

/**
 * Add a collected row to the vault, then let the extension forget it.
 *
 * The order matters: the bookmark is written first, so a lost reply leaves a duplicate the person can dismiss
 * rather than a link that was never saved. A row the vault already holds is marked as promoted, not dropped: the
 * extension keeps counting the address, so later visits to it still arrive in the bookmark's own count.
 */
/* A collected row is named by its path when it has one: three pages of one host would otherwise all be called the
   host, and the name is the only column that tells them apart at a glance. */
function nameForCollected(row) {
  try {
    const path = new URL(row.url).pathname.replace(/^\/+|\/+$/g, '');
    return path;
  } catch {
    return '';
  }
}

/** Add every collected address on one site — its pages and subdomains — to the vault in one save. */
function approveCollectedSite(site) {
  if (!site) return;
  const items = collectedAddressItems().filter((item) => siteOf(hostOf(item.url)) === site);
  if (items.length === 0) return;
  approveMany(items);
}

function approveCollected(url, visits, label = '') {
  try {
    /* The count crosses with the row: the visits were made to this address, and starting the bookmark at zero
       would throw away the only thing the extension was counting. */
    const { document: added, bookmark } = addBookmark(
      state.document,
      { url, name: nameForCollected({ url }) },
      Date.now
    );
    state.document = added;
    render();
    saveNow();
    announce(t("Added ${labelOf(bookmark)}", ["Added ",""], [labelOf(bookmark)]));
    track('bm:item_added', 'collected');
    fetchAndStoreIcon(bookmark.id, bookmark.hostname);
    /* The row is not deleted: the extension keeps counting this address, and the count keeps arriving here, which
       is what makes a bookmark opened from the browser's own list count too. The section hides it because the vault
       holds it, so it can never appear in both places. */
    void loadCollected();
  } catch (error) {
    if (error.code === 'DUPLICATE') {
      void loadCollected();
      announce(t('That address is already in your vault.'));
      return;
    }
    announce(clean(error.message));
  }
}

/* ---- one row's own actions ------------------------------------------------------------- */

let collectedMenu = null;

function closeCollectedMenu() {
  collectedMenu?.remove();
  collectedMenu = null;
  for (const button of collectedList.querySelectorAll('[data-action="more"]')) {
    button.setAttribute('aria-expanded', 'false');
  }
}

/**
 * What can be done to one collected address.
 *
 * The three answers a person actually has: keep it, stop collecting it, or forget it. "Stop collecting" is the rule
 * the Settings page also offers, brought to the row it is about — and because the extension deletes the rows a new
 * exclusion covers, the counts already collected under it go with it, which is why the question says so before it is
 * answered.
 */
function openCollectedMenu(button, row) {
  const url = row.dataset.url;
  const host = row.dataset.host || hostOf(url);
  const label = row.dataset.label || host;
  const visits = Number(row.dataset.visits) || 0;

  closeCollectedMenu();

  const entry = (text, detail, run, { danger = false } = {}) => {
    const item = el('button', { class: `row-menu-item${danger ? ' is-danger' : ''}`, type: 'button', role: 'menuitem' }, [
      el('strong', { text }),
      el('span', { text: detail })
    ]);
    item.addEventListener('click', () => {
      closeCollectedMenu();
      void run();
    });
    return item;
  };

  
  const menu = el('div', { class: 'row-menu', role: 'menu', 'aria-label': t("Actions for ${label}", ["Actions for ",""], [label]) }, [
    /* A sighted reader gets one line naming the row; the menu's own accessible name already carries it. */
    el('p', { class: 'row-menu-title', 'aria-hidden': 'true', text: label }),
    entry(t('Remove from collected'), t('forget these visits on this device'), async () => {
      await collectorBridge.dismiss([url]);
      await loadCollected();
      announce(t("Removed ${label} from the collected list.", ['Removed ', ' from the collected list.'], [label]));
    })
  ]);

  /* Measure before showing: a row near the bottom of the viewport opens its menu above the button, and
     the horizontal clamp keeps the sheet on screen at either edge. */
  menu.style.visibility = 'hidden';
  document.body.append(menu);
  const box = button.getBoundingClientRect();
  const sheet = menu.getBoundingClientRect();
  const gap = 6;
  const top = box.bottom + gap + sheet.height > window.innerHeight
    ? Math.max(gap, box.top - sheet.height - gap)
    : box.bottom + gap;
  const left = Math.max(gap, Math.min(box.left, window.innerWidth - sheet.width - gap));
  menu.style.top = `${Math.round(top)}px`;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.visibility = '';
  button.setAttribute('aria-expanded', 'true');
  collectedMenu = menu;
  menu.querySelector('button')?.focus();
}

document.addEventListener('click', (event) => {
  if (collectedMenu && !event.target.closest?.('.row-menu') && !event.target.closest?.('[data-action="more"]')) {
    closeCollectedMenu();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && collectedMenu) closeCollectedMenu();
});
window.addEventListener('resize', closeCollectedMenu);
window.addEventListener('scroll', closeCollectedMenu, true);

collectedList.addEventListener('click', (event) => {
  const expand = event.target.closest?.('[data-action="expand-group"]');
  if (expand) {
    toggleGroup(expand.dataset.group);
    return;
  }

  const more = event.target.closest?.('[data-action="more"]');
  if (more) {
    const row = more.closest('.row');
    if (row) openCollectedMenu(more, row);
    return;
  }

  const siteAdd = event.target.closest?.('[data-action="collect-site"]');
  if (!siteAdd) return;
  approveCollectedSite(siteAdd.dataset.site ?? '');
});

/* ------------------------------------------------------------------- actions */

/**
 * The site usually says what it is called. Leaving the address field asks for its <title> and
 * offers it as the name — but only while the name field is still empty and untouched, so nothing
 * the person typed is ever replaced. A failure is silence, and the host stands in as the label.
 */
async function suggestName() {
  const raw = addUrl.value.trim();
  if (raw === '' || nameTouched || addName.value.trim() !== '') return;

  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return;
  }
  if (!/^https?:$/.test(url.protocol)) return;

  const hostname = url.hostname.replace(/^www\./i, '');
  const original = addName.placeholder;
  addName.dataset.suggesting = '1';
  addName.placeholder = t('Looking for the site name…');

  const title = await fetchPageTitle(hostname).catch(() => null);

  if (addName.dataset.suggesting === '1') {
    delete addName.dataset.suggesting;
    addName.placeholder = original;
  }
  if (!title || nameTouched || addName.value.trim() !== '' || addUrl.value.trim() !== raw) return;
  /* The answer can land after the person has moved into the field; typing wins. */
  if (document.activeElement === addName) return;

  addName.value = shortenTitle(title);
}

/**
 * Page titles are written for search engines, not for a chip in a list: "GitHub · Change is
 * constant. GitHub keeps you ahead. · GitHub · GitHub" is the site's name plus its whole pitch.
 * The first segment is the name; the rest is kept only when there is no separator to cut at.
 */
function shortenTitle(title) {
  const flat = String(title).replace(/\s+/g, ' ').trim();
  if (flat.length <= 48) return flat;

  for (const separator of [' | ', ' · ', ' — ', ' - ']) {
    const [head] = flat.split(separator);
    const candidate = head.trim();
    if (candidate.length >= 3 && candidate.length < flat.length) return candidate;
  }

  /* No separator worth trusting: cut on a word boundary rather than mid-word. */
  const clipped = flat.slice(0, 48);
  const space = clipped.lastIndexOf(' ');
  return (space > 24 ? clipped.slice(0, space) : clipped).trimEnd();
}

async function handleAdd(event) {
  event.preventDefault();

  const url = addUrl.value.trim();
  const name = addName.value.trim();
  const category = addCategory.value.trim();
  if (url === '') {
    /* Silence reads as a broken button. */
    track('bm:item_add_failed', 'invalid');
    refuseAdd(t('Type the address you want to keep, then Add.'));
    return;
  }

  try {
    const { document: next, bookmark } = addBookmark(
      state.document,
      { url, name, category },
      Date.now
    );
    state.document = next;
    addUrl.value = '';
    addName.value = '';
    addCategoryCombo.set('');
    cancelSearchClear();
    searchInput.value = '';
    render();
    setAddForm(false);
    saveNow();
    announce(t("Added ${labelOf(bookmark)}", ["Added ",""], [labelOf(bookmark)]));
    track('bm:item_added', 'manual');
    fetchAndStoreIcon(bookmark.id, bookmark.hostname);
    /* Adding a page by hand is a visit when nothing has recorded one for it yet on this profile. */
    void recordManualVisit(bookmark.url, { onlyIfNone: true });

    /* Submitting before the suggestion arrived leaves the host as the label; if the site does
       have a name, put it in — unless one was typed meanwhile. */
    if (bookmark.name === '') {
      fetchPageTitle(bookmark.hostname)
        .then((title) => {
          if (!title) return;
          const current = findBookmark(bookmark.id);
          if (!current || current.name !== '') return;
          state.document = updateBookmark(state.document, bookmark.id, { name: shortenTitle(title) }, Date.now);
          render();
          saveNow();
        })
        .catch(() => {});
    }
  } catch (error) {
    if (error.code === 'DUPLICATE') {
      track('bm:item_add_failed', 'duplicate');
      cancelSearchClear();
      searchInput.value = '';
      render();
      const row = list.querySelector(`[data-id="${CSS.escape(error.existingId)}"]`);
      const label = row ? labelOf(findBookmark(error.existingId)) : t('That address');
      row?.scrollIntoView({ block: 'center' });
      row?.classList.add('flash');
      setTimeout(() => row?.classList.remove('flash'), 1400);
      /* Clear the field so the next Add is not the same refusal again, and put the person on the row that has it. */
      addUrl.value = '';
      addUrl.removeAttribute('aria-invalid');
      announce(t("“${label}” is already saved.", ['“', '” is already saved.'], [label]));
      row?.querySelector('.row-link')?.focus();
      return;
    }
    track('bm:item_add_failed', error?.code === 'LIMIT' ? 'cap' : 'invalid');
    refuseAdd(refusalFor(url, error));
  }
}

/**
 * Say what is wrong with the address, mark the field, and put the cursor back in it — the message used to be a
 * lowercase fragment in a corner while the field looked untouched.
 */
function refuseAdd(message) {
  addUrl.setAttribute('aria-invalid', 'true');
  addUrl.classList.add('invalid');
  announce(message);
  addUrl.focus();
  addUrl.select();
}

/** A refusal in a sentence, naming what was typed instead of restating the parser's own words. */
/**
 * The sentence for a refused add.
 *
 * The refusal is read by its code, not by words in its message: "at most" appears both in a URL that is too long and
 * in a vault that is full, and the first version told a full vault that its address was too long.
 */
function refusalFor(url, error) {
  const typed = url.length > 60 ? `${url.slice(0, 60)}…` : url;
  const said = clean(error?.message ?? '');

  if (error?.code === 'INVALID_URL' && /at most/.test(said)) {
    return t("That address is too long to keep — ${MAX_URL_LENGTH} characters is the limit.", ['That address is too long to keep — ', ' characters is the limit.'], [MAX_URL_LENGTH]);
  }
  if (/not a bookmark scheme/.test(said)) {
    return t("“${typed}” is not a page address. Only http and https links can be kept.", ['“', '” is not a page address. Only http and https links can be kept.'], [typed]);
  }
  if (/has no host|not a URL/.test(said)) return t("“${typed}” is not a page address — it has no site in it.", ['“', '” is not a page address — it has no site in it.'], [typed]);
  return said || t('That address could not be added.');
}

function removeBookmark(bookmark) {
  state.document = deleteBookmark(state.document, bookmark.id, Date.now);
  state.lastDeleted = bookmark;
  render();
  saveNow();
  announce(t("Deleted ${labelOf(bookmark)}", ['Deleted ', ''], [labelOf(bookmark)]), {
    action: t('Undo'),
    duration: 6000,
    onAction: () => {
      const deleted = state.lastDeleted;
      if (!deleted) return;
      state.lastDeleted = null;
      try {
        const { document: next } = addBookmark(
          state.document,
          {
            url: deleted.url,
            name: deleted.name,
            category: deleted.category,
            pinned: deleted.pinned,
            hideLabel: deleted.hideLabel,
            icon: deleted.icon,
            color: deleted.color
          },
          Date.now
        );
        state.document = next;
        render();
        saveNow();
        announce(t("Restored ${labelOf(deleted)}", ['Restored ', ''], [labelOf(deleted)]));
      } catch (error) {
        announce(clean(error.message));
      }
    }
  });
}

async function fetchAndStoreIcon(id, hostname, { fresh = false } = {}) {
  const outcome = await fetchIconOutcome(hostname, { fresh });
  if (outcome.kind !== OUTCOME_VALUE) return;

  const icon = outcome.value;
  const bookmark = findBookmark(id);
  if (!bookmark || bookmark.icon) return;
  /* The address may have been edited while the request was out: the answer for the old site must
     not be painted on the new one. */
  if (bookmark.hostname !== hostname) return;

  state.document = setBookmarkIcon(state.document, id, icon);
  localIcons = { ...localIcons, icons: { ...localIcons.icons, [hostname]: icon } };
  void rememberLocalIcons();
  render();
}

/* When each host was last asked for an icon. Kept inside the sealed document, under `iconTries`:
   it is a local courtesy about retries rather than something to show on another device, but a
   profile copy has to hold ciphertext, so it is sealed with everything else. It is keyed by a
   digest of the hostname, which keeps the map small and one shape; the digest is not what hides
   the names, the seal is. */
function readIconTries() {
  if (!state.document) return {};
  const { kept, dropped } = pruneIconTries(state.document.iconTries);
  /* A map holding a name from an earlier version, a malformed entry, or one past the season is
     rewritten without it rather than kept until the next save. */
  if (dropped > 0) writeIconTries(kept);
  return kept;
}

function writeIconTries(tries) {
  if (!state.document) return;
  /* One entry per host asked in the season; anything older is noise. The map is device state,
     stripped from the sealed copy, and written with the pictures after each batch. */
  const { kept } = pruneIconTries(tries);
  state.document = fitIconTries(
    { ...state.document, iconTries: kept },
    { maxDocumentBytes: Number.POSITIVE_INFINITY }
  );
  /* The attempt map is stripped from the sealed copy and kept with the device's pictures. */
  void rememberLocalIcons();
}

async function fetchMissingIcons({ announceDone = true, explicit = false } = {}) {
  if (iconsBusy) return 0;

  const missing = state.document.bookmarks.filter((bookmark) => !bookmark.icon);
  if (missing.length === 0) {
    if (announceDone) announce(t('Every bookmark already has an icon.'));
    return 0;
  }

  /* One request per host. A library repeats a few domains, and the Worker caches per hash, so
     asking once per bookmark only buys the same answer twice inside this page. */
  const byHost = new Map();
  for (const bookmark of missing) {
    const ids = byHost.get(bookmark.hostname);
    if (ids) ids.push(bookmark.id);
    else byHost.set(bookmark.hostname, [bookmark.id]);
  }

  /* A host that answered “no icon” is stamped. Do not keep asking it every time the button is
     pressed; the stamp is the difference between a bounded sweep and a loop that looks endless. */
  const tries = readIconTries();
  const now = Date.now();
  const recent = new Set(
    Object.entries(tries)
      .filter(([, at]) => now - Number(at) < ICON_NONE_MS)
      .map(([key]) => key)
  );
  const keyed = await Promise.all(
    [...byHost.keys()].map(async (host) => ({ host, key: await hostKey(host) }))
  );
  const candidates = keyed.filter(({ key }) => !recent.has(key)).map(({ host }) => host);

  /* Every host in this map is a site named to the server, so the list is empty unless the person
     asked for this run. See `sweepHosts`. */
  const hosts = sweepHosts(candidates, { explicit });
  if (hosts.length === 0) {
    if (announceDone) {
      announce(
        candidates.length === 0 && byHost.size > 0
          ? t('The remaining hosts were asked recently and had no icon. Try again after a week, or remove the bookmark.')
          : t('No hosts to ask for an icon.')
      );
    }
    return 0;
  }
  let done = 0;
  let added = 0;
  let unsavedBatches = 0;

  iconsBusy = true;
  /* A sync already in flight was started before this flag existed. Let it finish before the
     sweep starts editing the document, so the two do not merge and overwrite each other. */
  while (syncBusy) {
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  iconProgress = { done: 0, total: hosts.length };
  updateStatusLine();
  try {
    /* The queue in icons.js paces the requests; a batch is only how many answers are folded into
       the vault, and saved, at once. The rounds exist for refusals: the edge may decline a few
       hosts in a big run, and those are asked again after a pause instead of being stamped. */
    let pending = hosts;
    for (let attempt = 0; pending.length > 0; attempt += 1) {
      const refused = [];

      for (let at = 0; at < pending.length; at += ICON_BATCH) {
        const batch = pending.slice(at, at + ICON_BATCH);
        const results = await Promise.all(
          batch.map(async (hostname) => ({
            host: hostname,
            outcome: await fetchIconOutcome(hostname, { fresh: true }),
            attempt
          }))
        );

        const filled = results.filter(({ outcome }) => outcome.kind === OUTCOME_VALUE);
        if (filled.length > 0) {
          let next = state.document;
          for (const { host: hostname, outcome } of filled) {
            for (const id of byHost.get(hostname) ?? []) {
              if (next.bookmarks.some((bookmark) => bookmark.id === id && !bookmark.icon)) {
                next = setBookmarkIcon(next, id, outcome.value);
                added += 1;
              }
            }
          }
          state.document = next;
          render();

          /* Icons are local to this device and stripped before the seal, so this save never pushes:
             saving after every four would send the same sealed blob fifty times for one import. */
          unsavedBatches += 1;
          if (unsavedBatches >= ICON_SAVE_EVERY) {
            await rememberLocalIcons();
            unsavedBatches = 0;
          }
        }

        done += batch.length;
        iconProgress = { done: Math.min(done, hosts.length), total: hosts.length };
        updateStatusLine();

        /* A host that answered — with an icon or with "no icon" — is stamped, so the document says
           which sites have been asked. A refusal is not an answer: it leaves the entry alone and
           comes back scheduled. Written per batch so a closed tab does not lose what it spent. */
        refused.push(...(await stampAnswers(tries, results, Date.now())));
        if (results.some(({ outcome }) => isAnswer(outcome))) writeIconTries(tries);
      }

      if (refused.length === 0 || attempt >= ICON_RETRY_ATTEMPTS) break;

      /* Only the refused hosts, and only after the pause the edge or the backoff asked for. The
         queue spaces these like any other request, so a retry is not a second burst. */
      await new Promise((resolve) => setTimeout(resolve, Math.max(...refused.map((entry) => entry.delayMs))));
      pending = refused.map(({ host }) => host);
    }

    if (unsavedBatches > 0) await rememberLocalIcons();
    if (announceDone) {
      const left = state.document.bookmarks.filter((bookmark) => !bookmark.icon).length;
      announce(
        left === 0
          ? t("Added ${added} icon${added === 1 ? '' : 's'}.", ['Added ', ' icon', '.'], [added, added === 1 ? '' : 's'])
          : t("Added ${added} icon${added === 1 ? '' : 's'}. ${left} still ${left === 1 ? 'has' : 'have'} no icon: the host did not answer or has none.", ['Added ', ' icon', '. ', ' still ', ' no icon: the host did not answer or has none.'], [added, added === 1 ? '' : 's', left, left === 1 ? 'has' : 'have'])
      );
    }
    return added;
  } finally {
    iconProgress = null;
    iconsBusy = false;
    updateStatusLine();
  }
}

async function removeAllIcons() {
  state.document = {
    ...state.document,
    bookmarks: state.document.bookmarks.map((bookmark) =>
      bookmark.icon ? { ...bookmark, icon: null } : bookmark
    ),
    collectedIcons: {},
    iconTries: {}
  };
  localIcons = { icons: {}, collected: {}, tries: {} };
  await iconStore.clear();
  render();
  announce(t('Icons removed.'));
}

function openEditModal(bookmark) {
  const url = el('input', { type: 'text', value: bookmark.url, autocomplete: 'off', spellcheck: 'false' });
  const name = el('input', { type: 'text', value: bookmark.name, maxlength: 120, autocomplete: 'off' });
  const category = el('input', {
    type: 'text',
    value: normaliseCategory(bookmark.category),
    maxlength: MAX_CATEGORY_LENGTH,
    placeholder: t('No category'),
    autocomplete: 'off',
    spellcheck: 'false',
    role: 'combobox',
    'aria-label': 'Category',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': 'edit-category-options'
  });
  const categoryMenu = el('div', {
    id: 'edit-category-options',
    class: 'category-combo-list',
    role: 'listbox',
    'aria-label': 'Categories',
    hidden: true
  });
  const categoryCombo = createCategoryCombo(category, categoryMenu);
  const categoryField = el('span', { class: 'category-combo' }, [category, categoryMenu]);
  const pinned = el('input', { type: 'checkbox', checked: bookmark.pinned });
  const iconOnly = el('input', { type: 'checkbox', checked: bookmark.hideLabel });

  /* The page's own title, offered when the address is edited. A name belongs to the site it came
     from; moving the address to another site used to leave the old name on the new link with no
     way to know it was out of date. The offer is a decision, never a replacement: the person picks
     Use or Keep. Only the sentence is the live region; the choices around it are ordinary buttons,
     so a screen reader hears the offer once and the buttons keep their own names. */
  const titleHintText = el('span', {
    class: 'title-hint-text',
    role: 'status',
    'aria-live': 'polite'
  });
  const useTitle = el('button', { class: 'button button-quiet title-hint-action', type: 'button', text: t('Use') });
  const keepTitle = el('button', { class: 'button button-quiet title-hint-action', type: 'button', text: t('Keep') });
  useTitle.setAttribute('aria-label', t('Use the new site name'));
  keepTitle.setAttribute('aria-label', t('Keep the current name'));
  const titleHint = el('div', { class: 'title-hint', hidden: true }, [
    titleHintText,
    useTitle,
    keepTitle
  ]);

  const error = el('p', { class: 'form-error', hidden: true });

  const saveButton = el('button', { class: 'button button-primary', type: 'button', text: t('Save') });
  const deleteButton = el('button', {
    class: 'button button-danger',
    type: 'button',
    text: 'Delete'
  });
  const cancelButton = el('button', { class: 'button button-quiet', type: 'button', text: t('Cancel') });

  /* Address → title look-ups for this sheet. `titleSeq` discards an answer that a later address
     overtook; `dismissedAt` remembers a name the person chose to keep so the offer does not come
     back for that same address; `lookupRun` is the look-up Save waits for so a fast Save cannot
     slip past the offer. */
  let titleTimer = 0;
  let titleSeq = 0;
  let offeredTitle = '';
  let dismissedAt = '';
  let lookupRun = null;
  let lookupTarget = '';
  let sheetClosed = false;

  const modal = openModal({
    title: t('Edit bookmark'),
    body: [
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: t('Address') }),
        url
      ]),
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: t('Name') }),
        name
      ]),
      titleHint,
      el('div', { class: 'field' }, [
        el('span', { class: 'field-label', text: 'Category' }),
        categoryField
      ]),
      /* The switchable row options come before the read-only timeline, so they are reachable without
         scrolling past a long history. */
      el('div', { class: 'edit-options' }, [
        el('label', { class: 'edit-option' }, [pinned, el('span', { text: t('Pin to the top') })]),
        el('label', { class: 'edit-option' }, [
          iconOnly,
          el('span', { text: t('Show as icon only') })
        ])
      ]),
      error
    ],
    actions: [deleteButton, cancelButton, saveButton],
    onClose: () => {
      sheetClosed = true;
      clearTimeout(titleTimer);
      titleTimer = 0;
      titleSeq += 1;
      categoryCombo.close();
    }
  });

  cancelButton.addEventListener('click', () => modal.close());

  function hideTitleHint() {
    titleHint.hidden = true;
    titleHintText.textContent = '';
    offeredTitle = '';
  }

  function lookupEditedTitle() {
    if (titleTimer) {
      clearTimeout(titleTimer);
      titleTimer = 0;
    }
    let next;
    try {
      next = normalizeUrl(url.value);
    } catch {
      /* An address that does not parse has no site to ask about; Save will say what is wrong. */
      titleSeq += 1;
      hideTitleHint();
      return Promise.resolve();
    }
    if (next.url === bookmark.url || next.url === dismissedAt) {
      titleSeq += 1;
      hideTitleHint();
      return Promise.resolve();
    }
    /* A look-up already asking about this address is the answer Save should wait for, not a second ask. */
    if (lookupRun && lookupTarget === next.url) return lookupRun;
    const seq = ++titleSeq;
    const hostname = next.hostname.replace(/^www\./i, '');
    lookupTarget = next.url;
    lookupRun = fetchPageTitle(hostname)
      .catch(() => null)
      .then((title) => {
        if (seq !== titleSeq || sheetClosed) return;
        let current;
        try {
          current = normalizeUrl(url.value);
        } catch {
          return;
        }
        if (current.url !== next.url) return;
        const label = title ? shortenTitle(title) : '';
        if (label === '' || label === name.value.trim()) {
          hideTitleHint();
          return;
        }
        /* Nothing typed to lose: the add form fills an empty name the same way. */
        if (name.value.trim() === '') {
          name.value = label;
          hideTitleHint();
          return;
        }
        offeredTitle = label;
        titleHintText.textContent = t("${hostname} calls itself “${label}”.", ["", " calls itself “", "”."], [hostname, label]);
        titleHint.hidden = false;
      });
    return lookupRun;
  }

  url.addEventListener('input', () => {
    clearTimeout(titleTimer);
    titleTimer = setTimeout(lookupEditedTitle, TITLE_SUGGEST_DELAY_MS);
  });

  name.addEventListener('input', () => {
    /* Typing a name is already the decision; an offer left on screen would only argue with it. */
    if (!titleHint.hidden) hideTitleHint();
  });

  useTitle.addEventListener('click', () => {
    if (offeredTitle === '') return;
    name.value = offeredTitle;
    hideTitleHint();
    name.focus();
  });

  keepTitle.addEventListener('click', () => {
    try {
      dismissedAt = normalizeUrl(url.value).url;
    } catch {
      /* Nothing to dismiss: the address does not parse. */
    }
    titleSeq += 1;
    hideTitleHint();
  });

  saveButton.addEventListener('click', async () => {
    if (saveButton.disabled) return;
    error.hidden = true;
    /* Enter or Save can arrive inside the pause the look-up waits out, or while the answer is on
       its way. Save waits for that answer instead of writing the old site's name over the new one:
       when the answer is an offer, the sheet stays open for Use or Keep. */
    const pending = titleTimer ? lookupEditedTitle() : lookupRun;
    if (pending && titleHint.hidden) {
      saveButton.disabled = true;
      await pending.catch(() => {});
      if (sheetClosed) return;
      saveButton.disabled = false;
      if (!titleHint.hidden) return;
    }
    try {
      const next = updateBookmark(
        state.document,
        bookmark.id,
        {
          url: url.value,
          name: name.value,
          category: categoryCombo.input.value,
          pinned: pinned.checked,
          hideLabel: iconOnly.checked
        },
        Date.now
      );
      const edited = next.bookmarks.find((entry) => entry.id === bookmark.id);
      /* A picture belongs to the site it came from. When the address now points at another host,
         the old site's icon is not this one's: drop it and ask for the new host's. */
      const hostChanged = Boolean(edited) && edited.hostname !== bookmark.hostname;
      let applied = hostChanged ? setBookmarkIcon(next, bookmark.id, null) : next;
      /* A category belongs to the domain now: a change made in this sheet reaches every bookmark of
         the same site, so one domain never carries two categories. */
      if (edited && categoryKey(categoryCombo.input.value) !== categoryKey(bookmark.category)) {
        applied = setSiteCategory(applied, siteOf(edited.hostname), categoryCombo.input.value, Date.now);
      }
      state.document = applied;
      modal.close();
      render();
      saveNow();
      announce(t('Saved.'));
      if (hostChanged) fetchAndStoreIcon(bookmark.id, edited.hostname, { fresh: true });
    } catch (problem) {
      /* An offer beside an address that cannot be saved would only invite a click that fails with it. */
      hideTitleHint();
      const existing =
        problem?.code === 'DUPLICATE' && problem.existingId ? findBookmark(problem.existingId) : null;
      error.textContent = existing
        ? t("That address is already kept as “${labelOf(existing)}”.", ["That address is already kept as “", "”."], [labelOf(existing)])
        : clean(problem.message);
      error.hidden = false;
    }
  });

  deleteButton.addEventListener('click', () => {
    modal.close();
    removeBookmark(bookmark);
  });

  url.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') saveButton.click();
  });
}

/**
 * The one category a domain carries, edited on the domain row itself.
 *
 * Every bookmark of the site is rewritten in one save; an empty value clears the category for the
 * whole site. The sheet reuses the category field, so the same names are offered as everywhere else.
 */
function openSiteCategoryModal(site) {
  if (!site) return;
  const current =
    state.document.bookmarks.find((bookmark) => siteOf(bookmark.hostname) === site)?.category ?? '';
  const category = el('input', {
    type: 'text',
    value: normaliseCategory(current),
    maxlength: MAX_CATEGORY_LENGTH,
    placeholder: t('No category'),
    autocomplete: 'off',
    spellcheck: 'false',
    role: 'combobox',
    'aria-label': 'Category',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': 'site-category-options'
  });
  const categoryMenu = el('div', {
    id: 'site-category-options',
    class: 'category-combo-list',
    role: 'listbox',
    'aria-label': 'Categories',
    hidden: true
  });
  createCategoryCombo(category, categoryMenu);
  const error = el('p', { class: 'form-error', hidden: true });
  const saveButton = el('button', { class: 'button button-primary', type: 'button', text: t('Save') });
  const cancelButton = el('button', { class: 'button button-quiet', type: 'button', text: t('Cancel') });

  const modal = openModal({
    title: t('Category for ${site}', ['Category for ', ''], [site]),
    body: [
      el('label', { class: 'field' }, [
        el('span', { class: 'field-label', text: t('Category') }),
        el('span', { class: 'category-combo' }, [category, categoryMenu])
      ]),
      el('p', {
        class: 'modal-note',
        text: t('Every bookmark on ${site} takes this category.', ['Every bookmark on ', ' takes this category.'], [site])
      }),
      error
    ],
    actions: [cancelButton, saveButton]
  });

  cancelButton.addEventListener('click', () => modal.close());

  const save = () => {
    error.hidden = true;
    try {
      const next = setSiteCategory(state.document, site, category.value, Date.now);
      if (next !== state.document) {
        state.document = next;
        saveNow();
        render();
      }
      modal.close();
    } catch (problem) {
      error.textContent = clean(problem.message);
      error.hidden = false;
    }
  };

  saveButton.addEventListener('click', save);
  category.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
    }
  });

  category.focus();
}

/**
 * A search is how one bookmark is found. Opening it schedules the field and the filtered list
 * to clear, so the person lands back on everything instead of a filter they no longer typed.
 *
 * Nothing is scheduled unless the query is actually narrowing the list, and typing again
 * cancels the pending clear. The callback re-checks both the query and the document, so a
 * render, a reload or a lock between the open and the delay leaves the field alone.
 */
function scheduleSearchClear() {
  if (!state.document || !searchNarrowsList(state.document, searchInput.value)) return;

  const query = searchInput.value;
  cancelSearchClear();
  searchClearTimer = setTimeout(() => {
    searchClearTimer = 0;
    if (!state.document || searchInput.value !== query) return;
    if (!searchNarrowsList(state.document, query)) return;
    searchInput.value = '';
    render();
  }, SEARCH_CLEAR_DELAY_MS);
}

function cancelSearchClear() {
  if (!searchClearTimer) return;
  clearTimeout(searchClearTimer);
  searchClearTimer = 0;
}

/* -------------------------------------------------------------- manual order (drag / keyboard) */

/** Every row the main list draws, in the order it draws them. */
function allManualRows() {
  return [...list.querySelectorAll(':scope > .row:not(.row-head)')].filter((row) => row.dataset.id);
}

/**
 * The rows a move belongs to: every drawn row in a flat list, or the rows of the dragged
 * bookmark's own category while the list is grouped by category.
 */
function manualRowsFor(row) {
  const rows = allManualRows();
  if (list.dataset.grouped !== 'true' || !row) return rows;
  const key = row.dataset.categoryKey ?? '';
  return rows.filter((candidate) => (candidate.dataset.categoryKey ?? '') === key);
}

/**
 * Store the relative order of one subset of rows. The slots that subset already held in the saved
 * order are refilled in the new order; rows outside it — filtered out, or in another category
 * section — keep their places.
 */
function commitManualOrder(ids) {
  if (!state.document || ids.length === 0) return;
  const chosen = new Set(ids);
  const normalized = normalizeManualOrder(state.document.bookmarks, manualOrder);
  let next = 0;
  const merged = normalized.map((id) => (chosen.has(id) ? ids[next++] : id));
  while (next < ids.length) merged.push(ids[next++]);
  if (merged.length === manualOrder.length && merged.every((id, at) => id === manualOrder[at])) return;
  manualOrder = merged;
  writeManualOrder(merged);
}

function commitManualOrderFromList(row) {
  commitManualOrder(manualRowsFor(row).map((candidate) => candidate.dataset.id));
}

/** Move one row by `direction` (-1 or 1) inside its group. Returns the new index, or null. */
function manualMove(row, direction) {
  const rows = manualRowsFor(row);
  const at = rows.indexOf(row);
  const to = at === -1 ? -1 : at + direction;
  if (to < 0 || to >= rows.length) return null;
  const anchor = direction < 0 ? rows[to] : rows[to].nextSibling;
  moveManualRowsWithShift(() => list.insertBefore(row, anchor), row);
  commitManualOrderFromList(row);
  return to;
}

function announceManualPosition(row) {
  const rows = manualRowsFor(row);
  const at = rows.indexOf(row);
  if (at === -1) return;
  const name = row.querySelector('.row-name')?.textContent || 'Bookmark';
  const grouped = list.dataset.grouped === 'true';
  const category = grouped
    ? normaliseCategory(findBookmark(row.dataset.id)?.category) || 'Uncategorized'
    : '';
  announce(
    `${name} moved to position ${at + 1} of ${rows.length}${category === '' ? '' : ` in ${category}`}`
  );
}

let manualDrag = null;
/* A render that arrives while a row is lifted would replace the nodes under the pointer; it waits for the drop. */
let renderDeferred = false;

function manualReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/** A short FLIP for the rows that move out of the way; the dragged row itself stays the slot. */
function moveManualRowsWithShift(mutate, moved) {
  const rows = allManualRows();
  const reduced = manualReducedMotion();
  const before = new Map();
  if (!reduced) {
    for (const row of rows) before.set(row, row.getBoundingClientRect());
  }
  mutate();
  if (reduced) return;
  for (const row of rows) {
    if (row === moved) continue;
    const from = before.get(row);
    if (!from) continue;
    const to = row.getBoundingClientRect();
    const dx = from.left - to.left;
    const dy = from.top - to.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
    row.style.transition = 'none';
    row.style.transform = `translate(${dx}px, ${dy}px)`;
    void row.offsetWidth;
    row.style.transition = 'transform 170ms cubic-bezier(0.2, 0.7, 0.2, 1)';
    row.style.transform = '';
    clearTimeout(row.manualShiftTimer);
    row.manualShiftTimer = setTimeout(() => {
      row.style.transition = '';
      row.style.transform = '';
      row.manualShiftTimer = 0;
    }, 240);
  }
}

function manualPointerBeforeRow(row, x, y) {
  const rect = row.getBoundingClientRect();
  if (currentView === 'list') return y < rect.top + rect.height / 2;
  if (y < rect.top) return true;
  if (y > rect.bottom) return false;
  return x < rect.left + rect.width / 2;
}

function manualMoveUnderPointer(row, x, y) {
  const others = manualRowsFor(row).filter((candidate) => candidate !== row);
  if (others.length === 0) return;
  const target = others.find((candidate) => manualPointerBeforeRow(candidate, x, y));
  if (target) {
    if (row.nextElementSibling !== target) {
      moveManualRowsWithShift(() => list.insertBefore(row, target), row);
      if (manualDrag) manualDrag.moved = true;
    }
    return;
  }
  const last = others[others.length - 1];
  if (last.nextElementSibling !== row) {
    moveManualRowsWithShift(() => list.insertBefore(row, last.nextElementSibling), row);
    if (manualDrag) manualDrag.moved = true;
  }
}

/** The floating copy that follows the pointer while the real row marks the slot it will take. */
function createManualGhost(row) {
  const rect = row.getBoundingClientRect();
  const ghost = row.cloneNode(true);
  ghost.classList.add('drag-ghost');
  ghost.classList.remove('is-dragging');
  ghost.removeAttribute('data-id');
  ghost.removeAttribute('data-category-key');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.querySelectorAll('a, button, input, select, textarea').forEach((node) => {
    node.setAttribute('tabindex', '-1');
    node.removeAttribute('href');
  });
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  ghost.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0) scale(1)`;
  list.append(ghost);
  return ghost;
}

function beginManualDrag() {
  if (!manualDrag || manualDrag.dragging) return;
  const drag = manualDrag;
  drag.dragging = true;
  clearTimeout(drag.longPress);
  drag.longPress = 0;
  const rect = drag.row.getBoundingClientRect();
  drag.offsetX = drag.lastX - rect.left;
  drag.offsetY = drag.lastY - rect.top;
  drag.ghost = createManualGhost(drag.row);
  drag.row.classList.add('is-dragging');
  list.classList.add('is-reordering');
  window.getSelection?.()?.removeAllRanges?.();
  try {
    drag.row.setPointerCapture(drag.pointerId);
  } catch {
    /* A pointer the browser will not capture still reaches the window listeners below. */
  }
  window.addEventListener('keydown', onManualDragKey);
  drag.raf = requestAnimationFrame(manualDragTick);
}

function manualDragTick() {
  const drag = manualDrag;
  if (!drag || !drag.dragging) return;
  const x = drag.lastX - drag.offsetX;
  const y = drag.lastY - drag.offsetY;
  if (drag.ghost) drag.ghost.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.015)`;
  /* A long list has to come to the pointer: scroll while the drag rests near either edge. */
  const edge = 72;
  let dy = 0;
  if (drag.lastY < edge) dy = -Math.ceil(Math.min(22, (edge - drag.lastY) / 3));
  else if (drag.lastY > window.innerHeight - edge) {
    dy = Math.ceil(Math.min(22, (drag.lastY - (window.innerHeight - edge)) / 3));
  }
  if (dy !== 0) window.scrollBy(0, dy);
  manualMoveUnderPointer(drag.row, drag.lastX, drag.lastY);
  drag.raf = requestAnimationFrame(manualDragTick);
}

function onManualDragKey(event) {
  if (event.key !== 'Escape' || !manualDrag?.dragging) return;
  event.preventDefault();
  endManualDrag(false);
}

function endManualDrag(commit) {
  const drag = manualDrag;
  if (!drag) return;
  manualDrag = null;
  clearTimeout(drag.longPress);
  cancelAnimationFrame(drag.raf);
  window.removeEventListener('pointermove', onManualPointerMove);
  window.removeEventListener('pointerup', onManualPointerUp);
  window.removeEventListener('pointercancel', onManualPointerCancel);
  window.removeEventListener('keydown', onManualDragKey);

  if (!drag.dragging) {
    /* A press that never became a drag still held renders back; draw the one that waited. */
    if (renderDeferred) {
      renderDeferred = false;
      render();
    }
    return;
  }
  drag.row.classList.remove('is-dragging');
  list.classList.remove('is-reordering');
  try {
    drag.row.releasePointerCapture(drag.pointerId);
  } catch {
    /* Already released. */
  }

  if (commit) {
    if (drag.moved) {
      commitManualOrderFromList(drag.row);
      announceManualPosition(drag.row);
    }
  } else {
    render();
  }

  const ghost = drag.ghost;
  if (ghost) {
    if (commit && !manualReducedMotion()) {
      const rect = drag.row.getBoundingClientRect();
      ghost.style.transition =
        'transform 150ms cubic-bezier(0.2, 0.7, 0.2, 1), opacity 150ms ease';
      ghost.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0) scale(1)`;
      ghost.style.opacity = '0';
      setTimeout(() => ghost.remove(), 160);
    } else {
      ghost.remove();
    }
  }

  /* A drag that ends over the same link must not also open it. The click, when it comes, is the
     gesture the browser still reports after the pointer is released; only a click inside a row
     is swallowed, so a control outside the list keeps its own click. */
  const swallow = (event) => {
    if (!event.target.closest?.('.row')) return;
    event.preventDefault();
    event.stopPropagation();
  };
  window.addEventListener('click', swallow, { capture: true });
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 100);

  /* A repaint that asked to happen mid-drag (a poll, a saved visit) is drawn once the list is settled. */
  if (renderDeferred) {
    renderDeferred = false;
    render();
  }
}

function onManualPointerDown(event) {
  if (sortInput.value !== 'manual' || !state.document || manualDrag) return;
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  const row = event.target.closest?.('.row');
  if (!row || row.classList.contains('row-head') || !row.dataset.id) return;
  if (event.target.closest('button, input, select, textarea')) return;

  /* In the list a pointer lifts the row from its hover grip; pills are their own handle. A touch
     has no hover, so a short hold anywhere on the row starts the same lift. */
  const pills = currentView === 'pills';
  if (event.pointerType !== 'touch' && !pills && !event.target.closest('.row-grip')) return;

  const rect = row.getBoundingClientRect();
  manualDrag = {
    pointerId: event.pointerId,
    row,
    startX: event.clientX,
    startY: event.clientY,
    lastX: event.clientX,
    lastY: event.clientY,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
    dragging: false,
    moved: false,
    touch: event.pointerType === 'touch',
    longPress: 0,
    ghost: null,
    raf: 0
  };

  /* Touch scrolls the page when a finger moves, so a touch drag begins with a short hold instead
     of a movement threshold: a scroll never reaches pointermove with the drag still waiting. */
  if (manualDrag.touch) {
    manualDrag.longPress = setTimeout(() => {
      if (manualDrag && !manualDrag.dragging) beginManualDrag();
    }, 320);
  }
  window.addEventListener('pointermove', onManualPointerMove);
  window.addEventListener('pointerup', onManualPointerUp);
  window.addEventListener('pointercancel', onManualPointerCancel);
}

function onManualPointerMove(event) {
  const drag = manualDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  drag.lastX = event.clientX;
  drag.lastY = event.clientY;
  const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
  if (!drag.dragging) {
    if (drag.touch) {
      if (moved > 8) endManualDrag(false);
      return;
    }
    if (moved < 6) return;
    beginManualDrag();
  }
  if (event.cancelable) event.preventDefault();
}

function onManualPointerUp(event) {
  if (!manualDrag || event.pointerId !== manualDrag.pointerId) return;
  const drag = manualDrag;
  if (drag.dragging) {
    if (drag.ghost) {
      const x = drag.lastX - drag.offsetX;
      const y = drag.lastY - drag.offsetY;
      drag.ghost.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.015)`;
    }
    manualMoveUnderPointer(drag.row, drag.lastX, drag.lastY);
  }
  endManualDrag(true);
}

function onManualPointerCancel(event) {
  if (!manualDrag || event.pointerId !== manualDrag.pointerId) return;
  endManualDrag(false);
}

function handleListClick(event) {
  const addButton = event.target.closest('button[data-action="add-category"]');
  if (addButton) {
    event.preventDefault();
    event.stopPropagation();
    openAddForCategory(addButton.dataset.category ?? '');
    return;
  }

  const button = event.target.closest('button[data-action]');
  if (button) {
    event.preventDefault();
    event.stopPropagation();

    if (button.dataset.action === 'expand-group') {
      toggleGroup(button.dataset.group);
      return;
    }

    if (button.dataset.action === 'site-category') {
      openSiteCategoryModal(button.dataset.site);
      return;
    }

    const row = button.closest('.row');
    const bookmark = row ? findBookmark(row.dataset.id) : null;
    if (!bookmark) return;

    if (button.dataset.action === 'pin') {
      state.document = togglePin(state.document, bookmark.id, Date.now);
      render();
      saveNow();
      return;
    }

    if (button.dataset.action === 'edit') {
      openEditModal(bookmark);
      return;
    }

    if (button.dataset.action === 'remove') {
      removeBookmark(bookmark);
    }
    return;
  }

  countLinkVisit(event);
}

/**
 * Count one open of a bookmark link.
 *
 * A right-click does not fire `click` at all — it fires `contextmenu`, and on some browsers `auxclick` too. All three
 * reach this function, so every way of opening a row raises the count once, with or without the collector. The native
 * menu is never cancelled: choosing an item there is browser UI, and the count belongs to the gesture on the link.
 *
 * The visit is not prevented: the browser opens the tab, and the count is written behind it. The list re-sorts only
 * after the visit has been handled.
 */
function countLinkVisit(event) {
  const link = event.target.closest('a.row-link');
  /* A row with no address — the URL rule refused it — has nothing to open, so it is not a visit. */
  if (!link || !link.hasAttribute('href')) return;

  const row = link.closest('.row');
  const bookmark = row ? findBookmark(row.dataset.id) : null;
  if (!bookmark) return;

  /* While the collector is counting this browser, the load this click causes is written by the extension as this
     device's visit; with nothing counting it, the page writes one itself. Either way a visit is a row, never a count. */
  const counting = collectedSnapshot?.policy?.enabled === true;

  /* The browser has the page; the filtered list behind it is no longer being read. */
  scheduleSearchClear();

  const reorder = sortInput.value === 'clicks' || sortInput.value === 'lastClicked';
  const done = () => {
    if (reorder && state.document) render();
    else if (row.isConnected) {
      const counter = row.querySelector('.clicks');
      const total = visitCountFor(bookmark.url);
      if (counter) {
        counter.textContent = String(total);
        counter.setAttribute('aria-label', `${total} ${total === 1 ? t('visit') : t('visits')}`);
      }
    }
  };

  if (counting) setTimeout(done, 900);
  else void recordManualVisit(bookmark.url).then(done);
}

/* One right-click can arrive as both `contextmenu` and `auxclick`, in either order. Count it once: the next press
   starts a new gesture, and the time bound also releases one opened from the keyboard without a press. */
let countedSecondaryLink = null;
function handleSecondaryClick(event) {
  const link = event.target.closest('a.row-link');
  if (!link) return;
  const now = Date.now();
  if (countedSecondaryLink && countedSecondaryLink.link === link && now - countedSecondaryLink.at < 2000) return;
  countedSecondaryLink = { link, at: now };
  countLinkVisit(event);
}

/* --------------------------------------------------------------- import / export */

function download(filename, text, type) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const anchor = el('a', { href: url, download: filename });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function exportSealedBackup() {
  await saveNow();
  if (!state.sealed) {
    track('bm:export_failed', 'not_saved');
    announce(t('The vault has not been saved yet.'));
    return;
  }
  /* The collected history rides in its own sealed box under the same key, so one file restores both halves of this
     browser profile and nothing about it is readable without the phrase. */
  const history = await profileHistory();
  const historyBox = await sealHistory(state.key, history, state.accountId);
  const envelope = exportSealedProfile(state.sealed, historyBox);
  download(`bookmarks-backup-${today()}.json`, JSON.stringify(envelope, null, 2), 'application/json');
  track('bm:export', 'sealed');
  announce(t('Sealed backup downloaded.'));
}

async function exportPlainFile() {
  /* The same list the sealed copy carries: pictures and the local log are this device's, and a plain file that carried
     them would be several times larger for data a browser has no use for. The collected history still rides beside
     the document: a plain backup that left it out was only half a backup. */
  const document = documentForSeal(state.document);
  const history = await profileHistory();
  const envelope = exportPlainProfile(document, history);
  download(`bookmarks-${today()}.json`, JSON.stringify(envelope, null, 2), 'application/json');
  track('bm:export', 'plain');
  announce(t('Plain export downloaded. It is not encrypted.'));
}

function exportBrowserFile() {
  download(`bookmarks-${today()}.html`, exportBrowserBookmarks(state.document), 'text/html');
  track('bm:export', 'html');
  announce(t('Browser bookmark file downloaded.'));
}

async function handleImport({ onFilePicked } = {}) {
  const file = await pickFile('.json,.html,.htm,application/json,text/html');
  if (!file) return;
  /* Settings stays open until a file is actually chosen: canceling the picker used to close the
     pane the import button lives in, which is a door that swings shut before anyone walks out. */
  importFlowOpen = true;
  track('bm:import_start');
  onFilePicked?.();

  /* The size is known before the file is read, so a hostile or mistaken file is refused without
     ever being held in the tab as text. The module refuses the same length again once it has a
     string, because this check is the one a caller can forget. */
  if (file.size > MAX_IMPORT_BYTES) {
    importFlowOpen = false;
    track('bm:import_failed', 'too_large');
    announce(t('That file is too large to import; nothing was read.'), { duration: 6000 });
    return;
  }

  const text = await file.text();
  let parsed;

  try {
    const looksLikeHtml = /netscape-bookmark-file|<a\s[^>]*href\s*=/i.test(text);
    track('bm:import', looksLikeHtml ? 'html' : 'plain');
    parsed = looksLikeHtml ? importBrowserBookmarks(text) : importPlain(text);
  } catch (error) {
    importFlowOpen = false;
    track('bm:import_failed', 'schema');
    announce(clean(error.message), { duration: 6000 });
    return;
  }

  /* The file's reader already drops an entry it cannot open; the whole document it built is read
     through the same rule once more, so a file cannot reach the list through a reader that ever
     grows laxer than `normalizeUrl`. */
  const { document: parsedDocument, dropped } = await readDocument(parsed.document);
  const collected = Array.isArray(parsed.collected) ? parsed.collected : [];
  const history = parsed.history ?? normalizeHistory(null);
  const historyVisits = history.visits.length + history.extension.visits.length;
  const historyEarlier = history.earlier.length + history.extension.earlier.length;
  const historyCount = historyVisits + historyEarlier;
  const fileCollected = collected.length + historyCount;

  if (parsedDocument.bookmarks.length === 0 && fileCollected === 0) {
    importFlowOpen = false;
    track('bm:import_failed', 'empty');
    announce(
      t("Nothing in that file could be imported.${dropped > 0 ? ` ${droppedSentence(dropped)}` : ''}", ['Nothing in that file could be imported.', ''], [dropped > 0 ? ` ${droppedSentence(dropped)}` : '']),
      { duration: 5000 }
    );
    return;
  }

  /* Two different collisions, counted apart: the file repeating itself, and the file meeting
     what this vault already holds. Saying "duplicates 1" for either one is what made the dialog
     unreadable. */
  const incoming = parsedDocument.bookmarks;
  const existingUrls = new Set(state.document.bookmarks.map((bookmark) => bookmark.url));
  const alreadyHere = incoming.filter((bookmark) => existingUrls.has(bookmark.url)).length;
  const fresh = incoming.length - alreadyHere;
  const repeats = parsed.statistics.repeats ?? [];
  const unreadable = parsed.statistics.skipped ?? 0;
  /* Nothing was wrong with these entries: the vault has no room. Said apart from `unreadable`, because "could not be
     read" about a perfectly good address sends the reader looking for a fault in their file. */
  /* What the file held, not what survived it. */
  const held = Math.max(parsed.statistics.seen ?? 0, incoming.length + unreadable);
  /* One line per address in the example, however many times the file repeated it. */
  const repeatUrls = [...new Set(repeats.map((repeat) => repeat.url).filter(Boolean))];

  const choice = await new Promise((resolve) => {
    let settled = false;

    function finish(value) {
      if (settled) return;
      settled = true;
      modal.close();
      resolve(value);
    }

    const modal = openModal({
      title: t('Import bookmarks'),
      body: [
        el('p', {
          class: 'modal-note',
          text:
            held === 0 && fileCollected > 0
              ? t("That file holds ${fileCollected} collected ${fileCollected === 1 ? 'link' : 'links'} and no bookmarks.", ['That file holds ', ' collected ', ' and no bookmarks.'], [fileCollected, fileCollected === 1 ? t('link') : t('links')])
              : t("That file holds ${held} bookmark${held === 1 ? '' : 's'}.", ["That file holds "," bookmark","."], [held, held === 1 ? '' : 's'])
        }),
        ...(held === 0
          ? []
          : [
              el('p', {
                class: 'modal-note',
                text:
                  repeats.length === 0
                    ? t('No repeats inside the file.')
                    : t("${repeats.length} of them ${repeats.length === 1 ? 'is' : 'are'} the same site twice, so ${repeats.length === 1 ? 'it is' : 'they are'} kept once: ${repeatUrls .slice(0, 2) .join(', ')}${repeatUrls.length > 2 ? ', …' : ''}.", [""," of them "," the same site twice, so "," kept once: ","","."], [repeats.length, repeats.length === 1 ? 'is' : 'are', repeats.length === 1 ? 'it is' : 'they are', repeatUrls
                        .slice(0, 2)
                        .join(', '), repeatUrls.length > 2 ? ', …' : ''])
              }),
              el('p', {
                class: 'modal-note',
                text:
                  alreadyHere === 0
                    ? t('None of them are in this vault yet.')
                    : fresh === 0
                      ? t("All ${alreadyHere} are already in this vault — nothing new to add.", ["All "," are already in this vault — nothing new to add."], [alreadyHere])
                      : t("${alreadyHere} ${alreadyHere === 1 ? 'is' : 'are'} already in this vault; Merge keeps your copy and adds the other ${fresh}.", [""," "," already in this vault; Merge keeps your copy and adds the other ","."], [alreadyHere, alreadyHere === 1 ? 'is' : 'are', fresh])
              })
            ]),
        ...(collected.length === 0
          ? []
          : [
              el('p', {
                class: 'modal-note',
                text: t("It also holds ${collected.length} collected ${collected.length === 1 ? 'link' : 'links'}. They go back to the collected list, not the vault.", ['It also holds ', ' collected ', '. They go back to the collected list, not the vault.'], [collected.length, collected.length === 1 ? t('link') : t('links')])
              })
            ]),
        ...(historyCount === 0
          ? []
          : [
              el('p', {
                class: 'modal-note',
                text: t(
                  "It also holds ${historyVisits} collected ${historyVisits === 1 ? 'visit' : 'visits'} and ${historyEarlier} earlier ${historyEarlier === 1 ? 'count' : 'counts'}. They go back to the collected list, not the vault.",
                  ['It also holds ', ' collected ', ' and ', ' earlier ', '. They go back to the collected list, not the vault.'],
                  [historyVisits, historyVisits === 1 ? t('visit') : t('visits'), historyEarlier, historyEarlier === 1 ? t('count') : t('counts')]
                )
              })
            ]),
        ...(unreadable === 0
          ? []
          : [
              el('p', {
                class: 'modal-note',
                text: t("${unreadable} in that file ${unreadable === 1 ? 'is not an address this vault can hold' : 'are not addresses this vault can hold'} — only http and https links are kept, so ${unreadable === 1 ? 'it is' : 'they are'} left out.", ['', ' in that file ', ' — only http and https links are kept, so ', ' left out.'], [unreadable, unreadable === 1 ? 'is not an address this vault can hold' : 'are not addresses this vault can hold', unreadable === 1 ? 'it is' : 'they are'])
              })
            ]),
        el('p', {
          class: 'modal-note',
          text: t('Merge keeps what this vault already has. Replace discards it and keeps only the file.')
        })
      ],
      actions: [
        el('button', {
          class: 'button button-quiet',
          type: 'button',
          text: t('Cancel'),
          onclick: () => finish(null)
        }),
        el('button', {
          class: 'button button-danger',
          type: 'button',
          text: t('Replace'),
          onclick: () => finish('replace')
        }),
        el('button', {
          class: 'button button-primary',
          type: 'button',
          text: t('Merge'),
          onclick: () => finish('merge')
        })
      ],
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }
    });
  });

  if (!choice) {
    importFlowOpen = false;
    return;
  }

  if (choice === 'replace') {
    if (state.document.bookmarks.length > 0) {
      const sure = await askModal({
        title: t('Replace this vault?'),
        body: [
          el('p', {
            class: 'modal-note',
            text: t('Every bookmark currently in this vault is removed and replaced by the file, along with the counts and count activity this vault holds. This cannot be undone except from a backup.')
          })
        ],
        confirmLabel: t('Replace everything'),
        danger: true
      });
      if (!sure) {
        importFlowOpen = false;
        return;
      }
    }
    state.document = parsedDocument;
  } else {
    state.document = mergeInto(state.document, parsedDocument, Date.now, {
      device: deviceId()
    }).document;
  }

  render();
  await saveNow();
  importFlowOpen = false;
  track('bm:import_ok', choice);
  track('bm:item_added', 'import');

  /* The collected rows go back to the extension, not into the vault: they are the same rows the plain export took
     from it. The vault's collection settings travel with the document, so the policy is pushed again as well. Try the
     bridge even when no reply has arrived yet: a waking worker looks absent until it answers, and skipping the
     restore there would lose the rows from a file that has them. */
  let restoreReply;
  if (collected.length > 0) restoreReply = await collectorBridge.restore(collected);
  let restoredHistory = null;
  if (historyCount > 0) {
    try {
      restoredHistory = await restoreHistory(history);
    } catch {
      restoredHistory = null;
    }
  }
  if (collectorPresent || restoreReply?.ok === true) pushCollectorPolicy();
  if (restoreReply?.ok === true || restoredHistory) await loadCollected();

  const bookmarkCount = parsedDocument.bookmarks.length;
  let message =
    bookmarkCount > 0
      ? t("Imported ${parsedDocument.bookmarks.length} bookmarks.${dropped > 0 ? ` ${droppedSentence(dropped)}` : ''}", ["Imported "," bookmarks.",""], [bookmarkCount, dropped > 0 ? ` ${droppedSentence(dropped)}` : ''])
      : t('No bookmarks in that file.');
  if (collected.length > 0) {
    const counts = restoreReply?.ok === true ? restoreReply.counts : null;
    const valid =
      counts &&
      ['added', 'merged', 'skipped'].every((key) => Number.isInteger(counts[key]) && counts[key] >= 0) &&
      (counts.duplicate === undefined || (Number.isInteger(counts.duplicate) && counts.duplicate >= 0));
    if (valid) {
      const accepted = counts.added + counts.merged;
      const duplicate = Number.isInteger(counts.duplicate) && counts.duplicate >= 0 ? counts.duplicate : 0;
      if (accepted > 0) message += t(" Restored ${accepted} collected ${accepted === 1 ? 'link' : 'links'}.", [' Restored ', ' collected ', '.'], [accepted, accepted === 1 ? t('link') : t('links')]);
      if (duplicate > 0) {
        message += accepted > 0
          ? t(' ${duplicate} already here.', [' ', ' already here.'], [duplicate])
          : duplicate === 1
            ? t(' That collected link is already here.')
            : t(' Those ${duplicate} collected links are already here.', [' Those ', ' collected links are already here.'], [duplicate]);
      }
      if (counts.skipped > 0) message += t(' ${counts.skipped} could not be read.', [' ', ' could not be read.'], [counts.skipped]);
      if (accepted === 0 && duplicate === 0 && counts.skipped === 0) message += t(' No collected links were in that file.');
    } else if (collectorOutdated || restoreReply?.error === 'refused') {
      message += t(' ${collected.length} collected links were not restored — update the extension, then import the file again.', [' ', ' collected links were not restored — update the extension, then import the file again.'], [collected.length]);
    } else {
      message += t(' ${collected.length} collected links were not restored — install the extension, then import the file again.', [' ', ' collected links were not restored — install the extension, then import the file again.'], [collected.length]);
    }
  }
  if (restoredHistory) {
    const accepted = restoredHistory.added;
    const duplicate = restoredHistory.duplicate;
    if (accepted > 0) message += t(" Restored ${accepted} collected ${accepted === 1 ? 'link' : 'links'}.", [' Restored ', ' collected ', '.'], [accepted, accepted === 1 ? t('link') : t('links')]);
    if (duplicate > 0) {
      message += accepted > 0
        ? t(' ${duplicate} already here.', [' ', ' already here.'], [duplicate])
        : duplicate === 1
          ? t(' That collected link is already here.')
          : t(' Those ${duplicate} collected links are already here.', [' Those ', ' collected links are already here.'], [duplicate]);
    }
    if (restoredHistory.skipped > 0) message += t(' ${counts.skipped} could not be read.', [' ', ' could not be read.'], [restoredHistory.skipped]);
  }
  announce(message, { duration: collected.length > 0 || historyCount > 0 ? 8000 : undefined });

  /* An imported file carries no icons of its own, and the rows keep their letters. Asking here
     would name every host in the file to the server, one request at a time, for a list the person
     has not looked at yet. An icon is asked for when the person adds that bookmark from this page,
     or runs the Settings action. Icons already stored are untouched — only rows without one are
     affected. */
}

/* ------------------------------------------------------------------ settings */

/**
 * A device can sign in with the key it remembers, but the account's creation is described by the
 * signing key's public half, and only the phrase derives that. It is asked for once, when sync is
 * turned on for a session that does not already hold the material, and the answer is the account
 * name, the signing key and its public half — not the base64url secret, which no request here
 * sends and no page state keeps.
 *
 * The account id is derived from the phrase, so a wrong phrase simply derives another vault; it is
 * refused here rather than turning sync on for an account this device cannot open.
 */
function promptForSyncPhrase() {
  return new Promise((resolve) => {
    const phrase = el('textarea', {
      class: 'phrase-input',
      rows: 3,
      autocomplete: 'off',
      autocapitalize: 'none',
      autocorrect: 'off',
      spellcheck: 'false'
    });
    const error = el('p', { class: 'form-error', hidden: true });
    const confirm = el('button', {
      class: 'button button-primary',
      type: 'button',
      text: t('Turn on sync')
    });
    const cancel = el('button', { class: 'button button-quiet', type: 'button', text: t('Cancel') });

    let settled = false;
    const modal = openModal({
      title: t('Turn on sync'),
      body: [
        el('p', {
          class: 'modal-note',
          text: t('Enter the phrase once so this device can complete the sign-in. It is not stored on the server; what stays in this browser is a key that signs in, not the secret itself.')
        }),
        el('label', { class: 'field' }, [
          el('span', { class: 'field-label', text: t('Your phrase') }),
          phrase
        ]),
        error
      ],
      actions: [cancel, confirm],
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }
    });

    cancel.addEventListener('click', () => modal.close());
    confirm.addEventListener('click', async () => {
      error.hidden = true;
      confirm.disabled = true;
      confirm.textContent = t('Checking…');
      const typed = phrase.value;
      clearPhraseField(phrase);
      try {
        const { accountId, serverId, authKey, proofKey, proofKeyText, proofAlg } = await deriveAccount(typed, {
          iterations: state.iterations,
          kdf: state.kdf
        });
        if (accountId !== state.accountId) {
          throw new Error(t('That phrase does not match this vault.'));
        }
        settled = true;
        resolve({ serverId, authKey, proofKey, proofKeyText, proofAlg });
        modal.close();
      } catch (problem) {
        error.textContent = clean(problem.message);
        error.hidden = false;
        confirm.disabled = false;
        confirm.textContent = t('Turn on sync');
      }
    });
  });
}

function openSettings() {
  /* The version comes from the Worker and is kept for the session; a page that opened before the answer arrived asks
     again when the sheet is opened, and the row repaints itself when it lands. */
  if (runningVersion === '') void loadVersion();
  void loadIncognitoState();

  const count = state.document.bookmarks.length;
  const missingIcons = state.document.bookmarks.filter((bookmark) => !bookmark.icon).length;

  const sizeSelect = el('select', {}, [
    el('option', { value: 'small', text: t('Small') }),
    el('option', { value: 'medium', text: t('Medium') }),
    el('option', { value: 'large', text: t('Large') })
  ]);
  sizeSelect.value = currentSize;
  sizeSelect.addEventListener('change', () => {
    currentSize = SIZES.has(sizeSelect.value) ? sizeSelect.value : 'medium';
    writePref(SIZE_KEY, currentSize);
    applyAppearance();
  });

  /* On its own origin the app can no longer inherit the site's saved theme, so it carries the
     same ten names and the same key. */
  /* No "light": a bookmark list is read in the dark, and the picker does not offer what this page will not go back to. */
  const THEMES = [
    'current', 'amber', 'teal', 'charcoal',
    'greenish', 'colorful', 'sunset', 'nord', 'cyberpunk'
  ];
  /* The saved key stays the option's value; the words are the name a person reads. */
  const THEME_LABELS = {
    current: t('Current'),
    amber: t('Amber'),
    teal: t('Teal'),
    charcoal: t('Charcoal'),
    greenish: t('Greenish'),
    colorful: t('Colorful'),
    sunset: t('Sunset'),
    nord: t('Nord'),
    cyberpunk: t('Cyberpunk')
  };
  const themeSelect = el('select', {}, THEMES.map((name) => el('option', { value: name, text: THEME_LABELS[name] })));
  themeSelect.value = THEMES.includes(document.documentElement.dataset.theme)
    ? document.documentElement.dataset.theme
    : 'current';
  themeSelect.addEventListener('change', () => {
    const value = THEMES.includes(themeSelect.value) ? themeSelect.value : 'current';
    try {
      localStorage.setItem('site-theme', value);
    } catch {
      /* The choice applies for this session only. */
    }
    document.documentElement.dataset.theme = value;
  });

  const item = (title, detail, onClick, { danger = false, setting = '', mono = false, action = '' } = {}) => {
    const detailNode = mono
      ? el('span', { class: 'settings-value', text: detail })
      : el('span', { text: detail });
    const parts = [el('strong', { text: title }), detailNode];
    if (action) parts.push(el('span', { class: 'settings-action', 'aria-hidden': 'true', text: action }));
    const button = el('button', {
      class: `settings-item${danger ? ' button-danger' : ''}${action ? ' has-action' : ''}`,
      type: 'button'
    }, parts);
    if (setting) button.dataset.setting = setting;
    button.addEventListener('click', onClick);
    return button;
  };

  /* A change says so in its own row instead of closing the sheet and opening it again: the sheet used to jump back to
     the top on every switch, which is what made it feel like a form. */
  const savedTick = (row) => {
    if (!row) return;
    row.classList.add('just-saved');
    const tick = el('span', { class: 'settings-saved', text: t('Saved') });
    row.append(tick);
    setTimeout(() => {
      tick.remove();
      row.classList.remove('just-saved');
    }, 1600);
  };

  /* A heading names a group; a heading that also names its pane is how two panes can both have a "Danger" group. */
  const heading = (text, pane = '') => {
    /* Translated for the reader, while the English heading stays the grouping key. */
    const node = el('h3', { class: 'settings-heading', text: t(text) });
    node.dataset.heading = text;
    if (pane !== '') node.dataset.pane = pane;
    return node;
  };

  /* ---- the invite field ---- */

  /**
   * The one question an invite-only server asks. It is drawn only while a creation has been
   * refused for want of a code, and the value is read from the field into `state.invite` when it
   * is pressed: the code is never stored, and the field holds it no longer than the attempt.
   */
  const inviteRow = () => {
    const field = el('input', {
      type: 'text',
      id: 'invite-code',
      class: 'settings-invite-field',
      autocomplete: 'off',
      spellcheck: false,
      inputmode: 'text',
      'aria-label': t('Invite code'),
      'aria-describedby': 'invite-code-hint',
      value: state.invite
    });

    const button = el('button', {
      class: 'button button-primary settings-invite-use',
      type: 'button',
      text: t('Use this code')
    });

    const use = async () => {
      const code = field.value.trim();
      if (code === '') {
        field.focus();
        return;
      }

      button.disabled = true;
      const accepted = await submitInvite(code);
      button.disabled = false;

      if (!accepted) {
        /* The refusal sentence is on the page and the next attempt starts where this one was
           typed, so a mistyped code can be corrected in place. */
        field.focus();
        return;
      }

      forgetInvite();
      field.value = '';
      if (settingsOpen()) repaintSettings();
      announce(t('Sync is on for this vault.'));
    };

    button.addEventListener('click', use);
    /* One field, one action: the key that people press after typing a code should run it. */
    field.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      button.click();
    });

    return el(
      'div',
      { class: 'settings-item settings-control settings-invite', 'data-setting': 'sync-invite' },
      [
        el('strong', { text: t('Invite code') }),
        field,
        button,
        el('span', {
          class: 'settings-invite-hint',
          id: 'invite-code-hint',
          text: t('This is a code, not the phrase, and it is spent once used.')
        })
      ]
    );
  };

  /* ---- the collected-links controls ---- */

  const collector = collectorPrefs();

  const collectorChoice = (label, options, value, onPick) => {
    const select = el('select', {}, options.map(([option, text]) => el('option', { value: option, text })));
    select.value = value;
    const row = el('label', { class: 'settings-item settings-control settings-choice' }, [el('strong', { text: label }), select]);
    select.addEventListener('change', () => {
      onPick(select.value);
      savedTick(row);
    });
    return row;
  };

  const collectorToggle = (label, detail, checked, onToggle, { disabled = false } = {}) => {
    const box = el('input', { type: 'checkbox' });
    box.checked = checked;
    box.disabled = disabled;
    const row = el('label', { class: 'settings-item settings-control' }, [
      el('strong', { text: label }),
      el('span', { text: detail }),
      box
    ]);
    if (disabled) row.classList.add('is-disabled');
    box.addEventListener('change', () => {
      onToggle(box.checked);
      savedTick(row);
    });
    return row;
  };

  const collectorRemove = (label, onRemove) => {
    const button = el('button', { class: 'icon-button', type: 'button', 'aria-label': label, title: label });
    button.append(icon('remove'));
    button.addEventListener('click', () => {
      onRemove();
      repaintSettings();
    });
    return button;
  };

  /* A fact about the account, not an action: no press, and a dash where the vault has no such
     moment. Both are read on this device's clock, so the hour is the hour the owner sees. The
     value element is kept so it can be filled when the account answers later. */
  const stampRows = [];
  const stampRow = (title, read) => {
    const value = el('span', { text: formatStamp(read()) });
    stampRows.push({ read, value });
    return el('div', { class: 'settings-item settings-stamp' }, [
      el('strong', { text: title }),
      value
    ]);
  };

  /* A session lives only in memory, so a reload leaves the account's dates unknown until the next
     sign-in. Opening Settings asks for them once, rather than showing a dash until something else
     happens to sync. A failure leaves the dashes in place and says nothing. */
  const fillStamps = async () => {
    if (!syncEnabled() || (vaultCreatedAt && lastActivityAt)) return;
    try {
      if (!sync.signedIn) applyPlan(await signIn());
      for (const row of stampRows) row.value.textContent = formatStamp(row.read());
    } catch {
      /* The dash stands for "not known on this device yet". */
    }
  };

  /* The size row is not a stamp: a stamp names a moment, and this names an amount. It is read when the page opens, from
     the sealed copy this device is holding right now. */
  const sealedCopyState = () => {
    const bytes = state.sealed?.ct?.length;
    if (!Number.isInteger(bytes) || bytes <= 0) return { text: t('Not saved yet'), warning: '', percent: null };
    const size = t("${bytes.toLocaleString('en-US')} characters", ['', ' characters'], [bytes.toLocaleString('en-US')]);
    if (!Number.isInteger(capChars) || capChars <= 0) {
      return { text: t("${size} · on this device", ['', ' · on this device'], [size]), warning: '', percent: null };
    }
    const percent = Math.round((bytes / capChars) * 100);
    const remaining = Math.max(0, capChars - bytes);
    const warning =
      percent >= 100
        ? t('Cloud copy is full. New changes stay on this device until space is freed.')
        : percent >= 90
          ? t("Only ${remaining.toLocaleString('en-US')} characters left before the cloud copy is full.", ['Only ', ' characters left before the cloud copy is full.'], [remaining.toLocaleString('en-US')])
          : percent >= 80
            ? t("${percent}% of the cloud copy limit is used.", ['', '% of the cloud copy limit is used.'], [percent])
            : '';
    return {
      text: t("${size} · ${percent}% of ${capChars.toLocaleString('en-US')}", ['', ' · ', '% of ', ''], [size, percent, capChars.toLocaleString('en-US')]),
      warning,
      percent
    };
  };
  const sealedCopyStateNow = sealedCopyState();
  const sealedCopyRow = el('div', { class: 'settings-item settings-stamp' }, [
    el('strong', { text: t('Sealed copy') }),
    el('span', { text: sealedCopyStateNow.text }),
    sealedCopyStateNow.warning
      ? el('span', { class: 'settings-warn', role: 'status', text: sealedCopyStateNow.warning })
      : ''
  ].filter(Boolean));

  /* A local-only vault has no account record, so its two moments can never be read. The rows are
     left out rather than promising a moment that will stay a dash forever. */
  const accountStamps =
    syncEnabled() || vaultCreatedAt || lastActivityAt
      ? [
          stampRow(t('Vault created'), () => vaultCreatedAt),
          stampRow(t('Last activity'), () => lastActivityAt)
        ]
      : [];

  const bodyNodes = [
      el('p', {
        class: 'modal-note',
        text: t('Sync keeps a sealed copy on the server. Your local vault never expires.')
      }),
      heading(t('Account')),
      el('div', { class: 'settings-list' }, [
        ...accountStamps,
        (() => {
          const link = el('a', { class: 'settings-item settings-stamp guide-link', href: '/docs/start', target: '_blank', rel: 'noopener' }, [
            el('strong', { text: t('Guide') }),
            el('span', { text: t('How the vault, the collected list, the rules and sync work.') })
          ]);
          return link;
        })(),
        /* The size a person is actually charged for, on the page where the plan is named: the sealed copy this device
           holds, against the cap the server measures it with. A vault that is not synced still has a size; it simply has
           no cap to compare with. */
        sealedCopyRow
      ]),
      heading(t('Appearance')),
      el('div', { class: 'settings-list' }, [
        el('label', { class: 'settings-item settings-control settings-choice' }, [
          el('strong', { text: t('Text size') }),
          el('span', { text: t('How large bookmark names and addresses read.') }),
          sizeSelect
        ]),
        el('label', { class: 'settings-item settings-control settings-choice' }, [
          el('strong', { text: t('Theme') }),
          (() => {
            /* Three dots borrowed from the applied palette: they repaint with the theme, so the sentence
               shows which colours it is talking about without adding another control. */
            const swatch = el('i', { class: 'theme-swatch', 'aria-hidden': 'true' }, [
              el('i', { class: 'theme-swatch-dot' }),
              el('i', { class: 'theme-swatch-dot' }),
              el('i', { class: 'theme-swatch-dot' })
            ]);
            const hint = el('span', { class: 'settings-choice-hint' }, [swatch]);
            hint.append(t('The palette this device uses. Saved on this device.'));
            return hint;
          })(),
          themeSelect
        ])
      ]),
      heading(t('Export')),
      el('div', { class: 'settings-list' }, [
        /* Settings is a page now, not a sheet: closing it after a download threw the reader back to the list for no
           reason, and the file was already on its way. Import still closes it, because the list underneath is the
           thing that changed. */
        item(t('Sealed backup'), t('Encrypted. Restores with the same phrase.'), async () => {
          await exportSealedBackup();
        }, { action: t('Download') }),
        item(t('Plain JSON'), t('Unencrypted. Bookmarks, settings and collected links, readable by anyone who has the file.'), async () => {
          await exportPlainFile();
        }, { action: t('Download') }),
        item(t('Browser bookmarks'), t('An HTML file any browser can import.'), () => {
          exportBrowserFile();
        }, { action: t('Download') })
      ]),
      heading(t('Import')),
      el('div', { class: 'settings-list' }, [
        item(t('A JSON or HTML file'), t('Your old sites.json, a plain export, or a browser file.'), () => {
          handleImport({ onFilePicked: () => modal.close() });
        }, { action: t('Choose file') })
      ]),
      heading(t('Collection')),
      el('div', { class: 'settings-list' }, collectorPresent ? [
        (() => {
          const strong = el('strong', {
            text: collector.enabled ? t('Collection: on') : t('Collect links on this device')
          });
          const detail = el('span', {
            text: collector.enabled
              ? t('Counting addresses on this device. Add one to keep it in the vault.')
              : t('Off by default. Nothing leaves this browser.')
          });
          const box = el('input', { type: 'checkbox' });
          box.checked = collector.enabled;
          const row = el('label', { class: 'settings-item settings-control', 'data-setting': 'collector-enabled' }, [
            strong,
            detail,
            box
          ]);

          box.addEventListener('change', () => {
            setCollectorPrefs({ enabled: box.checked });
            strong.textContent = box.checked ? t('Collection: on') : t('Collect links on this device');
            detail.textContent = box.checked
              ? t('Counting addresses on this device. Add one to keep it in the vault.')
              : t('Off by default. Nothing leaves this browser.');
            savedTick(row);
          });
          return row;
        })(),
        collectorChoice(
          t('Keep collected links for'),
          [
            ['7', t('A week')],
            ['30', t('A month')],
            ['60', t('Two months')],
            ['365', t('A year')],
            ['0', t('Until I clear them')]
          ],
          String(collector.retentionDays),
          (value) => setCollectorPrefs({ retentionDays: Number(value) })
        ),
        (() => {
          const paused = pausedNow > Date.now();
          /* One state, one option: "Not paused" and "Resume now" did the same thing, and both were always offered. */
          const options = [
            ...(paused ? [['-1', t('Resume now')]] : [['0', t('Not paused')]]),
            ['15', t('Pause for 15 minutes')],
            ['60', t('Pause for 1 hour')],
            ['1440', t('Pause until tomorrow')]
          ];
          const select = el('select', {}, options.map(([value, text]) => el('option', { value, text })));
          select.value = paused ? '-1' : '0';
          select.addEventListener('change', () => {
            const minutes = Number(select.value);
            if (minutes === 0) {
              setPausedUntil(0);
              announce(t('Collecting again.'));
            } else if (minutes === -1) {
              setPausedUntil(0);
              announce(t('Collecting again.'));
            } else {
              setPausedUntil(Date.now() + minutes * 60_000);
              announce(t("Paused for ${minutes === 1440 ? 'a day' : `${minutes} minutes`}. Nothing new is counted until then.", ['Paused for ', '. Nothing new is counted until then.'], [minutes === 1440 ? 'a day' : t("${minutes} minutes", ['', ' minutes'], [minutes])]));
            }
            repaintSettings();
          });
          return el('label', { class: 'settings-item settings-control settings-choice' }, [
            el('strong', { text: paused ? t('Collection paused') : t('Pause collecting') }),
            el('span', {
              text: paused
                ? t("Until ${formatClock(pausedNow)}. The list stays; nothing new is added.", ['Until ', '. The list stays; nothing new is added.'], [formatClock(pausedNow)])
                : t('A quiet hour for new visits. What is already collected is untouched.')
            }),
            select
          ]);
        })(),
        item(
          t('Private windows'),
          incognitoAllowed === true
            ? t('Allowed: a visit in a private window is counted like any other. To stop, turn off “Allow in private windows” in the browser’s extensions page.')
            : incognitoAllowed === false
              ? t('Not counted. To count private-window visits, allow this extension in private windows in the browser’s extensions page (brave://extensions → Details), then reload this page.')
              : incognitoNote ?? t('Checking whether this browser allows the extension in private windows…'),
          () => {
            modal.close();
            announce(
              incognitoAllowed === true
                ? t('Private windows are allowed for this extension.')
                : t('Open brave://extensions (or chrome://extensions) and turn on “Allow in private windows”.')
            );
          }
        ),
        collectorToggle(
          t('Add collected links to the vault automatically'),
          t('When the vault is open and unlocked, a new visit is saved here straight away instead of waiting in the browser’s buffer.'),
          collector.autoAdd,
          (checked) => setCollectorPrefs({ autoAdd: checked })
        )
      ] : [
        /* Nothing is installed here, so nothing about collection is offered: one row says what this browser is
           missing and where it comes from. */
        collectorOutdated
          ? item(
              t('The extension is out of date'),
              t('This page speaks a newer version of the bridge than the extension in this browser. New visits are not saved until it is updated. Open the releases page, update “Bookmarks — collected links”, then reload this page.'),
              () => {
                modal.close();
                window.open('/docs/releases', '_blank', 'noopener');
              }
            )
          : item(
              t('No extension in this browser'),
              t('Install “Bookmarks — collected links” from the repository’s releases, then reload this page. Until then this vault keeps only what you add by hand.'),
              () => {
                modal.close();
                announce(t('The extension is a separate install: download the release zip, unzip it, and load it unpacked.'));
              }
            ),
      ]),
      ...(collectorPresent ? [
        heading(t('History')),
        el('div', { class: 'settings-list' }, [
          item(
            collector.historyImportedAt ? t('History: already brought in') : t('Bring in this profile’s browsing history'),
            collector.historyImportedAt
              ? t("Imported once, on ${collector.historyImportedAt.slice(0, 10)}. New visits keep counting from then on.", ['Imported once, on ', '. New visits keep counting from then on.'], [collector.historyImportedAt.slice(0, 10)])
              : t('One time, and one time only: the extension asks for the history permission on its own page first. The addresses land in the collected list, not in the vault.'),
            () => {
              modal.close();
              void importProfileHistory();
            }
          )
        ]),
        heading(t('Danger')),
        el('div', { class: 'settings-list settings-danger' }, [
          item(
            t('Clear collected links'),
            (() => {
              const now = collectedRows().length;
              return t('Delete every visit the extension collected on this device. Bookmarks are untouched, and this cannot be undone.');
            })(),
            async () => {
            const sure = await askModal({
              title: t('Clear what was collected?'),
              body: [
                el('p', {
                  class: 'modal-note',
                  text: t('Every visit and address the extension collected on this device is deleted. Your bookmarks are untouched, and collection keeps running with the settings above.')
                })
              ],
              confirmLabel: t('Clear'),
              danger: true
            });
            if (!sure) return;

              await collectorBridge.clear();
              modal.close();
              await loadCollected();
              announce(t('Collected links cleared.'));
            }
          )
        ])
      ] : []),
      heading(t('Icons')),
      el('div', { class: 'settings-list' }, [
        item(
          t('Fetch missing icons'),
          t("${missingIcons} without an icon. This sends each of those hostnames to this site's own icon route, which asks the site for its icon; the image is stored inside the sealed vault.", ['', ' without an icon. This sends each of those hostnames to this site\'s own icon route, which asks the site for its icon; the image is stored inside the sealed vault.'], [missingIcons]),
          async () => {
            modal.close();
            await fetchMissingIcons({ explicit: true });
          }
        ),
        item(
          t('Remove icons'),
          (() => {
            const stored = count - missingIcons;
            return t("Delete ${stored === 0 ? 'every stored icon' : `all ${stored} stored icon${stored === 1 ? '' : 's'}`} and go back to lettered tiles.", ['Delete ', ' and go back to lettered tiles.'], [stored === 0 ? t('every stored icon') : t("all ${stored} stored icon${stored === 1 ? '' : 's'}", ['all ', ' stored icon', ''], [stored, stored === 1 ? '' : 's'])]);
          })(),
          async () => {
          modal.close();
          const sure = await askModal({
            title: t('Remove every icon?'),
            body: [
              el('p', {
                class: 'modal-note',
                text: t('The icons are deleted from this device and the lettered tiles come back. Bookmarks themselves are untouched.')
              })
            ],
            confirmLabel: t('Remove icons'),
            danger: true
          });
          if (sure) await removeAllIcons();
        })
      ]),
      heading(t('Copy'), 'sync'),
      el('div', { class: 'settings-list' }, [
        item(
          t("Sync: ${syncEnabled() ? 'on' : 'off'}", ['Sync: ', ''], [syncEnabled() ? 'on' : 'off']),
          syncEnabled()
            ? t('This vault is copied to the server as a sealed blob it cannot read.')
            : t('Keep this vault on this device only. If the server is invite-only, turning it on asks for a code here.'),
          async () => {
            await toggleSyncEnabled();
          }
        ),
        /* The field that answers an invite-only server, in the section whose switch asked it: a
           question about creating the account has to be on the page, not behind a chip. */
        ...(state.inviteNeeded ? [inviteRow()] : []),
        item(t('Sync now'), t('Reconcile with the server immediately.'), async () => {
          /* Nothing to reconcile, so nothing closes: the answer belongs where the row is, not on the list behind it. */
          if (!syncEnabled()) {
            announce(t('Sync is off, so there is nothing to reconcile.'));
            return;
          }
          modal.close();
          await syncNow();
          announce(syncLabel || t('Synced.'));
        }),
        item(
          localServer ? t('This is a local server') : t('Move to a local server…'),
          localServer
            ? t('The app and the copy it syncs to are both on this machine.')
            : t('Run the app on this machine and sync browser profiles through it, with no hosted copy.'),
          async () => {
            window.open('/docs/local', '_blank', 'noopener');
          }
        ),
        item(t('Connected places'), placesDetail(), async () => {
          if (!syncEnabled()) {
            announce(t('Sync is off, so this vault is not signed in anywhere.'));
            return;
          }
          modal.close();
          await openPlaces();
        }),
        (() => {
          const accountName = serverAccountName();
          return item(
            t('Account id'),
            accountName ?? t('not signed in'),
            async () => {
              if (!accountName) return;
              try {
                await navigator.clipboard.writeText(accountName);
                announce(t('Account id copied. It is the name the server knows this account by; it cannot log in.'));
              } catch {
                announce(t("Account id: ${accountName}", ['Account id: ', ''], [accountName]), { duration: 8000 });
              }
            },
            { mono: Boolean(accountName), action: accountName ? t('Copy') : '' }
          );
        })(),
        /* After a rotation the app keeps using the phrase's id while the server keeps its old
           id. Show both so the person can match a row in the operator view, which names the
           account by the server id. */
        ...(typeof state.serverId === 'string' && state.serverId !== serverAccountName()
          ? [item(t('Server account id'), state.serverId, async () => {
            try {
              await navigator.clipboard.writeText(state.serverId);
              announce(t('Server account id copied. It matches the Account id on an operator row.'));
            } catch {
              announce(t("Server account id: ${state.serverId}", ['Server account id: ', ''], [state.serverId]), { duration: 8000 });
            }
          }, { mono: true, action: t('Copy') })]
          : []),
        item(t('Usage data'), usageDetail(usageTier()), async () => {
          await openUsageConsent();
        }, { setting: 'usage' }),
      ]),
      heading(t('Danger'), 'sync'),
      el('div', { class: 'settings-list settings-danger' }, [
        item(
          t('Delete cloud copy, keep this device'),
          t('Erase the sealed copy, its history and every sign-in on the server, keep this local vault, and turn sync off.'),
          () => {
            modal.close();
            deleteAccountSheet({ keepLocal: true });
          },
          { danger: true }
        ),
        item(
          t('Delete account'),
          syncEnabled()
            ? t('Erase the sealed copy, its history and every sign-in on the server, and clear this device. This cannot be undone.')
            : t('This vault is not syncing; this clears this device and any copy the server still holds. This cannot be undone.'),
          () => {
            modal.close();
            deleteAccountSheet();
          },
          { danger: true }
        )
      ]),
      heading(t('Build'), 'device'),
      el('div', { class: 'settings-list' }, [
        /* The build this page is running, as text a person can select and send. It is the one field a report needs
           that the page already knows; the Worker answers it, so a failed answer leaves it unstated rather than
           guessing. */
        item(
          t('App version'),
          runningVersion === '' ? t('Not known yet') : t("Version ${runningVersion}", ['Version ', ''], [runningVersion]),
          async () => {
            if (runningVersion === '') {
              announce(t('This page does not know its version yet. Try again in a moment.'));
              return;
            }
            try {
              await navigator.clipboard.writeText(runningVersion);
              announce(t('Version copied.'));
            } catch {
              announce(t("Version ${runningVersion}", ['Version ', ''], [runningVersion]), { duration: 8000 });
            }
          },
          { setting: 'version' }
        ),
        item(
          t('Earlier copies'),
          t('The last few saves this device kept. Open one to go back to it.'),
          async () => {
            modal.close();
            await openEarlierCopies();
          }
        ),
        item(t('Lock the vault'), t('Forget the key on this device until the phrase is entered again.'), async () => {
          modal.close();
          await requestLock();
        }),
      ]),
      heading(t('Danger'), 'device'),
      el('div', { class: 'settings-list settings-danger' }, [
        item(t('Clear this device'), t('Delete the sealed vault, its history and this device’s local settings from this browser. This cannot be undone.'), async () => {
          modal.close();
          const sure = await askModal({
            title: t('Clear this device?'),
            body: [
              el('p', {
                class: 'modal-note',
                text: t('The sealed vault, its local history, the remembered key and the settings this page keeps on this device are deleted from this browser. The bookmark list is not recoverable without a backup or the phrase.')
              })
            ],
            confirmLabel: t('Clear this device'),
            danger: true
          });
          if (!sure) return;
          await clearDevice({ vault: store });
          deviceEpoch += 1;
          /* Another tab still holds the key and would write the vault back to this device. */
          lockSignal.broadcast();
          location.reload();
        }, { danger: true })
      ]),
      el('p', {
        class: 'modal-note',
        'data-pane': 'vault',
        text: t('The vault is sealed in this browser with AES-256-GCM. The server holds the sealed copy, an account record with dates, plan and size, and the list of signed-in devices.')
      }),
  ];

  /* One section at a time. The sheet had grown into thirty rows in one column, and a map that shows every street at
     once is a wall: the chips became doors, and each door opens onto the handful of controls that belong together. */
  const BY_HEADING = {
    Account: 'vault',
    Appearance: 'vault',
    Export: 'vault',
    Import: 'vault',
    Activity: 'activity',
    Icons: 'vault',
    'Collection': 'collected',
    'History': 'collected',
    'Recording rules': 'collected',
    'Limits': 'collected',
    'Danger': 'collected',
    Server: 'sync',
    'This device': 'device'
  };
  const PLAN = [
    ['vault', t('Vault')],
    ['activity', t('Activity')],
    ['collected', t('Collected links')],
    ['sync', t('Sync')],
    ['device', t('This device')]
  ];

  const groups = new Map(PLAN.map(([key, label]) => [key, { label, nodes: [] }]));

  /* Export, import and the icon actions are used rarely and two of them cannot be undone. They move behind one
     labelled disclosure, so the everyday sheet ends at the settings a person actually changes. */
  const ADVANCED_HEADINGS = new Set(['Export', 'Import', 'Icons']);
  const ADVANCED_LABEL = t('Advanced — export, import, icons');
  const headerNodes = [];
  let bucket = null;

  for (const node of bodyNodes) {
    if (node.dataset?.pane) bucket = node.dataset.pane;
    if (node.classList?.contains('settings-heading')) bucket = node.dataset.pane || BY_HEADING[node.dataset.heading] || bucket;
    if (bucket === null) headerNodes.push(node);
    else groups.get(bucket).nodes.push(node);
  }

  /* The advanced half of the vault group moves behind one disclosure. Its heading is the first of the three, and
     everything after it belongs to it, so the tail of the list is what moves. */
  {
    const vault = groups.get('vault');
    const at = vault.nodes.findIndex(
      (node) => node.classList?.contains('settings-heading') && ADVANCED_HEADINGS.has(node.dataset.heading)
    );
    if (at > 0) {
      const tail = vault.nodes.splice(at);
      const details = el('details', { class: 'settings-more' });
      details.append(el('summary', { text: ADVANCED_LABEL }), ...tail);
      vault.nodes.push(details);
    }
  }

  /* One pane at a time, and the navigation says which one. The chips were a map laid over a single long sheet: they
     scrolled with it, wrapped on a phone, and marked where you clicked rather than where you are. A pane is a place —
     it has a title, one status line, and its own address (`#/settings/sync`), and the browser's Back keeps meaning
     "leave this page" because a pane replaces the fragment instead of stacking one. */
  const modal = { dialog: settingsBody, close: closeSettings };
  const nav = el('nav', { class: 'settings-nav', 'aria-label': t('Settings sections') });
  const searchClear = el('button', {
    class: 'settings-search-clear',
    type: 'button',
    text: '×',
    'aria-label': t('Clear settings search'),
    hidden: true
  });
  const searchField = el('input', {
    type: 'search',
    class: 'settings-search',
    placeholder: t('Search settings'),
    autocomplete: 'off',
    spellcheck: false,
    'aria-label': t('Search settings')
  });
  const searchWrap = el('div', { class: 'settings-search-wrap' }, [
    el('span', { class: 'settings-search-icon', 'aria-hidden': 'true' }, [icon('search')]),
    searchField,
    searchClear
  ]);
  const results = el('div', { class: 'settings-results', role: 'list', hidden: true });
  const paneHost = el('div', { class: 'settings-pane-host' });
  const PANE_KEYS = PLAN.map(([key]) => key);
  const FIRST_PANE = PANE_KEYS[0];
  const narrow = () => window.matchMedia('(max-width: 45.99rem)').matches;

  /* One line that says the state of the pane, so the reader does not have to open a row to find out whether sync is
     on, how much of the cap is used, or whether the extension is answering. */
  const statusFor = (key) => {
    if (key === 'vault') {
      const size = t("version ${state.version}", ['version ', ''], [state.version]);
      return `${count} ${count === 1 ? t('bookmark') : t('bookmarks')} · ${size} · ${planLabel() || t('local vault')}`;
    }
    if (key === 'activity') return t('Recorded on this device — these lines do not sync');
    if (key === 'collected') return collectorStatusText();
    if (key === 'sync') return syncEnabled() ? syncLabel || t('A sealed copy is on the server') : t('This vault is on this device only');
    return t("Version ${runningVersion === '' ? 'unknown' : runningVersion}", ['Version ', ''], [runningVersion === '' ? 'unknown' : runningVersion]);
  };

  let currentPane = FIRST_PANE;

  function showPane(key, { focus = true } = {}) {
    currentPane = PANE_KEYS.includes(key) ? key : FIRST_PANE;
    const node = groups.get(currentPane).node;
    paneHost.replaceChildren(node);
    settingsBody.dataset.view = 'pane';
    settingsBody.dataset.pane = currentPane;
    settingsView.dataset.view = 'pane';
    for (const button of nav.querySelectorAll('.settings-nav-item')) {
      const current = button.dataset.pane === currentPane;
      button.classList.toggle('is-current', current);
      /* A class is a colour; `aria-current` is the same fact for a screen reader. */
      if (current) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    /* Replaced, not pushed: Back still means "leave settings", and the address still names the pane for a reload or a
       link sent to someone else. */
    history.replaceState(null, '', `${location.pathname}${location.search}${routeForPane(currentPane)}`);
    if (focus) node.querySelector('.settings-pane-title')?.focus({ preventScroll: true });
  }

  function showList() {
    settingsBody.dataset.view = 'list';
    settingsBody.dataset.pane = '';
    settingsView.dataset.view = 'list';
    history.replaceState(null, '', `${location.pathname}${location.search}${SETTINGS_ROUTE}`);
    nav.querySelector('.settings-nav-item')?.focus();
  }

  closeSettingsPane = () => {
    if (!narrow() || settingsBody.dataset.view !== 'pane') return false;
    showList();
    return true;
  };

  for (const [key, { label, nodes }] of groups) {
    const back = el('button', { class: 'button button-quiet settings-pane-back', type: 'button', text: t('Settings') });
    back.setAttribute('aria-label', t('Back to settings sections'));
    back.addEventListener('click', showList);

    const node = el('section', {
      class: 'settings-pane',
      'data-pane': key,
      'aria-label': label
    }, [
      el('div', { class: 'settings-pane-head' }, [
        back,
        /* The heading takes the focus when a pane opens: a screen reader hears where it is, and a 2 px ring around the
           whole pane would read as a text field that got it. */
        el('h2', { class: 'settings-pane-title', text: label, tabindex: '-1' }),
        el('p', { class: 'settings-pane-status', text: statusFor(key) })
      ]),
      ...nodes
    ]);
    groups.get(key).node = node;

    const button = el('button', { class: 'settings-nav-item', type: 'button', text: label });
    button.dataset.pane = key;
    button.addEventListener('click', () => showPane(key));
    nav.append(button);
  }

  /* The lines before the first heading belong to the vault pane, not to the page: they explain what is below them. */
  groups.get('vault').nodes.unshift(...headerNodes);

  /* Every row is searchable by its name and by the sentence under it, and a result is a door: it opens the pane the row
     lives in and marks the row, so a person who knows the words does not have to know the pane. */
  const index = [];
  for (const [key, group] of groups) {
    for (const row of group.node.querySelectorAll('.settings-item')) {
      const name = row.querySelector('strong')?.textContent?.trim() ?? row.textContent.trim();
      const detail = row.querySelector('span')?.textContent?.trim() ?? '';
      if (name !== '') index.push({ pane: key, name, detail, row });
    }

    /* A field is a label and a control, not a row with a name and a sentence: it goes into the index the same way, and
       a result focuses the select it names rather than scrolling to a label nobody can type into. */
    for (const field of group.node.querySelectorAll('.field')) {
      const name = field.querySelector('.field-label')?.textContent?.trim();
      if (name) index.push({ pane: key, name, detail: '', row: field, focus: field.querySelector('select, input') });
    }
  }

  function clearSearch() {
    searchField.value = '';
    searchClear.hidden = true;
    results.hidden = true;
    results.replaceChildren();
    if (settingsBody.dataset.pane) showPane(settingsBody.dataset.pane, { focus: false });
    else showList();
  }

  function renderResults() {
    const query = searchField.value.trim().toLowerCase();
    if (query === '') {
      clearSearch();
      return;
    }

    searchClear.hidden = false;
    const words = query.split(/\s+/);
    const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    /* Mark the words that matched without treating a setting's name as markup. */
    const marked = (text) => {
      const pattern = new RegExp(`(${words.map(escape).join('|')})`, 'gi');
      return String(text ?? '')
        .split(pattern)
        .map((part, at) => (at % 2 === 1 ? el('mark', { text: part }) : document.createTextNode(part)));
    };
    const found = index.filter((entry) => {
      const haystack = `${entry.name} ${entry.detail}`.toLowerCase();
      return words.every((word) => haystack.includes(word));
    });

    const summary = el('p', {
      class: 'settings-results-count',
      text:
        found.length === 0
          ? ''
          : `${found.length} ${found.length === 1 ? t('setting matches') : t('settings match')} “${searchField.value.trim()}”`
    });

    const nothing = el('div', { class: 'settings-results-empty' }, [
      el('span', { class: 'settings-results-empty-icon', 'aria-hidden': 'true' }, [icon('search')]),
      el('strong', { text: t("Nothing matches “${searchField.value.trim()}”", ['Nothing matches “', '”'], [searchField.value.trim()]) }),
      el('span', { text: t('Try a shorter word, or clear the search to see every setting.') }),
      el('button', {
        class: 'button button-quiet settings-results-clear',
        type: 'button',
        text: t('Clear search'),
        onclick: () => {
          clearSearch();
          searchField.focus();
        }
      })
    ]);

    results.replaceChildren(
      ...(found.length === 0
        ? [nothing]
        : [summary, ...found.slice(0, 12).map((entry) =>
            el('button', { class: 'settings-result', type: 'button' }, [
              el('strong', {}, marked(entry.name)),
              entry.detail ? el('span', { class: 'settings-result-detail' }, marked(entry.detail)) : null,
              el('span', { class: 'settings-result-pane', text: groups.get(entry.pane).label })
            ])
          )])
    );

    /* The buttons carry the index, not the row: clicking one opens the pane and marks the row it names. */
    const buttons = [...results.querySelectorAll('.settings-result')];
    for (const [at, button] of buttons.entries()) {
      const entry = found[at];
      button.addEventListener('click', () => {
        searchField.value = '';
        searchClear.hidden = true;
        results.replaceChildren();
        showPane(entry.pane, { focus: false });
        /* A row inside a disclosure cannot be scrolled to while it is closed. */
        entry.row.closest('details')?.setAttribute('open', '');
        entry.row.scrollIntoView({ block: 'center' });
        entry.row.classList.add('is-found');
        entry.focus?.focus({ preventScroll: true });
        setTimeout(() => entry.row.classList.remove('is-found'), 1800);
      });
    }

    /* The results take the pane's place rather than sitting over it: they are the same kind of thing — a list of
       doors — and two lists on one page would each argue they are the real one. */
    results.hidden = false;
    paneHost.replaceChildren(results);
  }

  searchClear.addEventListener('click', () => {
    clearSearch();
    searchField.focus();
  });
  searchField.addEventListener('input', renderResults);
  searchField.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      /* Escape in a field with a query means "empty the search", not "leave Settings": without this the page's own
         handler sees the same key and closes the whole sheet under the person who only wanted to retype a word. An
         empty field is not a search, so there Escape keeps meaning "back to the bookmarks" and travels on. */
      if (searchField.value !== '') {
        event.stopPropagation();
        clearSearch();
        searchField.focus();
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      results.querySelector('.settings-result')?.click();
      return;
    }

    /* The results are a list a keyboard can walk: the field keeps the query, the arrows move over the answers. */
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const buttons = [...results.querySelectorAll('.settings-result')];
      if (buttons.length === 0) return;
      event.preventDefault();
      const at = buttons.indexOf(document.activeElement);
      const next = buttons[event.key === 'ArrowDown' ? Math.min(at + 1, buttons.length - 1) : Math.max(at - 1, 0)];
      (next ?? buttons[0]).focus();
    }
  });

  settingsSearch = searchField;

  /* The field sits over both columns: it is a question about the whole page, not a control of the map. */
  settingsBody.replaceChildren(searchWrap, nav, paneHost);
  settingsView.hidden = false;
  appView.hidden = true;
  settingsPageOpen = true;
  /* The masthead is the list's title; settings has its own. Two visible h1s on one page is one too many. */
  document.body.classList.add('settings-open');

  const routePane = paneFromRoute();
  if (routePane !== null) showPane(routePane, { focus: true });
  else if (narrow()) {
    settingsBody.dataset.view = 'list';
    settingsBody.dataset.pane = '';
    settingsView.dataset.view = 'list';
    history.replaceState(null, '', `${location.pathname}${location.search}${SETTINGS_ROUTE}`);
    nav.querySelector('.settings-nav-item')?.focus();
  } else {
    showPane(FIRST_PANE, { focus: true });
  }

  fillStamps();
  return { dialog: settingsBody, close: closeSettings };
}

/**
 * Settings is a page, not a layer over the list.
 *
 * It was a dialog over the bookmarks: the list stayed behind a scrim, Escape meant "cancel", and the controls were
 * something to dismiss. As a view it has the width of the page, a Back that says where it goes, and the list is not
 * behind it pretending to be reachable. The address carries `#/settings`, because the key lives in memory only — a
 * real page load would land on the lock screen — while a fragment survives a reload and can be sent to a device
 * that is already unlocked.
 */
let settingsPageOpen = false;
/* The search field of the open settings page, so `/` can reach it from anywhere on the page. */
let settingsSearch = null;
/* The page's Back leaves a pane before it leaves settings on a phone; null while settings is closed. */
let closeSettingsPane = null;

function closeSettings() {
  settingsPageOpen = false;
  settingsSearch = null;
  closeSettingsPane = null;
  document.body.classList.remove('settings-open');
  settingsView.hidden = true;
  settingsBody.replaceChildren();
  appView.hidden = false;
  if (settingsRouteOpen()) {
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  }
}

/** Whether settings is the view currently on the page. */
function settingsOpen() {
  return settingsPageOpen;
}

/**
 * Draw the sheet again where it stands, for a change that alters which rows it holds. The sheet
 * is built once and left alone, so a row that becomes needed is drawn by building the sheet
 * again — at the same scroll position, which is where the person is reading.
 */
function repaintSettings() {
  const scroll = window.scrollY;
  openSettings();
  window.scrollTo({ top: scroll });
}

/**
 * Lock, with one question, because locking always costs the phrase.
 *
 * `lockVault` forgets the remembered key as well as the open one — that is what "lock" means here — so a remembered
 * device is no cheaper to reopen afterwards than any other. A toolbar button a thumb can reach should not be the one
 * irreversible control in the bar.
 */
async function requestLock() {
  const sure = await askModal({
    title: t('Lock the vault?'),
    body: [
      el('p', {
        class: 'modal-note',
        text: t('This device does not keep the key, so opening this vault again will need its phrase. Nothing is deleted; the list stays exactly as it is.')
      })
    ],
    confirmLabel: t('Lock'),
    danger: true
  });
  if (sure) {
    track('bm:lock', 'manual');
    await lockVault();
  }
}

/**
 * Drops the key, the open document and the session, here and in every other tab.
 *
 * The page's own state goes first, before the first await: a save that is already in flight
 * checks `state.key`, and a tab that has been told to lock must not seal one more snapshot on its
 * way out. `sync.logout()` and `store.forget()` then take the session and the remembered key off
 * the device. Only the tab that started the lock broadcasts — a tab that hears the signal runs
 * this with `broadcast: false`, so the message cannot travel back and forth.
 */
async function lockVault({ broadcast = true } = {}) {
  /* A dialog left open over the lock screen keeps whatever was typed into it in front of whoever walks up: the
     settings sheet, a half-typed bookmark, a phrase field. Locking closes it before the lock screen is drawn. */
  activeModal?.close();
  state.accountId = null;
  state.serverId = null;
  state.proofKey = null;
  state.proofKeyText = null;
  state.authKey = null;
  /* A code is a secret like the phrase, so a lock drops it with everything else the page held. */
  forgetInvite();
  state.key = null;
  state.version = 0;
  state.remoteVersion = 0;
  state.sealed = null;
  state.document = null;
  state.lastDeleted = null;
  saveStamp = '';
  syncLabel = '';
  lastSyncedAt = 0;
  placesCount = null;
  vaultCreatedAt = null;
  lastActivityAt = null;
  list.replaceChildren();
  clearStatus();
  showLock(t('Locked. Enter your phrase to reopen the vault.'), { hasVault: true });

  if (broadcast) lockSignal.broadcast();

  await sync.logout();
  await store.forget();
}

/* --------------------------------------------------------------------- boot */

/**
 * The offline worker, and the one sentence it owes when a newer page takes over.
 *
 * `sw.js` installs with `skipWaiting()` and claims clients on activate, so a deploy reaches an open tab as soon as the
 * worker is fetched — but the tab keeps the code it loaded. A fix (or a bug fix's absence) could therefore sit unseen
 * for as long as the tab lives. The first visit is not an update: there was no controller before, so nothing is said.
 */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const { protocol, hostname } = location;
  if (protocol !== 'https:' && hostname !== 'localhost' && hostname !== '127.0.0.1') return;

  const hadController = Boolean(navigator.serviceWorker.controller);

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    announce(t('A newer version of this page has taken over.'), {
      action: t('Reload'),
      /* Long enough to be read when the person comes back to the tab; the action is the only thing it asks for. */
      duration: 60 * 60 * 1000,
      onAction: () => location.reload()
    });
  });

  /* The install downloads the whole shell. Doing that while the page is still fetching its first
     modules competes with the screen the person is waiting for; let the first paint happen first. */
  const start = () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      /* Offline caching is an enhancement; the app works without it. */
    });
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(start, { timeout: 4000 });
  else setTimeout(start, 1500);
}

/* Old phrases have thirteen words, new ones twenty; both open, so the field counts toward twenty. */
function countPhraseWords(text) {
  return text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
}

function updatePhraseCount() {
  const count = countPhraseWords(phraseInput.value);
  const valid = count === 13 || count === 20;
  phraseCount.textContent = count === 0 ? '' : valid ? t("${count} words", ['', ' words'], [count]) : t("${count} / 20 words", ['', ' / 20 words'], [count]);
  phraseCount.classList.toggle('is-short', count > 0 && count < 13);
  phraseCount.classList.toggle('is-over', count > 20);
}

function bindEvents() {
  lockForm.addEventListener('submit', handleUnlock);
  phraseInput.addEventListener('input', updatePhraseCount);
  /* The phrase is one line of words, so Enter opens the vault instead of adding an empty line under the words just
     typed. Shift+Enter still breaks the line, for a phrase pasted in two rows. */
  phraseInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    lockForm.requestSubmit();
  });
  newVaultButton.addEventListener('click', openCreateModal);
  forgetButton.addEventListener('click', forgetDeviceVault);
  restoreButton.addEventListener('click', handleRestore);
  restorePendingOther.addEventListener('click', () => {
    forgetPendingRestore();
    void handleRestore();
  });
  restorePendingCancel.addEventListener('click', () => {
    forgetPendingRestore();
  });
  restorePendingGo.addEventListener('click', () => {
    void handleRestore();
  });

  /* "I have 13 words" is the same form, shown when it is asked for: the welcome is a door, not a replacement. */
  welcomeOpen.addEventListener('click', openPhraseForm);
  welcomeCreate.addEventListener('click', openCreateModal);
  welcomeRestore.addEventListener('click', () => {
    openPhraseForm();
    void handleRestore();
  });

  /* The toolbar has carried a lock button with no handler bound to it: drawn, named, and inert. */
  lockButton.addEventListener('click', () => void requestLock());
  syncRefusalDismiss.addEventListener('click', () => {
    syncRefusalDismissed = true;
    syncRefusal.hidden = true;
  });

  addForm.addEventListener('submit', handleAdd);
  /* Open, it means "type here" while there are words to keep — pressing it used to close the form being typed in and
     lose them. An empty form has nothing to lose, so the button that says "Close" closes that one instead of pretending
     to be a second Add. */
  addToggle.addEventListener('click', () => {
    if (addForm.hidden) {
      setAddForm(true);
    } else if (
      addUrl.value.trim() === '' &&
      addName.value.trim() === '' &&
      addCategory.value.trim() === ''
    ) {
      setAddForm(false);
    } else {
      addUrl.focus();
    }
  });
  addCancel.addEventListener('click', () => setAddForm(false));

  /* Suggest the site's own name once the address is settled, and stand out of the way the moment
     a name is typed. */
  addUrl.addEventListener('blur', suggestName);
  addUrl.addEventListener('input', () => {
    addUrl.removeAttribute('aria-invalid');
    addUrl.classList.remove('invalid');
  });
  addName.addEventListener('input', () => {
    nameTouched = true;
    delete addName.dataset.suggesting;
  });
  list.addEventListener('click', handleListClick);
  /* A right-click is an open too. It never reaches the `click` listener above. A long press that
     has already become a drag is not an open, and the browser's own menu must not interrupt it. */
  list.addEventListener('contextmenu', (event) => {
    if (manualDrag?.dragging) {
      if (event.cancelable) event.preventDefault();
      return;
    }
    handleSecondaryClick(event);
  });
  list.addEventListener('auxclick', handleSecondaryClick);
  /* A new press ends the last gesture, so two right-clicks count as two opens. */
  list.addEventListener('pointerdown', () => {
    countedSecondaryLink = null;
  });

  /* Manual order: drag a row, or hold a row on touch, to move it; Alt+↑/↓ moves the focused row. */
  list.addEventListener('pointerdown', onManualPointerDown);
  list.addEventListener(
    'touchmove',
    (event) => {
      if (manualDrag?.dragging && event.cancelable) event.preventDefault();
    },
    { passive: false }
  );
  /* A link is natively draggable as a URL; in Manual the gesture belongs to the row. */
  list.addEventListener('dragstart', (event) => {
    if (sortInput.value === 'manual') event.preventDefault();
  });
  list.addEventListener('keydown', (event) => {
    if (sortInput.value !== 'manual') return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const row = event.target.closest?.('.row');
    if (!row || row.classList.contains('row-head')) return;
    event.preventDefault();
    const moved = manualMove(row, event.key === 'ArrowUp' ? -1 : 1);
    if (moved === null) return;
    event.target.focus?.({ preventScroll: true });
    announceManualPosition(row);
  });

  searchInput.addEventListener('input', () => {
    /* One event when a search session starts. The term and the number of hits are never read here. */
    if (!searchSessionOpen && searchInput.value.trim() !== '') {
      searchSessionOpen = true;
      track('bm:search');
    } else if (searchInput.value.trim() === '') {
      searchSessionOpen = false;
    }
    cancelSearchClear();
    render();
  });

  sortInput.addEventListener('change', () => {
    if (sortInput.value === 'manual') {
      manualActive = true;
      writePref(MANUAL_SORT_KEY, '1');
      render();
      return;
    }
    if (manualActive) {
      manualActive = false;
      writePref(MANUAL_SORT_KEY, '0');
    }
    setPrefs({ sort: sortInput.value });
    render();
    saveNow();
  });

  /* How the list is narrowed by category is this page's reading state, not vault data: no save. */
  categoryInput?.addEventListener('change', () => {
    categoryView = categoryInput.value;
    render();
  });

  /* On a phone the Group select shares its line with Sort and Category, so it takes one-word labels there;
     the full phrase stays on wider screens where the row has room for it. */
  fitGroupLabels();
  window.matchMedia?.('(max-width: 40rem)').addEventListener?.('change', fitGroupLabels);

  vaultToggle?.addEventListener('click', () => toggleSection('vault'));
  collectedToggle?.addEventListener('click', () => toggleSection('collected'));
  applyCollapsed();

  /* The one Group control: both lists fold the same way, and the choice is this device's own. */
  groupInput?.addEventListener('change', () => {
    if (!GROUPS.has(groupInput.value)) return;
    groupMode = groupInput.value;
    writePref(GROUP_KEY, groupMode);
    track('bm:collected_level', groupMode);
    render();
  });

  /* The toolbar's sync button is a control, not a lamp: the same press as the Settings row, so the state can be
     changed without opening anything. */
  syncIndicator.addEventListener('click', () => {
    void toggleSyncEnabled();
  });

  iconSuggestion?.addEventListener('click', () => {
    void fetchMissingIcons({ explicit: true });
  });

  settingsButton.addEventListener('click', () => {
    openSettings();
    window.scrollTo({ top: 0 });
  });

  settingsBack.addEventListener('click', () => {
    if (closeSettingsPane?.()) return;
    closeSettings();
    searchInput.focus();
  });

  /* An address typed by hand, or a fragment cleared in the bar: the view follows it rather than holding a page the
     address no longer names. */
  window.addEventListener('hashchange', () => {
    if (!settingsRouteOpen() && settingsPageOpen) closeSettings();
  });

  viewToggle.addEventListener('click', switchView);

  insightsButton?.addEventListener('click', () => openInsights());
  insightsBack?.addEventListener('click', () => {
    closeInsights();
    insightsButton?.focus();
  });

  document.addEventListener('keydown', (event) => {
    /* The list's shortcuts are the list's: while settings is the view, `/` and `n` would act on a page nobody can
       see, and Escape means "back to the bookmarks", the same thing the Back button says. */
    if (insightsPageOpen && !activeModal) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeInsights();
        insightsButton?.focus();
      }
      return;
    }
    if (settingsPageOpen && !activeModal) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (closeSettingsPane?.()) return;
        closeSettings();
        searchInput.focus();
        return;
      }
      const target = event.target;
      const typing =
        target instanceof HTMLElement &&
        (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
      if (event.key === '/' && !typing) {
        event.preventDefault();
        settingsSearch?.focus();
      }
      return;
    }
    if (activeModal) return;

    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

    if (event.key === '/' && !typing) {
      event.preventDefault();
      searchInput.focus();
      return;
    }

    if (event.key === 'n' && !typing && state.key) {
      event.preventDefault();
      setAddForm(true);
      return;
    }

    if (event.key === 'Escape' && !addForm.hidden) {
      event.preventDefault();
      setAddForm(false);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveNow();
      return;
    }
    if (!state.key) return;
    if (syncEnabled()) syncNow();
  });

  window.addEventListener('focus', () => {
    if (state.key && syncEnabled()) syncNow();
  });

  window.addEventListener('pageshow', () => {
    if (state.key && syncEnabled()) syncNow();
  });

  /* Another tab locked. Drop this tab's key too, without telling anyone else.
     It may also have cleared the device, which is not a lock: with no stored copy the unlock form would ask for
     thirteen words that open nothing. A tab that held a vault and finds none under it starts again on a device that
     holds nothing. */
  lockSignal.watch(() => {
    void (async () => {
      if (state.key) {
        let sealed = null;
        try {
          sealed = (await store.load(state.accountId))?.sealed ?? null;
        } catch {
          sealed = null;
        }
        if (!sealed) {
          location.reload();
          return;
        }
      }
      if (state.key) track('bm:lock', 'remote');
      await lockVault({ broadcast: false });
    })();
  });

  window.addEventListener('online', () => {
    if (syncEnabled()) syncNow();
  });

  /* A phrase pasted with line breaks would otherwise fail as a 1-word phrase. */
  phraseInput.addEventListener('paste', () => {
    setTimeout(() => {
      phraseInput.value = phraseInput.value.replace(/\s+/g, ' ').trim();
    }, 0);
  });

  /* Abandonment: a flow that started and never settled is the pain signal. Once per page load. */
  window.addEventListener('pagehide', () => {
    if (abandonReported) return;
    abandonReported = true;
    if (restoreFlowOpen) track('bm:flow_abandon', 'restore');
    if (importFlowOpen) track('bm:flow_abandon', 'import');
  });
}

function boot() {
  track('bm:app_open');
  bindEvents();
  applyAppearance();
  registerServiceWorker();
  /* Asked first, so a vault created a moment later knows whether it is being made on a server
     that belongs to this machine. */
  void loadServerMode();
  takeCollectorSetupLink();
  /* The pictures live on this device, so they are read before a vault that may open without a phrase; `tryRemembered`
     waits for them, because a remembered device that unlocked first would draw letters until the next render. */
  void iconsReady;
  tryRemembered();
}

boot();
