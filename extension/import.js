/**
 * The page that asks for the history permission, and the only place it is asked.
 *
 * A permission request needs a gesture, and a service worker has none: `chrome.permissions.request` from the
 * background is refused. So the vault's "bring in this profile's history" opens this tab, and the button here is the
 * gesture. The background worker does the reading, once, and answers with what it folded.
 */

const button = document.getElementById('import');
const status = document.getElementById('status');
const range = document.getElementById('range');

function say(text, kind = '') {
  status.textContent = text;
  status.className = kind;
}

/* The permission is for one read, so it is handed back as soon as that read has finished. A user who wants another
   import presses the button again and answers the browser's prompt again; the extension does not keep a standing
   grant to every address in the profile. */
async function giveBackHistoryPermission() {
  try {
    await chrome.permissions.remove({ permissions: ['history'] });
  } catch {
    /* The read has already happened; a browser that cannot remove it is not a reason to call the import a failure. */
  }
}

button.addEventListener('click', async () => {
  button.disabled = true;
  say('Asking for permission…');

  let granted = false;
  try {
    granted = await chrome.permissions.request({ permissions: ['history'] });
  } catch {
    granted = false;
  }

  if (!granted) {
    /* A refusal is an answer: nothing was read, and the collected list is exactly as it was. */
    say('History was not opened, so nothing was read. The collected list is unchanged.', 'refused');
    button.disabled = false;
    return;
  }

  /* The range is read after the prompt and sent with the read: it is the window the person chose on this page. */
  const days = Number(range?.value ?? 0);
  button.disabled = true;
  say('Reading this profile’s history, visit by visit…');

  const onProgress = (message) => {
    if (message?.type !== 'import-progress') return;
    const { done, total } = message.payload ?? {};
    if (Number.isInteger(done) && Number.isInteger(total)) say(`Reading this profile’s history… ${done} of ${total} addresses`);
  };
  chrome.runtime.onMessage.addListener(onProgress);

  try {
    const reply = await chrome.runtime.sendMessage({ type: 'import-history', payload: { days } });
    const counts = reply?.counts;
    if (!counts) {
      say('The import did not answer. Close this tab and try again from the vault.', 'refused');
      return;
    }
    const parts = [`${counts.imported} visits brought in`];
    if (counts.duplicate) parts.push(`${counts.duplicate} already in the list`);
    if (counts.excluded) parts.push(`${counts.excluded} left out by your exclusions`);
    if (counts.invalid) parts.push(`${counts.invalid} unreadable`);
    say(
      `${parts.join(', ')}. Anything already in your vault is left out of its list. You can close this tab; the vault fills itself. The history permission has been handed back.`,
      'result'
    );
    button.textContent = 'Import again';
  } catch {
    say('The import did not answer. Close this tab and try again from the vault.', 'refused');
  } finally {
    chrome.runtime.onMessage.removeListener(onProgress);
    /* The single read is over, whether it answered or not: the standing grant goes with it. */
    await giveBackHistoryPermission();
    button.disabled = false;
  }
});
