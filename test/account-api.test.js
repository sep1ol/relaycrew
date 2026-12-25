import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { MemberLogins } from '../src/member-logins.js';
import { codeRace } from '../src/login-flow.js';
import { loadConfig, saveConfig, atomicConfigUpdate } from '../src/config.js';
import { setAccountDisabled } from '../src/config-ops.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';

async function fixture(t, teamMode = true) {
  const dir = await mkdtemp(join(tmpdir(), 'relaycrew-account-api-'));
  const previous = process.env.RELAYCREW_CONFIG;
  const path = process.env.RELAYCREW_CONFIG = join(dir, 'config.json');
  const config = {
    proxy: { teamMode, apiKey: 'admin-secret', clientKeys: [
      { name: 'alice', key: 'alice-key', accounts: [] },
      { name: 'bob', key: 'bob-key', accounts: '*' },
    ] }, accounts: [],
  };
  await writeFile(path, JSON.stringify(config));
  const start = async ({ signal, timeoutMs, loopback, listen }) => {
    assert.ok(loopback === false || listen === false);
    const race = codeRace({ signal, timeoutMs, parse: text => {
      if (text.startsWith('https:')) throw new Error('That is the sign-in link itself. Paste the code.');
      return text;
    } });
    const credentials = race.result.then(code => {
      if (code === 'fail') throw new Error('provider response with secret');
      return { email: `${code}@example.com`, accountId: code, userId: 'user', accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: Date.now() + 3600_000 };
    });
    return { url: 'https://claude.ai/oauth/authorize?fake=1', submit: race.submit, tokens: credentials, credentials };
  };
  const logins = new MemberLogins({ startClaude: start, startCodex: start });
  const manager = new AccountManager([]);
  let failReload = false;
  const server = createProxyServer(manager, config, { reload: async () => {
    if (failReload) throw new Error('reload failed');
    const disk = await loadConfig();
    await syncAccountsFromDisk(disk, config, manager);
    config.proxy = disk.proxy;
  },
  setAccountDisabled: async (account, disabled, spec) => {
    let result;
    await atomicConfigUpdate(disk => { result = setAccountDisabled(disk, account, disabled, spec); });
    return result;
  } }, null, null, null, { logins });
  t.after(async () => {
    for (const pending of logins.pending.values()) logins.drop(pending);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (previous === undefined) delete process.env.RELAYCREW_CONFIG; else process.env.RELAYCREW_CONFIG = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  async function request(route = '/relaycrew/accounts', key = 'alice-key', body, headers = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-api-key': key, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(3000),
    });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  }
  return { request, manager, path, failReload: () => { failReload = true; } };
}

