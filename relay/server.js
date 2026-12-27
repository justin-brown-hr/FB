#!/usr/bin/env node
// Bid Assistant relay: lets B2 (your PC) talk to B1 (Chrome on the VPS) over HTTP.
// No dependencies. Easiest: sudo bash setup.sh   (or: node server.js — token is created in token.txt)
//
// Protocol (all requests need "Authorization: Bearer <token>", JSON bodies):
//   B2  POST /api/jobs                {text}            -> {id}
//   B2  GET  /api/jobs/:id?since=N    (long-poll 25 s)  -> {id, state, status, bid, error, version}
//   B2  POST /api/jobs                {text, ai}       ai = 'b1' (Claude, default) or 'b3' (ChatGPT)
//   B1/B3 GET /api/next?ai=b1|b3      (long-poll 25 s)  -> {id, text}   or 204 when nothing to do (no ai = b1)
//   B1  POST /api/jobs/:id/status     {status}
//   B1  POST /api/jobs/:id/result     {bid} | {error}
//   B2  POST /api/jobs/:id/cancel     (B2 stopped waiting; a queued job is dropped)
//   any GET  /api/health?ai=b1|b3                       -> {ok, online, lastSeenSec, b1Online, queued}
// state: queued -> working -> done | error

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const WAIT_MS = 25000;            // long-poll length
const PICKUP_TIMEOUT_MS = Number(process.env.PICKUP_MS) || 90000;  // B1 counts as offline after this long without contact (and not busy)
const QUEUE_TIMEOUT_MS = 15 * 60000; // a job may wait this long behind other jobs
const WORK_TIMEOUT_MS = 10 * 60000;
const KEEP_MS = 30 * 60000;

let TOKEN = process.env.RELAY_TOKEN;
if (!TOKEN) {
  const f = path.join(__dirname, process.env.TOKEN_FILE || 'token.txt'); // relay 2, 3, …: token2.txt, token3.txt
  if (fs.existsSync(f)) TOKEN = fs.readFileSync(f, 'utf8').trim();
  else { TOKEN = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(f, TOKEN + '\n', { mode: 0o600 }); }
}

// Each job is for one AI worker: B1 (Claude) or B3 (ChatGPT). Each worker only gets its own jobs.
const AI_NAME = { b1: 'B1', b3: 'B3' };
const aiOf = (v) => (v === 'b3' ? 'b3' : 'b1');
const busyStatus = (ai) => `Waiting for ${AI_NAME[ai]} (busy with another bid)…`;
const waitStatus = (ai) => `Waiting for ${AI_NAME[ai]} on the VPS…`;
const jobs = new Map();     // id -> job
const queue = [];           // ids waiting for a worker
const jobWaiters = new Map(); // id -> Set(fn)
const workerWaiters = new Set(); // { ai, fn }
const lastSeen = { b1: 0, b3: 0 };

const now = () => Date.now();
const view = (j) => ({ id: j.id, state: j.state, status: j.status, bid: j.bid, error: j.error, version: j.version });

function touch(j) {
  j.version++;
  j.updated = now();
  const ws = jobWaiters.get(j.id);
  if (ws) { jobWaiters.delete(j.id); ws.forEach((fn) => fn()); }
}

function fail(j, error) {
  if (j.state === 'done' || j.state === 'error') return;
  j.state = 'error'; j.error = error;
  const i = queue.indexOf(j.id); if (i >= 0) queue.splice(i, 1);
  touch(j);
}

function nextJob(ai) {
  for (let i = 0; i < queue.length; i++) {
    const j = jobs.get(queue[i]);
    if (!j || j.state !== 'queued') { queue.splice(i, 1); i--; continue; }
    if (j.ai !== ai) continue;
    queue.splice(i, 1);
    j.state = 'working'; j.status = `${AI_NAME[ai]} picked up the job`; j.picked = now(); touch(j);
    return j;
  }
  return null;
}

setInterval(() => {
  const t = now();
  for (const j of jobs.values()) {
    if (j.state === 'queued') {
      // a worker handles one bid at a time: while it is busy, its queued jobs wait (it doesn't poll then).
      const W = AI_NAME[j.ai];
      const busy = [...jobs.values()].some((x) => x.state === 'working' && x.ai === j.ai);
      const silent = t - Math.max(j.created, lastSeen[j.ai]) > PICKUP_TIMEOUT_MS;
      if (!busy && silent) fail(j, `${W} did not pick up the job. Is Chrome with ${W} running on the VPS, with the pairing code saved in the ${W} popup?`);
      else if (t - j.created > QUEUE_TIMEOUT_MS) fail(j, 'The job waited too long behind other bids.');
      else if (busy && j.status !== busyStatus(j.ai)) { j.status = busyStatus(j.ai); touch(j); }
      else if (!busy && j.status === busyStatus(j.ai)) { j.status = waitStatus(j.ai); touch(j); }
    }
    if (j.state === 'working' && t - j.picked > WORK_TIMEOUT_MS) fail(j, `${AI_NAME[j.ai]} took too long to answer.`);
    if (t - j.updated > KEEP_MS) jobs.delete(j.id);
  }
}, 5000);

