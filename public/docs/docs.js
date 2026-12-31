/**
 * The guide's one script: filter its own contents.
 *
 * The sidebar already carries every page and every section, so a search is a filter over links a reader can see — no
 * index to build, no request, and nothing to be out of date. A page whose title matches keeps its sections visible,
 * because the title is why the reader is looking at it.
 *
 * The three counted interactions are also shapes: a contents expansion, a jump to a section, and a copy of an
 * example. No search text, section wording or example text is ever read by the counter.
 */

/* One guarded funnel, the same shape the vault uses. Inert where the counter is not present. */
function track(n, v) {
  try {
    if (typeof window.insights === 'function') window.insights(n, v);
  } catch (e) {
    /* A blocked counter must not disturb a reading page. */
  }
}

/* Closed on a phone, open on a wide screen: the contents are a map beside the article, not a wall before it. */
const contents = document.querySelector('.side details');
if (contents) contents.open = window.matchMedia('(min-width: 60rem)').matches;

const field = document.querySelector('#docs-search');
const groups = [...document.querySelectorAll('.side .group')];
const groupSets = [...document.querySelectorAll('.side .group-set')];
const none = document.querySelector('.side .none');

function apply() {
  const needle = field.value.trim().toLowerCase();
  let shown = 0;

  for (const group of groups) {
    const page = group.querySelector('.page');
    const inTitle = page.textContent.toLowerCase().includes(needle);
    let sections = 0;

    for (const item of group.querySelectorAll('li')) {
      const link = item.querySelector('a');
      const haystack = `${link.textContent} ${link.dataset.search ?? ''}`.toLowerCase();
      const match = inTitle || needle === '' || haystack.includes(needle);
      item.hidden = !match;
      if (match) sections += 1;
    }

    const visible = needle === '' || inTitle || sections > 0;
    group.hidden = !visible;
    if (visible) shown += 1;
  }

  /* A group heading with no pages under it is noise; the no-results card speaks for the whole map. */
  for (const set of groupSets) {
    set.hidden = [...set.querySelectorAll('.group')].every((group) => group.hidden);
  }

  if (none) none.hidden = shown > 0;
}

const clear = none?.querySelector('.none-clear');
if (clear && field) {
  clear.addEventListener('click', () => {
    field.value = '';
    apply();
    field.focus();
  });
}

if (field) {
  field.addEventListener('input', apply);
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    /* An empty field asks nothing: Enter used to jump to the first page of the guide from whichever page was open. */
    if (field.value.trim() === '') return;
    const first = groups.find((group) => !group.hidden)?.querySelector('.page');
    if (first) {
      event.preventDefault();
      window.location.href = first.getAttribute('href');
    }
  });
}

/* The contents drawer: set to its initial state above, so the first toggle is always a person's. */
if (contents) {
  contents.addEventListener('toggle', () => track('bm:doc_toc', contents.open ? 'open' : 'close'));
}

/* A jump down the same page. The fragment is never read; only the fact that a reader used it. */
document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
  if (link) track('bm:doc_nav', 'step');
});

/* Examples carry commands and snippets a reader often needs elsewhere. The copy button is the only
   interaction here; which of the two it is, is a fixed category, never the example's text. */
const COMMAND = /^(npm|git|sha256sum|cd)\b/;
for (const pre of document.querySelectorAll('pre')) {
  const code = pre.querySelector('code');
  if (!code) continue;
  const text = code.textContent ?? '';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'doc-copy';
  button.textContent = 'Copy';
  button.setAttribute('aria-label', 'Copy this example');
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      track('bm:doc_copy', COMMAND.test(text.trim()) ? 'command' : 'snippet');
      button.textContent = 'Copied';
      setTimeout(() => {
        button.textContent = 'Copy';
      }, 1500);
    } catch (e) {
      /* Clipboard refused: the example is still on screen and no event is emitted. */
    }
  });
  pre.append(button);
}