test('members add, list, update and remove accounts through the real server gates', async t => {
  const f = await fixture(t);
  const login = await f.request('/teamclaude/accounts/login', 'alice-key', { provider: 'codex', sharing: 'pool' });
  assert.equal(login.status, 201);
  assert.equal(login.cache, 'no-store');
  assert.equal(login.body.login.paste, 'callback-url');
  const added = await f.request('/relaycrew/accounts/login/complete', 'alice-key', { id: login.body.login.id, code: 'alice' });
  assert.equal(added.status, 200);
  assert.equal(added.body.action, 'added');
  assert.equal(added.body.applied, true);
  const { id } = added.body.account;
  assert.deepEqual(added.body.account, { id, name: 'alice@example.com', provider: 'codex', owner: 'alice', sharing: 'pool', disabled: false });
  const listing = await f.request();
  assert.deepEqual(listing.body.accounts, [added.body.account]);
  assert.equal(JSON.stringify(listing).includes('secret'), false);
  assert.deepEqual((await f.request('/relaycrew/accounts', 'bob-key')).body.accounts, []);
  for (const other of [id, 'unknown']) {
    for (const action of ['update', 'remove']) {
      const response = await f.request(`/relaycrew/accounts/${action}`, 'bob-key', { id: other, ...(action === 'update' ? { disabled: true } : {}) });
      assert.equal(response.status, 403);
      assert.equal(response.body.error, 'That account is not yours.');
    }
  }
  const duplicate = await f.request('/relaycrew/accounts/login', 'bob-key', { provider: 'codex', sharing: 'private' });
  const before = await readFile(f.path, 'utf8');
  const conflict = await f.request('/relaycrew/accounts/login/complete', 'bob-key', { id: duplicate.body.login.id, code: 'alice' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, 'This provider account is already in the gateway.');
  assert.equal(await readFile(f.path, 'utf8'), before);
  const stale = await loadConfig();
  const revision = (await f.request('/relaycrew/team', 'admin-secret')).body.revision;
  const update = await f.request('/relaycrew/accounts/update', 'alice-key', { id, sharing: 'private', disabled: true });
  assert.equal(update.body.account.disabled, true);
  assert.deepEqual(f.manager.accounts[0].owner, { name: 'alice', sharing: 'private' });
  assert.equal(f.manager.accounts[0].disabled, true);
  const team = (await f.request('/relaycrew/team', 'admin-secret')).body;
  assert.notEqual(team.revision, revision);
  assert.equal(team.accounts[0].sharing, 'private');
  await saveConfig(stale);
  assert.deepEqual((await loadConfig()).accounts[0].owner, { name: 'alice', sharing: 'private' });
  const removed = await f.request('/relaycrew/accounts/remove', 'alice-key', { id });
  assert.equal(removed.body.removed, id);
  assert.equal(f.manager.accounts.length, 0);
  assert.deepEqual((await f.request()).body.accounts, []);
});

async function addMemberAccount(f, key, code, sharing) {
  const login = await f.request('/relaycrew/accounts/login', key, { provider: 'codex', sharing });
  const added = await f.request('/relaycrew/accounts/login/complete', key, { id: login.body.login.id, code });
  assert.equal(added.status, 200);
  return added.body.account.id;
}

async function seedOperatorAccount(f) {
  const disk = await loadConfig();
  disk.accounts.push({ id: 'operator', name: 'operator-key', type: 'apikey', apiKey: 'sk-operator-secret' });
  await saveConfig(disk);
  assert.equal((await f.request('/relaycrew/reload', 'admin-secret', {})).status, 200);
}

test('an administrator removes any account, a member only its own, and no answer carries a secret', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  const bob = await addMemberAccount(f, 'bob-key', 'bob', 'private');
  await seedOperatorAccount(f);
  assert.equal(f.manager.accounts.length, 3);
  const refusal = await f.request('/relaycrew/accounts/remove', 'bob-key', { id: alice });
  assert.equal(refusal.status, 403);
  assert.deepEqual(refusal.body, { ok: false, error: 'That account is not yours.' });
  const unknown = await f.request('/relaycrew/accounts/remove', 'bob-key', { id: 'unknown' });
  const operator = await f.request('/relaycrew/accounts/remove', 'bob-key', { id: 'operator' });
  assert.deepEqual([unknown.status, unknown.body], [refusal.status, refusal.body]);
  assert.deepEqual([operator.status, operator.body], [refusal.status, refusal.body]);
  const ownedByOther = await f.request('/relaycrew/accounts/remove', 'admin-secret', { id: bob });
  assert.equal(ownedByOther.status, 200);
  assert.deepEqual([ownedByOther.body.removed, ownedByOther.body.applied], [bob, true]);
  const unowned = await f.request('/relaycrew/accounts/remove', 'admin-secret', { id: 'operator' });
  assert.equal(unowned.status, 200);
  assert.deepEqual([unowned.body.removed, unowned.body.applied], ['operator', true]);
  const own = await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice });
  assert.equal(own.status, 200);
  assert.equal(own.body.removed, alice);
  assert.deepEqual((await f.request('/relaycrew/accounts', 'admin-secret')).body.accounts, []);
  assert.deepEqual((await loadConfig()).accounts, []);
  assert.equal(f.manager.accounts.length, 0);
  for (const response of [refusal, unknown, operator, ownedByOther, unowned, own]) assert.equal(JSON.stringify(response.body).includes('secret'), false);
});