function send(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 2e6) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function authorized(req) {
  const h = req.headers.authorization || '';
  const got = Buffer.from(h.replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204);
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '');
  if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
  if (!authorized(req)) return send(res, 401, { error: 'Wrong relay token' });

  try {
    if (req.method === 'GET' && p === '/api/health') {
      const ai = aiOf(url.searchParams.get('ai'));
      const age = (w) => (lastSeen[w] ? Math.round((now() - lastSeen[w]) / 1000) : null);
      const on = (w) => age(w) !== null && age(w) < 70;
      return send(res, 200, { ok: true, ai, online: on(ai), lastSeenSec: age(ai), b1Online: on('b1'), b3Online: on('b3'), queued: queue.length });
    }

    if (req.method === 'POST' && p === '/api/jobs') {
      const { text, ai: aiRaw } = await readBody(req);
      if (!text || typeof text !== 'string') return send(res, 400, { error: 'text required' });
      const ai = aiOf(aiRaw);
      const busyNow = [...jobs.values()].some((x) => x.state === 'working' && x.ai === ai);
      const j = { id: crypto.randomBytes(16).toString('hex'), text, ai, state: 'queued', status: busyNow ? busyStatus(ai) : waitStatus(ai), bid: null, error: null, version: 1, created: now(), updated: now() };
      jobs.set(j.id, j);
      queue.push(j.id);
      const w = [...workerWaiters].find((x) => x.ai === ai);
      if (w) w.fn();
      return send(res, 200, { id: j.id });
    }

    let m;
    if (req.method === 'GET' && (m = p.match(/^\/api\/jobs\/([\w-]+)$/))) {
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: 'job not found (expired?)' });
      const since = Number(url.searchParams.get('since')) || 0;
      if (j.version > since) return send(res, 200, view(j));
      let done = false;
      const fn = () => { if (!done) { done = true; clearTimeout(t); send(res, 200, view(j)); } };
      const t = setTimeout(() => { done = true; (jobWaiters.get(j.id) || new Set()).delete(fn); send(res, 200, view(j)); }, WAIT_MS);
      if (!jobWaiters.has(j.id)) jobWaiters.set(j.id, new Set());
      jobWaiters.get(j.id).add(fn);
      req.on('close', () => { done = true; clearTimeout(t); (jobWaiters.get(j.id) || new Set()).delete(fn); });
      return;
    }

    if (req.method === 'GET' && p === '/api/next') {
      const ai = aiOf(url.searchParams.get('ai'));
      lastSeen[ai] = now();
      const j = nextJob(ai);
      if (j) return send(res, 200, { id: j.id, text: j.text });
      let done = false;
      const w = { ai, fn: () => {
        if (done) return;
        const job = nextJob(ai);
        if (!job) return;
        done = true; clearTimeout(t); workerWaiters.delete(w); lastSeen[ai] = now();
        send(res, 200, { id: job.id, text: job.text });
      } };
      const t = setTimeout(() => { done = true; workerWaiters.delete(w); lastSeen[ai] = now(); send(res, 204); }, WAIT_MS);
      workerWaiters.add(w);
      req.on('close', () => { if (!done) { done = true; clearTimeout(t); workerWaiters.delete(w); } });
      return;
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([\w-]+)\/cancel$/))) {
      const j = jobs.get(m[1]);
      if (j && j.state === 'queued') fail(j, 'Canceled.');   // never handed to B1
      else if (j && j.state === 'working') j.canceled = true; // B1 is already writing it; the result is just not used
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/jobs\/([\w-]+)\/(status|result)$/))) {
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: 'job not found' });
      lastSeen[j.ai] = now();
      const body = await readBody(req);
      if (m[2] === 'status') { if (j.state === 'working') { j.status = String(body.status || ''); touch(j); } }
      else if (body.error) fail(j, String(body.error));
      else { j.state = 'done'; j.bid = String(body.bid || ''); j.status = 'Done'; touch(j); }
      return send(res, 200, { ok: true });
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 400, { error: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Bid Assistant relay listening on http://${HOST}:${PORT}`);
  console.log(`Token: ${process.env.RELAY_TOKEN ? '(from RELAY_TOKEN)' : TOKEN + `  (saved in relay/${process.env.TOKEN_FILE || 'token.txt'})`}`);
});
