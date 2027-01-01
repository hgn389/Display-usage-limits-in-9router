import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

test('native expiry storage checks CORS and dashboard auth, persists concurrent writes and clears dates', async () => {
  const upstream = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ requireLogin: req.headers.cookie !== 'login=disabled', authenticated: req.headers.cookie === 'session=test' }));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const data = await mkdtemp(path.join(os.tmpdir(), 'native-expiry-'));
  const origin = 'http://dashboard.test:9090';
  const usage = path.join(data, 'usage.sqlite');
  const db = new DatabaseSync(usage);
  db.exec(`CREATE TABLE providerConnections(id, provider);
    INSERT INTO providerConnections VALUES ('c1','codex'),('c2','codex');
    CREATE TABLE usageHistory(timestamp,provider,connectionId,promptTokens,completionTokens);
    INSERT INTO usageHistory VALUES
      ('2020-01-01T16:59:59.999Z','codex','c1',1,1),
      ('2020-01-01T17:00:00.000Z','codex','c1',100,3),
      ('2020-01-02T16:59:59.999Z','codex','c1',50,2),
      ('2020-01-02T17:00:00.000Z','codex','c1',10,4),
      ('2020-01-02T12:00:00.000Z','codex','c2',0,5),
      ('2020-01-02T12:00:00.000Z','other','c1',200,1)`);
  db.close();
  const child = spawn(process.execPath, ['expiry-server.mjs'], {
    cwd: new URL('.', import.meta.url), env: { ...process.env, ROUTER_USAGE_DB: usage, HOST: '127.0.0.1', PORT: '0', UPSTREAM: `http://127.0.0.1:${upstream.address().port}`, DASHBOARD_ORIGIN: origin, DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    const [output] = await once(child.stdout, 'data');
    const port = JSON.parse(String(output).match(/listening on (.*); dashboard/)[1]).port;
    const url = `http://127.0.0.1:${port}/__codex_addon/expiry`;
    const headers = { origin, cookie: 'session=test', 'content-type': 'application/json', 'x-codex-addon': '1' };
    const put = (value, extra = {}) => fetch(url, { method: 'PUT', headers: { ...headers, ...extra }, body: JSON.stringify(value) });
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type,x-codex-addon' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
    assert.equal((await fetch(url, { headers: { origin } })).status, 401);
    const versionUrl = url.replace('/expiry', '/version');
    const tokens = url.replace('/expiry', '/tokens?period=');
    for (const target of [tokens + 'all', url, url.replace('/expiry', '/updates')]) {
      assert.equal((await fetch(target, { headers: { ...headers, cookie: 'login=disabled' } })).status, 401);
    }
    assert.equal((await put({ id: '__proto__', expiry: 'test' })).status, 400);
    assert.equal((await fetch(tokens + 'all', { headers: { origin } })).status, 401);
    assert.equal((await fetch(tokens + 'custom&from=2020-02-30', { headers })).status, 400);
    const stats = async period => (await (await fetch(tokens + period, { headers })).json()).rows;
    assert.deepEqual(await stats('custom&from=2020-01-02'), [
      { connectionId: 'c1', input: 150, cached: null, output: 5 }, { connectionId: 'c2', input: 0, cached: null, output: 5 }
    ]);
    assert.equal((await stats('all'))[0].input, 161);
    assert.deepEqual(await stats('range&from=2020-01-02T00:00&to=2020-01-02T23:59'), await stats('custom&from=2020-01-02'));
    assert.equal((await stats('range&from=2020-01-03T00:00&to=2020-01-03T00:00'))[0].input, 10);
    for (const query of ['from=2020-02-30T00:00&to=2020-03-01T00:00', 'from=2020-01-02T24:00&to=2020-01-03T00:00', 'from=2020-01-03T00:00&to=2020-01-02T00:00', 'from=2099-01-01T00:00&to=2099-01-02T00:00', 'from=2020-01-02&to=2020-01-03']) {
      assert.equal((await fetch(tokens + 'range&' + query, { headers })).status, 400);
    }
    for (const time of ['', '24:00', '12:60', '03:00:30']) {
      assert.equal((await fetch(tokens + 'since&time=' + time, { headers })).status, 400);
    }
    const today = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    const start = Date.parse(`${today}T03:00:00+07:00`);
    const writer = new DatabaseSync(usage);
    writer.exec(`ALTER TABLE usageHistory ADD COLUMN tokens TEXT;
      UPDATE usageHistory SET tokens = json_object('cached_tokens', promptTokens / 2);`);
    const custom = () => stats('custom&from=2020-01-02');
    assert.deepEqual((await custom()).map(row => row.cached), [75, 0]);
    for (const invalid of [null, 'broken', '{}', '{"cached_tokens":51}', '{"cached_tokens":-1}', '{"cached_tokens":"2"}']) {
      writer.prepare('UPDATE usageHistory SET tokens=? WHERE promptTokens=50').run(invalid);
      assert.deepEqual((await custom())[0], { connectionId: 'c1', input: 150, cached: null, output: 5 });
    }
    const add = writer.prepare("INSERT INTO usageHistory VALUES (?, 'codex', 'c1', ?, 1, NULL)");
    add.run(new Date(start - 1).toISOString(), 11);
    add.run(new Date(start).toISOString(), 20);
    writer.close();
    assert.deepEqual(await stats('since&time=00:00'), await stats('today'));
    const since = await (await fetch(tokens + 'since&time=03:00', { headers })).json();
    if (Date.now() < start) assert.deepEqual(since, { rows: [], waiting: true });
    else assert.deepEqual(since.rows, [{ connectionId: 'c1', input: 20, cached: null, output: 1 }]);
    assert.equal((await fetch(versionUrl, { headers: { origin } })).status, 401);
    const metadata = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
    assert.equal((await (await fetch(versionUrl, { headers })).json()).version, metadata.version);
    const updatesUrl = url.replace('/expiry', '/updates');
    assert.equal((await fetch(updatesUrl, { method: 'POST', headers: { origin, cookie: 'session=test', 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(updatesUrl, { method: 'POST', headers, body: JSON.stringify({ version: '1.1.0', releaseId: 123 }) })).status, 409, 'direct service requires supervisor before installing');
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await put({ id: 'c1', expiry: '2026-12-31' }, { origin: 'http://attacker.test' })).status, 403);
    assert.equal((await put({ id: 'c1', expiry: '2026-12-31' }, { 'x-codex-addon': '' })).status, 403);
    for (const value of [null, [], { id: 'c1', expiry: 123 }, { id: 'c1', expiry: 'x'.repeat(501) }, { id: '../c1', expiry: '' }]) assert.equal((await put(value)).status, 400);
    assert.equal((await put({ id: 'c1', expiry: '2026-12-31', padding: 'x'.repeat(5000) })).status, 413);
    const writes = await Promise.all([put({ id: 'c1', expiry: '25/11/2026' }), put({ id: 'c2', expiry: 'Chờ admin gia hạn' })]);
    assert.deepEqual(writes.map(res => res.status), [200, 200]);
    const expected = { c1: '25/11/2026', c2: 'Chờ admin gia hạn' };
    assert.deepEqual(await (await fetch(url, { headers })).json(), expected);
    assert.deepEqual(JSON.parse(await readFile(path.join(data, 'package-expiry.json'), 'utf8')), expected);
    assert.equal((await put({ id: 'c1', expiry: '' })).status, 200);
    assert.deepEqual(await (await fetch(url, { headers })).json(), { c2: 'Chờ admin gia hạn' });
  } finally {
    child.kill(); await once(child, 'exit'); upstream.close(); await rm(data, { recursive: true, force: true });
  }
});
