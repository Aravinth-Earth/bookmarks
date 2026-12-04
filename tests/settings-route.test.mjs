/**
 * The address names the settings page, and the pane inside it.
 *
 * The key lives in memory, so a reload lands on the lock screen; a fragment survives one, and it is what makes a
 * support answer a link ("open `#/settings/sync`") instead of a walk. These are the pure functions behind it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS_PANES, SETTINGS_ROUTE, paneFromRoute, routeForPane, settingsRouteOpen } from '../public/settings-route.js';

test('the page and every pane open the view', () => {
  assert.equal(settingsRouteOpen(SETTINGS_ROUTE), true);
  for (const pane of SETTINGS_PANES) assert.equal(settingsRouteOpen(routeForPane(pane)), true, pane);
  assert.equal(settingsRouteOpen(''), false);
  assert.equal(settingsRouteOpen('#/settingsx'), false);
  assert.equal(settingsRouteOpen('#/other'), false);
});

test('a pane is read from the address, and an unknown one opens the first', () => {
  assert.equal(paneFromRoute('#/settings/sync'), 'sync');
  assert.equal(paneFromRoute('#/settings/collected'), 'collected');
  assert.equal(paneFromRoute('#/settings'), null, 'the page alone names no pane');
  assert.equal(paneFromRoute('#/settings/nope'), null, 'an unknown pane is not a place');
  assert.equal(paneFromRoute('#/settings/sync/extra'), null);

  assert.equal(routeForPane('sync'), '#/settings/sync');
  assert.equal(routeForPane('nope'), SETTINGS_ROUTE, 'an unknown pane falls back to the page');
  assert.equal(routeForPane(null), SETTINGS_ROUTE);
});
