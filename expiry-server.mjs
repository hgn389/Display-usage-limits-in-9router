import http from 'node:http';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { validDate } from './validation.mjs';
import { fileURLToPath } from 'node:url';
import { checkUpdate, installUpdate } from './updater.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const upstream = new URL(process.env.UPSTREAM || 'http://127.0.0.1:9090');
const dashboardOrigin = new URL(process.env.DASHBOARD_ORIGIN || 'http://127.0.0.1:9090').origin;
if (upstream.protocol !== 'http:' || upstream.username || upstream.password) throw new Error('UPSTREAM must use trusted local HTTP without credentials');
if (!/^https?:\/\//.test(dashboardOrigin)) throw new Error('DASHBOARD_ORIGIN must be an HTTP(S) origin');
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const dataFile = path.join(dataDir, 'package-expiry.json');
const validId = value => typeof value === 'string' && /^[\w-]{1,128}$/.test(value) && !Object.hasOwn(Object.prototype, value);
const validNote = value => typeof value === 'string' && value.length <= 500;
let pending = Promise.resolve();
let updateBusy = false;
let releaseCache = null, releaseCacheAt = 0;
const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;

const usageDb = process.env.ROUTER_USAGE_DB || path.join(homedir(), '.9router/db/data.sqlite');
const day = 86400000;
async function tokenTotals(params, json) {
  const period = params.get('period');
  const now = Date.now();
  const today = new Date(now + 7 * 3600000).toISOString().slice(0, 10);
  const midnight = date => Date.parse(`${date}T00:00:00+07:00`);
  let start = 0, end = now + 1;
  if (period === 'range') {
    const from = params.get('from'), to = params.get('to');
    const valid = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) && validDate(value.slice(0, 10));
    if (!valid(from) || !valid(to) || from > to) return json(400, { error: 'Invalid date/time range' });
    start = Date.parse(`${from}:00+07:00`);
    if (start > now || Date.parse(`${to}:00+07:00`) > now) return json(400, { error: 'Future date/time not allowed' });
    end = Math.min(end, Date.parse(`${to}:00+07:00`) + 60000);
  } else if (period === 'today' || period === 'week') {
    start = midnight(today) - (period === 'week' ? 6 * day : 0);
  } else if (period === 'since') {
    const time = params.get('time');
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return json(400, { error: 'Invalid start time' });
    start = Date.parse(`${today}T${time}:00+07:00`);
    if (start > now) return json(200, { rows: [], waiting: true });
  } else if (period === 'custom') {
    const from = params.get('from'), to = params.get('to') || from;
    if (!from || !validDate(from) || !validDate(to) || from > to || to > today) return json(400, { error: 'Invalid date range' });
    start = midnight(from);
    end = Math.min(end, midnight(to) + day);
  } else if (period !== 'all') return json(400, { error: 'Invalid period' });
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(usageDb, { readOnly: true });
    // Older schemas can still provide IN and OUT without a tokens JSON column.
    const hasTokens = db.prepare("SELECT 1 FROM pragma_table_info('usageHistory') WHERE name = 'tokens'").get();
    const cache = hasTokens ? `CASE WHEN json_valid(tokens) THEN
      CASE WHEN json_type(tokens, '$.cached_tokens') = 'integer'
        AND json_extract(tokens, '$.cached_tokens') BETWEEN 0 AND promptTokens
        THEN json_extract(tokens, '$.cached_tokens') END END` : 'NULL';
    // Never subtract a partial cache sum from the full input total.
    const rows = db.prepare(`WITH usage AS (
      SELECT connectionId, promptTokens, completionTokens, ${cache} AS cached
      FROM usageHistory WHERE provider = 'codex' AND timestamp >= ? AND timestamp < ?
      AND connectionId IN (SELECT id FROM providerConnections WHERE provider = 'codex')
      ) SELECT connectionId, SUM(promptTokens) AS input, SUM(completionTokens) AS output,
        CASE WHEN COUNT(cached) = COUNT(*) THEN SUM(cached) END AS cached
      FROM usage
      GROUP BY connectionId`).all(new Date(start).toISOString(), new Date(end).toISOString());
    return json(200, { rows });
  } catch { return json(503, { error: 'Token history unavailable' }); }
  finally { db?.close(); }
}

