import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { mergeAccountsForSave } from '../src/account-pairing.js';
import { providerOf } from '../src/provider.js';

// syncAccountsFromDisk pairs disk entries to running accounts with a greedy 1:1
// claimer, because identity alone is ambiguous: sameIdentity compares orgKey
// only when BOTH sides carry one, and falls back to comparing names when no
// accountUuid is present. The memConfig side must pair the same way — a
// first-match scan there writes a third-party-backend binding onto the wrong
// account, which the next TUI save then persists to disk.
//
// These build the ambiguous state by hand; real configs mostly avoid it.

// The manager receives org identity that memConfig may still lack — the sync
// backfills orgUuid/orgName onto the manager object only, so a memConfig entry
// can sit without an orgKey indefinitely.
function twoOrgsOneUuid() {
  const disk = [
    { name: 'user@example.com (Acme)', type: 'apikey', apiKey: 'k-acme', accountUuid: 'uuid-shared', orgUuid: 'org-acme' },
    { name: 'user@example.com (Globex)', type: 'apikey', apiKey: 'k-globex', accountUuid: 'uuid-shared', orgUuid: 'org-globex' },
  ];
  // memConfig's first entry predates org disambiguation: same accountUuid, no
  // orgUuid, so sameIdentity() says "same account" against BOTH disk entries.
  const mem = [
    { name: 'user@example.com (Acme)', type: 'apikey', apiKey: 'k-acme', accountUuid: 'uuid-shared' },
    { name: 'user@example.com (Globex)', type: 'apikey', apiKey: 'k-globex', accountUuid: 'uuid-shared', orgUuid: 'org-globex' },
  ];
  return { disk, mem };
}

// No accountUuid anywhere: sameIdentity falls back to name equality, so two
// same-named apikey entries are mutually ambiguous.
function twoApiKeysOneName() {
  const disk = [
    { name: 'shared-name', type: 'apikey', apiKey: 'k-first' },
    { name: 'shared-name', type: 'apikey', apiKey: 'k-second' },
  ];
  return { disk, mem: disk.map(a => ({ ...a })) };
}

test('a second disk entry sharing an accountUuid mirrors onto its own memConfig entry', async () => {
  const { disk, mem } = twoOrgsOneUuid();
  const am = new AccountManager(mem.map(a => ({ ...a })), 0.98);

  // The Globex account (second entry) gains a third-party backend on disk.
  disk[1].upstream = 'https://api.example.test/anthropic';
  disk[1].modelMap = { 'claude-sonnet-4-6': 'other-model' };

  await syncAccountsFromDisk({ accounts: disk }, { accounts: mem }, am);

  assert.equal(mem[1].upstream, 'https://api.example.test/anthropic', 'the edited entry must receive the binding');
  assert.equal(mem[0].upstream, undefined, 'the Acme entry must NOT receive another account\'s upstream');
  assert.equal(mem[0].modelMap, undefined, 'the Acme entry must NOT receive another account\'s modelMap');
  // The manager side pairs correctly today; assert it stays that way.
  assert.equal(am.accounts[1].upstream, 'https://api.example.test/anthropic');
  assert.equal(am.accounts[0].upstream, null);
});

test('two apikey accounts sharing a name each mirror onto their own memConfig entry', async () => {
  const { disk, mem } = twoApiKeysOneName();
  const am = new AccountManager(mem.map(a => ({ ...a })), 0.98);

  disk[1].upstream = 'https://api.example.test/anthropic';

  await syncAccountsFromDisk({ accounts: disk }, { accounts: mem }, am);

  assert.equal(mem[1].upstream, 'https://api.example.test/anthropic');
  assert.equal(mem[0].upstream, undefined, 'the first same-named entry must not absorb the second\'s upstream');
  assert.equal(am.accounts[1].upstream, 'https://api.example.test/anthropic');
  assert.equal(am.accounts[0].upstream, null);
});

// Pairing must not depend on positional alignment either: resolveAccounts drops
// credential-less entries at startup, so memConfig can hold entries the manager
// never received, shifting every later index.
test('pairing survives a memConfig entry the manager never received', async () => {
  const mem = [
    { name: 'tokenless@example.com', type: 'oauth' },
    { name: 'live@example.com', type: 'apikey', apiKey: 'k-live' },
  ];
  // The manager was built from the filtered list — the tokenless entry is absent.
  const am = new AccountManager([mem[1]].map(a => ({ ...a })), 0.98);
  const disk = mem.map(a => ({ ...a }));
  disk[1].upstream = 'https://api.example.test/anthropic';

  await syncAccountsFromDisk({ accounts: disk }, { accounts: mem }, am);

  assert.equal(mem[1].upstream, 'https://api.example.test/anthropic', 'the live account keeps its own binding');
  assert.equal(mem[0].upstream, undefined, 'the dropped entry must not absorb it');
});

