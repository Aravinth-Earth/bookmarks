/**
 * What a sealed copy carries.
 *
 * The list and the preferences travel; the pictures and the log are this device's and stay here. That rule has to be
 * applied at every place that seals a document, not only on a local save — a push seals too, and a push that put the
 * icons and the log back inside the blob was how a vault that had just shrunk to 5 KB came back from the server at
 * 64 KB on the next sync. One function, called by both, is the way it cannot drift apart again.
 */

import { stripIcons } from './icon-local.js';
import { stripActivity } from './activity-local.js';

/** The document a seal carries: the list, without this device's pictures or its activity log. */
export function documentForSeal(document) {
  return stripActivity(stripIcons(document));
}
