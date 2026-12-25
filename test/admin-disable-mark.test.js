import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAccountAction } from '../src/owned-accounts.js';
import { setAccountDisabled } from '../src/config-ops.js';

const admin = { kind: 'admin' };
const alice = { kind: 'member', name: 'alice' };

function fleet() {
  return { accounts: [
    { id: 'owned', name: 'Owned', provider: 'codex', owner: { name: 'alice', sharing: 'pool' }, accountId: 'acct-owned' },
    { id: 'operator', name: 'Operator', type: 'apikey', apiKey: 'sk-operator' },
  ] };
}

test('the config path marks an owned account when an administrator disables it, and clears the mark on enable', () => {
  const config = fleet();
  setAccountDisabled(config, 'Owned', true);
  assert.deepEqual([config.accounts[0].disabled, config.accounts[0].disabledBy], [true, 'admin']);
  setAccountDisabled(config, 'Owned', false);
  assert.deepEqual([config.accounts[0].disabled, config.accounts[0].disabledBy], [undefined, undefined]);
});

test('the config path puts no mark on an operator account the administrator disables', () => {
  const config = fleet();
  setAccountDisabled(config, 'Operator', true);
  assert.deepEqual([config.accounts[1].disabled, config.accounts[1].disabledBy], [true, undefined]);
});

test('the page path marks an owned account when an administrator disables it, and clears the mark on enable', () => {
  const config = fleet();
  applyAccountAction(config, admin, { action: 'update', id: 'owned', disabled: true });
  assert.equal(config.accounts[0].disabledBy, 'admin');
  applyAccountAction(config, admin, { action: 'update', id: 'owned', disabled: false });
  assert.deepEqual([config.accounts[0].disabled, config.accounts[0].disabledBy], [undefined, undefined]);
});

test('a member disabling their own account sets no mark', () => {
  const config = fleet();
  applyAccountAction(config, alice, { action: 'update', id: 'owned', disabled: true });
  assert.equal(config.accounts[0].disabledBy, undefined);
});

test('a member disable leaves the mark of a row an administrator disabled', () => {
  const config = fleet();
  config.accounts[0].disabled = true;
  config.accounts[0].disabledBy = 'admin';
  applyAccountAction(config, alice, { action: 'update', id: 'owned', disabled: true });
  assert.deepEqual([config.accounts[0].disabled, config.accounts[0].disabledBy], [true, 'admin']);
});

test('a member disable clears a leftover mark on an enabled row, so the member can enable and remove the account', () => {
  const config = fleet();
  config.accounts[0].disabledBy = 'admin';
  applyAccountAction(config, alice, { action: 'update', id: 'owned', disabled: true });
  assert.equal(config.accounts[0].disabledBy, undefined);
  applyAccountAction(config, alice, { action: 'update', id: 'owned', disabled: false });
  assert.deepEqual(applyAccountAction(config, alice, { action: 'remove', id: 'owned' }), { removed: 'owned' });
});

test('a member may remove a row whose mark is left over while the row is not disabled', () => {
  const config = fleet();
  config.accounts[0].disabledBy = 'admin';
  assert.deepEqual(applyAccountAction(config, alice, { action: 'remove', id: 'owned' }), { removed: 'owned' });
});

test('a member may not remove a row an administrator disabled', () => {
  const config = fleet();
  config.accounts[0].disabled = true;
  config.accounts[0].disabledBy = 'admin';
  assert.throws(() => applyAccountAction(config, alice, { action: 'remove', id: 'owned' }), { status: 403, message: 'An administrator disabled this account.' });
  assert.equal(config.accounts.length, 2);
});
