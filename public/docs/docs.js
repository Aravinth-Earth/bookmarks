/**
 * The guide's one script: filter its own contents.
 *
 * The sidebar already carries every page and every section, so a search is a filter over links a reader can see — no
 * index to build, no request, and nothing to be out of date. A page whose title matches keeps its sections visible,
 * because the title is why the reader is looking at it.
 */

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