async function load() {
  let data;
  try { data = JSON.parse(await readFile(dataFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return Object.create(null); throw error; }
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.entries(data).some(([id, note]) => !validId(id) || !validNote(note))) throw new Error('Invalid stored expiry data');
  return Object.assign(Object.create(null), data);
}

const server = http.createServer(async (req, res) => {
  const json = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  try {
    if (req.headers.origin !== dashboardOrigin) return json(403, { error: 'Dashboard origin required' });
    res.setHeader('access-control-allow-origin', dashboardOrigin);
    res.setHeader('access-control-allow-credentials', 'true');
    res.setHeader('vary', 'Origin');
    const tokens = req.url.split('?')[0] === '/__codex_addon/tokens';
    if (!tokens && !['/__codex_addon/expiry', '/__codex_addon/updates', '/__codex_addon/version'].includes(req.url)) return json(404, { error: 'Not found' });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-methods': 'GET, PUT, POST', 'access-control-allow-headers': 'content-type, x-codex-addon', 'access-control-max-age': '600' });
      return res.end();
    }
    const updateRoute = req.url === '/__codex_addon/updates';
    const allowed = tokens || req.url === '/__codex_addon/version' ? ['GET'] : updateRoute ? ['GET', 'POST'] : ['GET', 'PUT'];
    if (!allowed.includes(req.method)) return json(405, { error: 'Method not allowed' });
    const auth = await fetch(new URL('/api/auth/status', upstream), {
      headers: { cookie: req.headers.cookie || '' }, redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!auth.ok) return json(401, { error: 'Dashboard login required' });
    const status = await auth.json();
    if (status.authenticated !== true) return json(401, { error: 'Dashboard login required' });
    if (tokens) return await tokenTotals(new URL(req.url, dashboardOrigin).searchParams, json);
    if (req.url === '/__codex_addon/version') return json(200, { version, updating: updateBusy });
    if (updateRoute && req.method === 'GET') {
      if (!releaseCache || Date.now() - releaseCacheAt >= 60000) {
        try { releaseCache = await checkUpdate(); releaseCacheAt = Date.now(); }
        catch { return json(502, { error: 'Cannot check GitHub releases. Try again later.' }); }
      }
      const { url, digest, ...result } = releaseCache;
      return json(200, { ...result, installEnabled: process.env.ADDON_UPDATE_RESTART === '1' });
    }
    if (req.method === 'GET') return json(200, await load());
    if (req.headers['x-codex-addon'] !== '1') return json(403, { error: 'Addon header required' });
    if (updateBusy) return json(409, { error: 'Addon update in progress. Retry after it completes.' });
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4096) return json(413, { error: 'Payload too large' });
      chunks.push(chunk);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return json(400, { error: 'Invalid JSON' }); }
    if (updateRoute) {
      if (process.env.ADDON_UPDATE_RESTART !== '1') return json(409, { error: 'Start the addon with node service.mjs before installing updates.' });
      if (!value || typeof value.version !== 'string' || !Number.isSafeInteger(value.releaseId)) return json(400, { error: 'Invalid release selection' });
      // Claim the lock after body parsing, then drain previously accepted note writes.
      if (updateBusy) return json(409, { error: 'Addon update already in progress' });
      updateBusy = true;
      try {
        await pending;
        const result = await installUpdate(value);
        res.once('finish', () => {
          server.close(() => process.exit(75));
          setTimeout(() => process.exit(75), 3000).unref();
        });
        return json(200, { ok: true, version: result.version, restarting: true });
      } catch (error) {
        updateBusy = false;
        const message = error.message.startsWith('Local source changes') ? error.message : 'Update failed; addon source was preserved or restored. Check the release and retry.';
        return json(409, { error: message });
      }
    }
    if (updateBusy) return json(409, { error: 'Addon update in progress' });
    if (!value || typeof value !== 'object' || !validId(value.id) || !validNote(value.expiry)) return json(400, { error: 'Invalid connection ID or note' });
    const operation = pending.then(async () => {
      const data = await load();
      if (value.expiry) data[value.id] = value.expiry;
      else delete data[value.id];
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const temporary = `${dataFile}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temporary, dataFile);
    });
    pending = operation.catch(() => {});
    await operation;
    json(200, { ok: true });
  } catch { if (!res.headersSent) json(502, { error: 'Expiry storage or dashboard authentication unavailable' }); else res.destroy(); }
});
server.requestTimeout = 30000;
server.listen(Number(process.env.PORT || 9092), process.env.HOST || '127.0.0.1', () => {
  console.log(`Expiry storage listening on ${JSON.stringify(server.address())}; dashboard ${dashboardOrigin}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close());