test('account HTTP validation, CSRF, pending-login errors and non-team boundaries', async t => {
  const f = await fixture(t);
  for (const route of ['/relaycrew/accounts/login', '/teamrouter/accounts/login', '/%74eamclaude/accounts/login', '/relaycrew/%61ccounts/login']) {
    const refused = await f.request(route, 'alice-key', { provider: 'claude', sharing: 'private' }, { origin: 'https://other.invalid' });
    assert.equal(refused.status, 403);
    assert.equal(refused.cache, 'no-store');
  }
  for (const body of [[], { provider: 'xai', sharing: 'pool' }, { provider: 'claude', sharing: 'public' }, { provider: 'claude', sharing: 'pool', owner: 'bob' }, { provider: 'claude', sharing: 'x'.repeat(65536) }]) {
    assert.equal((await f.request('/relaycrew/accounts/login', 'alice-key', body)).status, 400);
  }
  const started = await f.request('/relaycrew/accounts/login', 'alice-key', { provider: 'claude', sharing: 'private' });
  const id = started.body.login.id;
  assert.equal((await f.request('/relaycrew/accounts/login/complete', 'bob-key', { id, code: 'fail' })).status, 404);
  assert.equal((await f.request('/relaycrew/accounts/login/complete', 'alice-key', { id, code: started.body.login.url })).status, 400);
  const failed = await f.request('/relaycrew/accounts/login/complete', 'alice-key', { id, code: 'fail' });
  assert.equal(failed.status, 502);
  assert.equal(JSON.stringify(failed).includes('secret'), false);
  assert.equal((await f.request('/relaycrew/accounts/login/complete', 'alice-key', { id, code: 'fail' })).status, 404);
  const cancelled = await f.request('/relaycrew/accounts/login', 'alice-key', { provider: 'codex', sharing: 'private' });
  assert.equal((await f.request('/relaycrew/accounts/login/cancel', 'alice-key', { id: cancelled.body.login.id })).status, 200);
  const admin = await f.request('/relaycrew/accounts/login', 'admin-secret', { provider: 'codex' });
  const operator = await f.request('/relaycrew/accounts/login/complete', 'admin-secret', { id: admin.body.login.id, code: 'operator' });
  assert.equal(operator.body.account.owner, null);
  assert.equal(operator.body.account.sharing, 'operator');
  assert.equal((await f.request('/relaycrew/accounts/update', 'admin-secret', { id: operator.body.account.id, sharing: 'pool' })).status, 400);
  f.failReload();
  const saved = await f.request('/relaycrew/accounts/update', 'admin-secret', { id: operator.body.account.id, disabled: true });
  assert.equal(saved.body.applied, false);
  assert.ok(saved.body.warning);
  assert.equal((await loadConfig()).accounts[0].disabled, true);
});

test('account routes return 404 outside team mode', async t => {
  const f = await fixture(t, false);
  assert.equal((await f.request('/relaycrew/accounts', 'admin-secret')).status, 404);
  assert.equal((await f.request('/relaycrew/accounts/login', 'admin-secret', { provider: 'claude', sharing: 'pool' })).status, 404);
});

test('a member cannot remove an account an administrator disabled, while the administrator and the member who disabled their own account still can', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  const own = await addMemberAccount(f, 'alice-key', 'alice-second', 'private');
  assert.equal((await f.request('/relaycrew/accounts/update', 'admin-secret', { id: alice, disabled: true })).status, 200);
  assert.equal((await f.request('/relaycrew/accounts/update', 'alice-key', { id: own, disabled: true })).status, 200);
  const refused = await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice });
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.body, { ok: false, error: 'An administrator disabled this account.' });
  const row = (await loadConfig()).accounts.find(account => account.id === alice);
  assert.deepEqual([row.disabled, row.disabledBy], [true, 'admin']);
  assert.equal(f.manager.accounts.length, 2);
  const selfDisabled = await f.request('/relaycrew/accounts/remove', 'alice-key', { id: own });
  assert.equal(selfDisabled.status, 200);
  assert.equal(selfDisabled.body.removed, own);
  const byAdmin = await f.request('/relaycrew/accounts/remove', 'admin-secret', { id: alice });
  assert.equal(byAdmin.status, 200);
  assert.equal(byAdmin.body.removed, alice);
  assert.deepEqual((await loadConfig()).accounts, []);
});

