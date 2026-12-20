/**
 * Guards for the fixes the 2026-11-25 audit produced.
 *
 * Each one was a control that did the wrong thing silently: a lock that did not ask, a new vault that could not be
 * remembered, a collected-bar exclusion that the next policy push erased. These read the source because the behaviour
 * needs a browser; the browser checks are recorded in docs/qa (local).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../public/bookmarks.css', import.meta.url), 'utf8');
const DOCS = readFileSync(new URL('../src/docs.js', import.meta.url), 'utf8');
const DOCS_JS = readFileSync(new URL('../public/docs/docs.js', import.meta.url), 'utf8');

function body(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} is missing`);
  /* The body opens on the last `{` of the signature line: a destructured parameter has braces of its own. */
  const lineEnd = source.indexOf('\n', start);
  const open = source.lastIndexOf('{', lineEnd);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(open, index + 1);
  }
  throw new Error(`${name} has no closing brace`);
}

test('the toolbar lock asks before it forgets the key', () => {
  assert.match(APP, /lockButton\.addEventListener\('click',\s*\(\)\s*=>\s*void requestLock\(\)\)/);
  const request = body(APP, 'requestLock');
  assert.match(request, /askModal\(/, 'the lock asks');
  assert.doesNotMatch(request, /readRemembered/, 'remembering the device does not skip the question: lock forgets it too');
  assert.match(APP, /function requestLock[\s\S]*?lockVault\(\)/, 'the answer is what locks');
});

test('the create sheet shows the phrase and nothing else', () => {
  const create = body(APP, 'openCreateModal');
  assert.match(create, /Copy phrase/, 'copy is on the sheet');
  assert.match(create, /Generate another/, 'a new phrase can be made');
  assert.match(create, /text: 'Next'/, 'and one way forward');
  assert.doesNotMatch(create, /Stay unlocked on this device/, 'the remember choice lives on the unlock screen');
  assert.doesNotMatch(create, /I have saved these twenty words/, 'saving is acknowledged on the last step');
});

test('the account id row reads as a value and says it copies', () => {
  assert.match(APP, /action: accountName \? 'Copy' : ''/, 'a signed-in row offers Copy');
  assert.match(APP, /settings-value/, 'the value gets its own presentation');
  assert.match(APP, /settings-action/, 'and the affordance is a separate, unspoken chip');
  assert.match(
    CSS,
    /\.settings-item > \.settings-value\s*\{[^}]*ui-monospace/,
    'the id is monospace so its hex pairs stay legible'
  );
});

test('the create-vault sheet never puts its action bar over the consent controls', () => {
  assert.match(
    CSS,
    /\.modal:has\(\.phrase-line\) \.modal-actions[^{]*\{[^}]*position:\s*static/,
    'the bar follows the consent and usage controls instead of floating over them'
  );
});

test('a sheet that asks for the phrase keeps its confirmation above the bar', () => {
  assert.match(
    CSS,
    /\.modal:has\(\.phrase-input\) \.modal-actions\s*\{[^}]*position:\s*static/,
    'the delete sheet lets the phrase and DELETE field sit above the actions'
  );
});

test('the collected bar exclusion goes through the vault, not the bridge alone', () => {
  const exclude = body(APP, 'excludeMany');
  assert.match(exclude, /askKeepOrDelete\(/, 'keep or delete is asked');
  assert.match(exclude, /setCollectorPrefs\(\s*\{\s*exclude/, 'the rule is written into the vault');
  assert.doesNotMatch(exclude, /collectorBridge\.exclude\(/, 'the bridge-only path is what let the next push erase it');
});

test('one screen asks for an add once', () => {
  const form = body(APP, 'setAddForm');
  assert.match(form, /textContent = open \? 'Close' : 'Add'/);
  assert.match(form, /classList\.toggle\('adding'/, 'the empty-state button is hidden while the form is open');
  assert.match(CSS, /body\.adding #empty button\s*\{\s*display: none/);
});

test('the count follows the text size with the name', () => {
  for (const selector of ['.row-host', '.clicks', '.row-when']) {
    const rule = new RegExp(`\\n${selector.replace('.', '\\.')} \\{[^}]*--bookmark-font-size`);
    assert.match(CSS, rule, `${selector} scales with the list`);
  }
});

test('the rules section appears when the extension answers, not only on the next render', () => {
  const collected = body(APP, 'renderCollected');
  assert.match(collected, /renderRules\(\)/, 'the collected paint also paints the rules');
  assert.ok((collected.match(/renderRules\(\)/g) ?? []).length >= 2, 'both the empty and the drawn paths');
});

test('an exclusion row removes the exclusion and keeps the list in step', () => {
  const row = body(APP, 'exclusionRow');
  assert.match(row, /ruleRemove\(/, 'an exclusion row carries Remove');
  assert.match(row, /setCollectorPrefs\(\{ exclude:/, 'removing rewrites the exclusion list');
  assert.doesNotMatch(APP, /function ruleRow\(/, 'the recording-rule row is gone');
});

test('a rule row gives its explanation the full card on a phone', () => {
  assert.match(
    CSS,
    /\.settings-rule > span:not\(\.rule-tools\)\s*\{[^}]*grid-column: 1 \/ -1/,
    'the explanation spans the row instead of a 47px column'
  );
  assert.match(
    CSS,
    /\.settings-rule > \.rule-tools\s*\{[^}]*grid-column: 2/,
    'the tools stay beside the site name'
  );
});

test('an exclusion keeps its keep choice in the row text', () => {
  const row = body(APP, 'exclusionRow');
  assert.match(row, /rule\.keepRows \? ' · what was counted stays'/, 'the keep choice is still named');
});

test('a preference that changes the pane status repaints it', () => {
  const prefs = body(APP, 'setCollectorPrefs');
  assert.match(prefs, /refreshCollectorStatus\(\)/, 'the open pane is repainted');
  const refresh = body(APP, 'refreshCollectorStatus');
  assert.match(refresh, /settings-pane\[data-pane="collected"\] \.settings-pane-status/, 'the open pane is found');
  assert.match(refresh, /textContent = collectorStatusText\(\)/, 'and its line is written again');
  assert.match(APP, /function collectorStatusText\(/, 'one source for the sentence');
});

test('two pages of one host are told apart in the pills view', () => {
  const paint = body(APP, 'renderCollected');
  assert.match(paint, /currentView === 'pills' && repeated\.has\(pillName\(row\)\)/, 'the pill view knows which names repeat');
  const row = body(APP, 'collectedRowFor');
  assert.match(row, /disambiguate \? item\.label : host/, 'a repeated host names the page itself');
});

test('the settings pane lists exclusions and repaints in place', () => {
  const settings = body(APP, 'openSettings');
  assert.match(settings, /heading\('Exclusions'\)/, 'exclusions have their own heading');
  assert.match(settings, /collector\.exclude\.map/, 'each exclusion is drawn');
  assert.match(settings, /repaintSettings\(\)/, 'and the pane is redrawn in place');
  assert.doesNotMatch(settings, /addSiteRule/, 'no recording rule is offered');
});

test('the collected checkbox is a 24 px target around a 13 px box', () => {
  assert.match(APP, /const pickCell = el\('label', \{ class: 'row-pick' \}, \[pick\]\)/, 'the cell is a label');
  assert.match(APP, /el\('label', \{ class: 'row-pick' \}, \[all\]\)/, 'the select-every cell too');
  const rule = CSS.slice(CSS.indexOf('.collected-list .row .row-pick'), CSS.indexOf('}', CSS.indexOf('.collected-list .row .row-pick')));
  assert.match(rule, /min-height: 1\.5rem/, 'the cell is at least 24 px');
});

test('Enter in the phrase field opens the vault', () => {
  const bind = body(APP, 'bindEvents');
  assert.match(bind, /phraseInput\.addEventListener\('keydown'/, 'the field listens for keys');
  assert.match(bind, /lockForm\.requestSubmit\(\)/, 'Enter submits the same form the button does');
  assert.match(bind, /event\.shiftKey/, 'Shift+Enter still breaks the line');
});

test('the guide contents start closed on a phone', () => {
  assert.doesNotMatch(DOCS, /<details open>/, 'no unconditional open');
  assert.match(DOCS, /<details class="contents">/);
  assert.match(DOCS_JS, /matchMedia\('\(min-width: 60rem\)'\)\.matches/);
});

test('bulk dismiss asks first, because it cannot be undone', () => {
  const app = APP.slice(APP.indexOf("collectedBar.addEventListener('click'"));
  const branch = app.slice(app.indexOf('collectedDismissButton'), app.indexOf('collectedExcludeButton'));
  assert.match(branch, /await askModal\(/, 'the bar asks');
  assert.match(branch, /confirmLabel: 'Dismiss'/, 'with the action as the answer');
  assert.match(branch, /danger: true/, 'and in the danger colour');
  assert.match(branch, /if \(!sure\) return;/, 'a cancelled question dismisses nothing');
});

test('an export does not close the settings page under the person', () => {
  const settings = body(APP, 'openSettings');
  const start = settings.indexOf("heading('Export')");
  const end = settings.indexOf("heading('Import')");
  assert.ok(start !== -1 && end > start, 'the export group is there');
  const group = settings.slice(start, end);
  assert.doesNotMatch(group, /modal\.close\(\)/, 'downloading a file does not shut the page');
  assert.match(group, /exportSealedBackup\(\)/, 'and the export still runs');
});

test('choosing a backup reveals the phrase field it asks for', () => {
  const restore = body(APP, 'handleRestore');
  assert.match(restore, /lockForm\.hidden = false/, 'the field is drawn');
  assert.match(restore, /lockWelcome\.hidden = true/, 'over the welcome that was in the way');
  assert.match(restore, /phraseInput\.focus\(\)/, 'and focused');
});

test('a search with no matches says so, not "nothing here yet"', () => {
  const render = body(APP, 'render');
  assert.match(render, /const searching = query\.trim\(\) !== ''/, 'the render knows a query is active');
  assert.match(render, /nothingYet = state\.document\.bookmarks\.length === 0 && !searching/, 'the empty-vault copy needs both');
  assert.match(render, /No bookmark matches/, 'the search copy is still there');
});

test('a tab whose vault was cleared by another tab asks to create, not to unlock', () => {
  const bind = body(APP, 'bindEvents');
  const watch = bind.slice(bind.indexOf('lockSignal.watch('));
  assert.match(watch, /store\.load\(state\.accountId\)/, 'the tab checks whether a copy is still stored');
  assert.match(watch, /if \(!sealed\) \{\s*location\.reload\(\);/, 'no copy: start again on a device that holds nothing');
  assert.match(watch, /await lockVault\(\{ broadcast: false \}\)/, 'a lock without a clear still drops the key');
});

test('the collector defaults carry no cap and default to the grouped view', () => {
  assert.match(APP, /const COLLECTOR_DEFAULTS = \{ minVisits: 1, level: 'grouped', insightsRange: 'all' \}/);
  assert.doesNotMatch(APP, /maxEntries|retentionDays|dailyCap/, 'no cap or retention control is left');
});

test('the bar writes its exclusions through the one function that knows the scopes', () => {
  const exclude = body(APP, 'excludeMany');
  /* Site → the registrable site, path → no trailing slash: both are in `exclusionValue`, and its behaviour is
     tested in collected.test.mjs. */
  assert.match(exclude, /exclusionValue\(row\.url, scope\)/);
});

test('an exclusion saved from Settings stays on the pane that asked for it', () => {
  const settings = body(APP, 'openSettings');
  const exclusion = settings.slice(settings.indexOf('async function addExclusion'), settings.indexOf('async function addExclusion') + 900);
  assert.doesNotMatch(exclusion, /modal\.close\(\)/, 'adding an exclusion does not shut the page and clear its route');
  assert.match(settings, /repaintSettings\(\)/, 'the pane is redrawn in place');
});

test('an extension from another protocol version is named as out of date', () => {
  assert.match(APP, /collectorOutdated = !collectorPresent && collectorBridge\.outdated\(\)/, 'the page reads the bridge flag');
  assert.match(APP, /The extension is out of date/, 'the status says which of the two it is');
  assert.match(APP, /The extension is not installed in this browser/, 'silence still says not installed');
  assert.match(APP, /Update “Bookmarks — collected links”/, 'and the row says what to do');
});

test('a refused save is persistent and retried, not a six-second note', () => {
  const save = body(APP, 'saveNow');
  assert.match(save, /saveFailed = true/, 'the refusal is remembered');
  assert.match(save, /updateStatusLine\(\)/, 'the line under the list repaints at once');
  assert.match(save, /scheduleSaveRetry\(\)/, 'and a retry is scheduled');
  assert.match(save, /saveFailed = false/, 'a later success clears it');
  assert.match(APP, /saveFailed\s*\?\s*' · not saved — the change is in this tab only'/, 'the line does not claim it is stored');
  const retry = body(APP, 'scheduleSaveRetry');
  assert.match(retry, /SAVE_RETRY_MS/);
  assert.match(retry, /void saveNow\(\)/);
});

test('a history import with counts this page cannot read changes nothing', () => {
  const fn = body(APP, 'importProfileHistory');
  assert.match(fn, /Number\.isInteger\(reply\.counts\[key\]\)/, 'each count is checked');
  assert.match(fn, /if \(!usable\)[\s\S]*?return;/, 'an unreadable answer stops before the stamp');
  assert.match(fn, /Update it, then try again/, 'and says what to do');
  /* The stamp sits after the check, so the row cannot claim the history was brought in. */
  assert.ok(fn.indexOf('setCollectorPrefs') > fn.indexOf('if (!usable)'), 'the check runs first');
});

test('a stale write does not advance the version or write over the copy that won', () => {
  const save = body(APP, 'saveNow');
  assert.match(save, /if \(staleWrite\) return;/, 'a tab that has not adopted the newer copy does not write');
  assert.match(save, /const versionBefore = state\.version;/, 'the number is remembered before the attempt');
  assert.match(save, /state\.version = versionBefore;/, 'a failed attempt puts it back');
  const stale = save.slice(save.indexOf('STALE_WRITE'), save.indexOf('finally'));
  assert.ok(stale.indexOf('state.version = versionBefore') < stale.indexOf('handleStaleWrite'), 'it is restored before the offer');
});

test('the stale offer survives the next message and does not fade', () => {
  const announce = body(APP, 'announce');
  assert.match(announce, /if \(staleWrite && action !== 'Use the newer copy'\) status\.append\(staleOfferButton\(\)\)/, 'a later message keeps the way out');
  assert.match(announce, /statusTimer = staleWrite \? 0 : setTimeout/, 'and the line does not time out while the tab is behind');
  const button = body(APP, 'staleOfferButton');
  assert.match(button, /adoptNewestCopy\(\)/, 'the offer reads the copy that won');
});

test('the device retry map is pruned when it is read, not when a sweep happens', () => {
  const load = body(APP, 'loadLocalIcons');
  assert.match(load, /stale \? \{ kept: \{\}, dropped: 1 \} : pruneIconTries\(tries \?\? \{\}\)/, 'the map is pruned at boot, and a discovery upgrade retries once');
  assert.match(load, /tries: pruned\.kept/, 'only the pruned map is kept in memory');
  assert.match(load, /if \(pruned\.dropped > 0\)[\s\S]*?iconStore[\s\S]*?\.remember\(/, 'and written back at once');
});

test('the ceiling sentence counts distinct addresses, not lines', () => {
  assert.match(APP, /const placeable = Math\.max\(0, held - repeats\.length - unreadable\)/, 'a repeat or an unreadable line is not another address');
  assert.match(APP, /so \$\{overCap\} of \$\{placeable\} do not fit/, 'the cap sentence uses it');
});

test('a vault row with a fragment is not labelled like the page without it', () => {
  assert.match(APP, /addressLabel\(bookmark\.url\)/, 'the row label comes from the one function');
  const source = readFileSync(new URL('../public/collected.js', import.meta.url), 'utf8');
  assert.match(source, /if \(!parsed\.hash\) return label;/, 'and that function carries the fragment');
});

test('the import dialog names each repeated address once and counts addresses, not lines', () => {
  assert.match(APP, /const repeatUrls = \[\.\.\.new Set\(repeats\.map\(\(repeat\) => repeat\.url\)/, 'one line per address');
  assert.match(APP, /repeatUrls\s*\.slice\(0, 2\)/, 'the example uses the unique list');
  assert.match(APP, /held - repeats\.length - unreadable/, 'an unreadable line is not an address that could fit');
});

test('adopting the newer copy also adopts its collector preferences', () => {
  const adopt = body(APP, 'adoptNewestCopy');
  assert.match(adopt, /pushCollectorPolicy\(\)/, 'the extension is told what the adopted vault says');
  assert.match(adopt, /if \(settingsOpen\(\)\) repaintSettings\(\)/, 'an open pane shows the adopted values, not the lost tab\'s');
});

test('a new vault is shown, typed back, then confirmed before it is stored', () => {
  const create = body(APP, 'openCreateModal');
  assert.match(create, /showPhraseCheck\(prepared/, 'next moves to the check');
  assert.doesNotMatch(create, /store\.save\(/, 'the show step writes nothing');

  const check = body(APP, 'showPhraseCheck');
  assert.match(check, /phraseOpensVault\(answer\.value, prepared\)/, 'the typed phrase opens the sealed copy');
  assert.match(check, /showPhraseConfirm\(prepared\)/, 'a phrase that opens moves on');

  const confirm = body(APP, 'showPhraseConfirm');
  assert.match(confirm, /I have saved these twenty words/, 'the last sheet asks for consent');
  assert.match(confirm, /commitNewVault\(prepared\)/, 'the vault is stored from the confirmation');
});

test('a new vault is not offered a backup before it holds anything', () => {
  assert.doesNotMatch(APP, /offerBackupAfterCreation/, 'creation does not push a file');
  assert.doesNotMatch(APP, /Save a backup of this vault\?/, 'no backup question on the create path');
});

test('the page never reads or empties the clipboard it asks people to paste from', () => {
  assert.doesNotMatch(APP, /clipboard\.readText/, 'reading is a permission prompt, not a check');
  assert.doesNotMatch(APP, /overwriteClipboard/, 'the read-then-write helper is not called');
  assert.doesNotMatch(APP, /scheduleClipboardClear|clearCopiedPhrase/, 'the copy is left for the paste step');
});

test('a device whose phrase is lost can start fresh, behind a warning', () => {
  const forget = body(APP, 'forgetDeviceVault');
  assert.match(forget, /clearDevice\(\{ vault: store \}\)/, 'the vault and the device keys go together');
  assert.match(forget, /I understand this vault is deleted/, 'the risk is acknowledged before the button works');
  assert.match(APP, /forgetRow\.hidden = false/, 'the option is offered only when a vault is here');
  assert.doesNotMatch(HTML, /lock-note/, 'the unlock screen no longer repeats the recovery warning');
});

test('the welcome screen opens the phrase form, not a blank page', () => {
  assert.doesNotMatch(APP, /lockNote/, 'no handler reaches for the removed notice');
  assert.match(
    APP,
    /lockWelcome\.hidden = true;\s*lockForm\.hidden = false;\s*phraseInput\.focus\(\);/,
    'the phrase door draws the field'
  );
});

test('a refused restore file says where the other import lives', () => {
  const problem = body(APP, 'restoreProblem');
  assert.match(problem, /INVALID_VAULT/);
  assert.match(problem, /not a sealed backup/);
  assert.match(problem, /Settings → Import/);
});

test('only a server that says it is local starts a vault with sync on', () => {
  assert.match(APP, /async function loadServerMode\(\)/, 'the mode is asked for');
  const boot = body(APP, 'boot');
  assert.match(boot, /void loadServerMode\(\);/, 'before a vault can be created');
  const derive = body(APP, 'deriveNewVault');
  assert.match(derive, /if \(localServer\) vaultDocument\.prefs =/, 'the default is gated by the answer');
  assert.match(APP, /\/docs\/local/, 'the settings row points at the guide');
});

test('a new vault is asked about usage after it lands', () => {
  const commit = body(APP, 'commitNewVault');
  assert.match(commit, /maybeAskUsage\(\)/, 'the consent sheet follows creation');
});

test('the first run names Sync and the invite code, without a field', () => {
  assert.match(APP, /Sync across devices is optional — a server may ask for an invite code\./);
  assert.match(APP, /If the server is invite-only, turning it on asks for a code here\./);
  assert.match(APP, /state\.inviteNeeded \? \[inviteRow\(\)\] : \[\]/, 'the code field waits for the server to ask');
});

test('the unlock asks the count helper rather than keeping its own loop', () => {
  assert.match(APP, /await derivationFor\(phrase, \{/);
  assert.match(APP, /derive: \(count\) => deriveAccount\(phrase, \{ iterations: count, kdf \}\)/);
});

test('a phrase is checked against the count the vault in hand was sealed at', () => {
  /* Both re-derivations that guard a destructive or account-changing action used the build default, so a floor vault
     (600,000) reported its own phrase as wrong. */
  const deleteSheet = APP.slice(
    APP.indexOf('function deleteAccountSheet'),
    APP.indexOf('function detachVaultFromServer')
  );
  assert.match(deleteSheet, /deriveAccount\(phrase, \{ iterations: state\.iterations, kdf: state\.kdf \}\)/);
  const syncPrompt = APP.slice(APP.indexOf('function promptForSyncPhrase'), APP.indexOf('function promptForSyncPhrase') + 3000);
  assert.match(syncPrompt, /deriveAccount\(typed, \{\s*iterations: state\.iterations,\s*kdf: state\.kdf\s*\}\)/);
});

test('a creation sends the algorithm with the public key', () => {
  assert.match(
    APP,
    /\{ proofKey: state\.proofKey, proofKeyText: state\.proofKeyText, proofAlg: state\.proofAlg \}/,
    'the server reads a missing algorithm as ed25519 and refuses a 1,750-character key'
  );
});

test('a push writes the vault back with the KDF it was sealed at', () => {
  const push = body(APP, 'sealedForPush');
  assert.match(push, /store\.save\(state\.accountId, sealed, state\.version, \{ iterations: state\.iterations, kdf: state\.kdf \}\)/);
});

test('the edge lets a signed creation through with its protocol-sized body', () => {
  const INDEX = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(INDEX, /MAX_ACCOUNT_BODY/);
  assert.match(INDEX, /forward === '\/account'[\s\S]*?MAX_ACCOUNT_BODY/);
});

test('a remembered vault keeps the count it was sealed at', () => {
  const remembered = APP.slice(APP.indexOf('async function tryRemembered'), APP.indexOf('async function handleUnlock'));
  assert.match(remembered, /iterations: stored\.iterations/, 'the remembered open passes the record\'s count');
});

test('an unlock repairs a record that names the wrong key count', () => {
  assert.match(APP, /repaired = true/, 'a count that opens the same box is adopted');
  assert.match(APP, /This vault’s recorded key count was wrong/, 'and the person is told');
  assert.match(APP, /if \(repaired\) \{[\s\S]*?await saveNow\(\)/, 'the corrected count is written and pushed');
});

test('the repair loop has the helper it calls imported', () => {
  const imports = APP.slice(0, APP.indexOf("from './crypto.js'"));
  assert.match(imports, /workFactorsToTry/, 'the count list is in scope where the unlock repairs');
});

test('a visible page reads the server on a tick, not only after a click', () => {
  assert.match(APP, /const SYNC_POLL_MS = 10_000/);
  assert.match(APP, /void syncNow\(\{ background: true \}\)/, 'the tick is a background read');
  assert.match(APP, /document\.visibilityState !== 'visible'\) return/, 'a hidden tab does not poll');
});

test('the advanced settings disclosure says that it opens', () => {
  assert.match(CSS, /\.settings-more > summary::after\s*\{[\s\S]*?content: ''/, 'a marker is drawn without adding a glyph to the name');
  assert.match(CSS, /\.settings-more\[open\] > summary::after\s*\{[\s\S]*?rotate\(225deg\)/, 'and it turns over when the tail is showing');
});

test('a device without pictures offers the fetch instead of sweeping by itself', () => {
  assert.match(APP, /function updateIconSuggestion\(\)/, 'the missing-icon control is drawn');
  assert.match(APP, /iconSuggestion\?\.addEventListener\('click'/, 'the person can ask');
  assert.match(APP, /void fetchMissingIcons\(\{ explicit: true \}\)/, 'the ask is the explicit one');
  assert.doesNotMatch(APP, /scheduleIconRefresh|scheduleIconTopUp/, 'no unattended hostname sweep');
  const fetchIcons = APP.slice(APP.indexOf('async function fetchMissingIcons'), APP.indexOf('function removeAllIcons'));
  assert.doesNotMatch(fetchIcons, /saveNow\(/, 'icon-only work never touches the vault save');
  assert.match(fetchIcons, /rememberLocalIcons\(\)/, 'pictures are written to the device store');
});

test('the export and import rows name the action they perform', () => {
  assert.equal((APP.match(/action: 'Download'/g) ?? []).length, 3, 'each export row says Download');
  assert.match(APP, /action: 'Choose file'/, 'the import row says what the button opens');
});

test('canceling the import picker leaves Settings open', () => {
  const importer = body(APP, 'handleImport');
  assert.match(importer, /onFilePicked\?\.\(\)/, 'the page closes Settings only after a file exists');
  const settings = body(APP, 'openSettings');
  assert.match(settings, /handleImport\(\{ onFilePicked: \(\) => modal\.close\(\) \}\)/, 'the row passes that close as the callback');
});

test('the collected select rows stack instead of squeezing their words', () => {
  assert.match(APP, /collectorChoice = \(label[\s\S]{0,500}?settings-choice/, 'the limits rows use the choice layout');
  assert.match(
    APP,
    /settings-choice' \}, \[\s*el\('strong', \{ text: paused \? 'Collection paused' : 'Pause collecting' \}\)/,
    'the pause row uses it too'
  );
});

test('a late extension answer rebuilds an open Collected links pane', () => {
  assert.match(
    APP,
    /collectorPresent !== wasPresent\) repaintSettings\(\)/,
    'a pane that said not installed becomes the controls once the extension answers'
  );
});

test('an earlier copy is named to the second, with its count on the hint line', () => {
  const date = body(APP, 'copyDate');
  assert.match(date, /seconds: true/, 'two saves in one minute no longer read alike');
  const copies = body(APP, 'openEarlierCopies');
  assert.match(copies, /Open this copy/, 'the action is named');
  assert.match(copies, /bookmark.*Open this copy/, 'the count sits beside the action, not in the title');
});

test('a chosen backup can be abandoned before the phrase is entered', () => {
  assert.match(HTML, /id="restore-pending-cancel"/, 'the lock screen offers Cancel');
  assert.match(
    APP,
    /restorePendingCancel\.addEventListener\('click', \(\) => \{\s*forgetPendingRestore\(\);/,
    'Cancel forgets the chosen file without opening the picker again'
  );
});

test('a conflict that adds nothing does not write another version', () => {
  const reconcile = body(APP, 'reconcile');
  assert.match(reconcile, /const localOnly =/, 'the conflict path compares what the merge adds');
  assert.match(reconcile, /if \(!localOnly\) return absorbed;/, 'and skips the second push');
  assert.match(
    reconcile,
    /state\.remoteVersion = result\.version;/,
    'a completed push adopts the version the server returned'
  );
});

test('a throttle or a conflict holds the next attempt', () => {
  assert.match(APP, /let syncHoldUntil = 0;/, 'the hold exists');
  const syncNow = body(APP, 'syncNow');
  assert.match(syncNow, /Date\.now\(\) < syncHoldUntil/, 'the visible-page tick respects it');
  assert.match(syncNow, /syncHoldUntil = 0;/, 'a success clears it');
  const handle = body(APP, 'handleSyncError');
  assert.match(handle, /syncHoldUntil = Date\.now\(\)/, 'a failure sets it');
  assert.match(handle, /failure\.retryAfter \|\| 60/, 'a throttle uses the wait it named');
});

test('the new collected views report product use only, with fixed words and no network', async () => {
  const { readFileSync } = await import('node:fs');
  assert.match(APP, /track\('bm:collected_level', patch\.level\)/, 'the rollup choice is counted');
  assert.match(APP, /COLLECTOR_LEVELS\.includes\(patch\.level\)/, 'only the four fixed level words are counted');
  assert.match(APP, /track\('bm:insights_view'\)/, 'the insights view is counted once');
  assert.match(APP, /track\('bm:insights_range', select\.value\)/, 'the insights range is counted');
  assert.match(APP, /RANGES\.includes\(prefs\.insightsRange\)/, 'only the five fixed range words are stored');
  assert.match(APP, /track\('bm:history_import', 'done'\)/, 'a finished history import is counted');
  for (const file of ['public/visits.js', 'public/visit-store.js']) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket|EventSource/, `${file} stays local`);
  }
});
