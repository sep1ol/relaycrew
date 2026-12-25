import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `relaycrew disable` and `relaycrew enable` as subprocesses against a
// throwaway RELAYCREW_CONFIG. The port is one nothing listens on, so the
// running-server notification is a no-op and the file is what is tested.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function writeConfig(accounts) {
  const dir = await mkdtemp(join(tmpdir(), 'relaycrew-disable-mark-'));
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ proxy: { port: 3, apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com', upstreamProxy: false, accounts, routes: [] }));
  return path;
}

function runCli(configPath, cliArgs) {
  const child = spawn(process.execPath, [cliPath, ...cliArgs], { env: { ...process.env, RELAYCREW_CONFIG: configPath }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', c => { stderr += c; });
  child.stdout.resume();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 60_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

const rows = async path => JSON.parse(await readFile(path, 'utf8')).accounts;

test('relaycrew disable marks an owned account and enable clears the mark', async () => {
  const path = await writeConfig([
    { id: 'owned', name: 'owned@example.com', type: 'apikey', apiKey: 'k1', owner: { name: 'bob', sharing: 'pool' } },
  ]);
  assert.equal((await runCli(path, ['disable', 'owned@example.com'])).code, 0);
  assert.deepEqual([(await rows(path))[0].disabled, (await rows(path))[0].disabledBy], [true, 'admin']);
  assert.equal((await runCli(path, ['enable', 'owned@example.com'])).code, 0);
  const after = (await rows(path))[0];
  assert.equal(after.disabled, undefined);
  assert.equal('disabledBy' in after, false);
});

test('relaycrew disable puts no mark on an operator account, and a leftover mark is cleared by enable', async () => {
  const path = await writeConfig([
    { id: 'operator', name: 'operator@example.com', type: 'apikey', apiKey: 'k2' },
    { id: 'owned', name: 'owned@example.com', type: 'apikey', apiKey: 'k3', owner: { name: 'bob', sharing: 'pool' }, disabled: false, disabledBy: 'admin' },
  ]);
  assert.equal((await runCli(path, ['disable', 'operator@example.com'])).code, 0);
  assert.deepEqual([(await rows(path))[0].disabled, 'disabledBy' in (await rows(path))[0]], [true, false]);
  assert.equal((await runCli(path, ['enable', 'owned@example.com'])).code, 0);
  assert.equal('disabledBy' in (await rows(path))[1], false);
});