// Two API keys of one name, each with its own id. Removing one must leave the
// running account the id and the key of the row the file still holds, whichever
// of the two goes.
function sameNameKeys() {
  return [
    { id: 'key-first', name: 'api-1', type: 'apikey', apiKey: 'sk-first-key' },
    { id: 'key-second', name: 'api-1', type: 'apikey', apiKey: 'sk-second-key' },
  ];
}

for (const [label, kept] of [['the first key is removed', 1], ['the second key is removed', 0]]) {
  test(`reload after ${label} leaves the running account with the id and key of the row left on disk`, async () => {
    const start = sameNameKeys();
    const am = new AccountManager(start.map(a => ({ ...a })), 0.98);
    const mem = { accounts: start.map(a => ({ ...a })) };
    const remaining = [start[kept]];
    await syncAccountsFromDisk({ accounts: remaining.map(a => ({ ...a })) }, mem, am);
    assert.deepEqual(am.accounts.map(a => [a.id, a.credential]), [[remaining[0].id, remaining[0].apiKey]]);
    assert.deepEqual(mem.accounts.map(a => a.id), [remaining[0].id]);
  });
}

test('a Claude API key row edited to a Codex key under the same id is not paired with the running Claude account', async () => {
  const claudeKey = { id: 'row-claude-key', name: 'key-row', type: 'apikey', apiKey: 'sk-claude-key' };
  const am = new AccountManager([{ ...claudeKey }], 0.98);
  const mem = { accounts: [{ ...claudeKey }] };
  const edited = { id: 'row-claude-key', name: 'key-row', type: 'apikey', provider: 'codex', apiKey: 'sk-codex-key' };
  await syncAccountsFromDisk({ accounts: [edited] }, mem, am);
  for (const acct of am.accounts) {
    if (acct.credential === 'sk-codex-key') assert.equal(providerOf(acct), 'codex');
  }
  assert.deepEqual(am.accounts.map(acct => [providerOf(acct), acct.credential]), [['codex', 'sk-codex-key']]);
  assert.deepEqual(mem.accounts.map(acct => [acct.provider, acct.apiKey]), [['codex', 'sk-codex-key']]);
});

// Two Claude sign-ins, each with its own account UUID and token.
function claudeLogin(uuid, expiresAt) {
  return { id: 'row-login', name: 'login@example.com', type: 'oauth', accountUuid: uuid, orgUuid: `org-${uuid}`, accessToken: `at-${uuid}`, refreshToken: `rt-${uuid}`, expiresAt };
}

test('a Claude sign-in row edited to another account under the same id does not keep the old account running with its token', async () => {
  const before = claudeLogin('uuid-a', 2_000_000_000_000);
  const am = new AccountManager([{ ...before }], 0.98);
  const mem = { accounts: [{ ...before }] };
  await syncAccountsFromDisk({ accounts: [claudeLogin('uuid-b', 1_900_000_000_000)] }, mem, am);
  assert.equal(am.accounts.some(acct => acct.refreshToken === 'rt-uuid-a'), false, 'the old login no longer runs');
  assert.deepEqual(am.accounts.map(acct => [acct.accountUuid, acct.refreshToken]), [['uuid-b', 'rt-uuid-b']]);
});

test('a row copied above the original with the same id and edited into another login does not pair the two logins', async () => {
  const original = claudeLogin('uuid-a', 2_000_000_000_000);
  const am = new AccountManager([{ ...original }], 0.98);
  const mem = { accounts: [{ ...original }] };
  const copy = claudeLogin('uuid-b', 2_000_000_000_000);
  await syncAccountsFromDisk({ accounts: [copy, { ...original }] }, mem, am);
  for (const acct of am.accounts) {
    if (acct.refreshToken === 'rt-uuid-a') assert.equal(acct.accountUuid, 'uuid-a');
    if (acct.refreshToken === 'rt-uuid-b') assert.equal(acct.accountUuid, 'uuid-b');
  }
  assert.deepEqual(am.accounts.map(acct => acct.accountUuid).sort(), ['uuid-a', 'uuid-b']);
});

test('a renamed API key keeps its new name in the running config, so the next save does not write the old one back', async () => {
  const start = { id: 'key-renamed', name: 'old-name', type: 'apikey', apiKey: 'sk-renamed-key' };
  const am = new AccountManager([{ ...start }], 0.98);
  const mem = { accounts: [{ ...start }] };
  const renamed = { ...start, name: 'new-name' };
  await syncAccountsFromDisk({ accounts: [renamed] }, mem, am);
  assert.equal(am.accounts[0].name, 'new-name');
  assert.deepEqual(mem.accounts.map(acct => acct.name), ['new-name']);
  assert.deepEqual(mergeAccountsForSave(mem.accounts, am.accounts, [renamed]).map(acct => acct.name), ['new-name']);
});