test('a new sign-in to an account an administrator disabled keeps it disabled and still refuses its removal to the owner', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  assert.equal((await f.request('/relaycrew/accounts/update', 'admin-secret', { id: alice, disabled: true })).status, 200);
  const login = await f.request('/relaycrew/accounts/login', 'alice-key', { provider: 'codex', sharing: 'pool' });
  const again = await f.request('/relaycrew/accounts/login/complete', 'alice-key', { id: login.body.login.id, code: 'alice' });
  assert.equal(again.status, 200);
  assert.equal(again.body.action, 'updated');
  const row = (await loadConfig()).accounts.find(account => account.id === alice);
  assert.deepEqual([row.disabled, row.disabledBy, row.owner?.name], [true, 'admin', 'alice']);
  assert.equal(f.manager.accounts.find(account => account.id === alice)?.disabled, true);
  const refused = await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice });
  assert.equal(refused.status, 403);
  assert.deepEqual([(await loadConfig()).accounts.length, f.manager.accounts.length], [1, 1]);
});

test('an administrator disable and enable leave the owned row with the right mark on disk and in the running gateway, through either the page or the control route', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  const onDisk = async () => { const row = (await loadConfig()).accounts.find(account => account.id === alice); return [row.disabled, row.disabledBy]; };
  const running = () => f.manager.accounts.find(account => account.id === alice)?.disabledBy;
  assert.equal((await f.request('/relaycrew/accounts/update', 'admin-secret', { id: alice, disabled: true })).status, 200);
  assert.deepEqual([await onDisk(), running()], [[true, 'admin'], 'admin']);
  assert.equal((await f.request('/relaycrew/disable', 'admin-secret', { account: 'alice@example.com', disabled: false })).status, 200);
  assert.deepEqual([await onDisk(), running()], [[undefined, undefined], undefined]);
  assert.equal((await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice })).status, 200);
});

test('an administrator disable through the control route cannot be enabled or removed by the member, and the mark survives a reload', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  assert.equal((await f.request('/relaycrew/disable', 'admin-secret', { account: 'alice@example.com', disabled: true })).status, 200);
  assert.equal((await f.request('/relaycrew/accounts/update', 'alice-key', { id: alice, disabled: false })).status, 403);
  assert.equal((await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice })).status, 403);
  assert.equal((await f.request('/relaycrew/reload', 'admin-secret', {})).status, 200);
  const row = (await loadConfig()).accounts.find(account => account.id === alice);
  assert.deepEqual([row.disabled, row.disabledBy], [true, 'admin']);
  assert.equal(f.manager.accounts.find(account => account.id === alice)?.disabledBy, 'admin');
});

test('a member removes a row whose administrator mark is left over while the row is not disabled', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  const disk = await loadConfig();
  disk.accounts.find(account => account.id === alice).disabledBy = 'admin';
  await writeFile(f.path, JSON.stringify(disk));
  assert.equal((await f.request('/relaycrew/reload', 'admin-secret', {})).status, 200);
  assert.equal((await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice })).status, 200);
});

test('a member disables, enables and removes an enabled account whose administrator mark was left over, with 200 on each', async t => {
  const f = await fixture(t);
  const alice = await addMemberAccount(f, 'alice-key', 'alice', 'pool');
  const disk = await loadConfig();
  disk.accounts.find(account => account.id === alice).disabledBy = 'admin';
  await writeFile(f.path, JSON.stringify(disk));
  assert.equal((await f.request('/relaycrew/reload', 'admin-secret', {})).status, 200);
  assert.equal((await f.request('/relaycrew/accounts/update', 'alice-key', { id: alice, disabled: true })).status, 200);
  assert.equal((await f.request('/relaycrew/accounts/update', 'alice-key', { id: alice, disabled: false })).status, 200);
  assert.equal((await f.request('/relaycrew/accounts/remove', 'alice-key', { id: alice })).status, 200);
});
