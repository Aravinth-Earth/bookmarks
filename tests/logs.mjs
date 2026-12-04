/**
 * Reading the events a test caused.
 *
 * The events are written with `console.log`, because that is what Workers observability captures,
 * so a test reads them the way the platform would: by capturing the console. The capture keeps the
 * record as it was written — a flat object, because Workers Logs indexes an object's fields — and
 * the save-and-restore is the same one the fetch stubs in these files use.
 */

/** Run `run`, collect every record written to the console, and return both. */
export async function withEvents(run) {
  const lines = [];
  const original = console.log;

  console.log = (...args) => {
    for (const arg of args) lines.push(arg);
  };
  try {
    return { result: await run(), lines };
  } finally {
    console.log = original;
  }
}

/** The event fields, whether the capture holds an object or an older JSON line. */
export function parsed(lines) {
  return lines.map((line) => (typeof line === 'string' ? JSON.parse(line) : line));
}

/** The whole record as text, for the checks that no secret appeared anywhere in it. */
export function serialized(line) {
  return typeof line === 'string' ? line : JSON.stringify(line);
}

/**
 * Drop event lines for a whole file whose tests are about something else.
 *
 * The tests in this directory that exercise a refusal are not about the log line it writes, and
 * a few hundred TAP comments saying so is noise, not evidence. The file that is about the lines
 * captures them instead.
 */
export function quiet() {
  console.log = () => {};
}
