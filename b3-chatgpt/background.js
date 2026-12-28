// B3 background (the ChatGPT version of B1): receives project details from B2 over an external port
// or the relay, drives the BID chat on chatgpt.com via the content script, returns the reply.

const B2_ID = 'nlejmfpbabcofjkfpdinpkccflhbofjf';

const DEFAULTS = {
  chatUrl: '',            // e.g. https://chatgpt.com/c/xxxxxxxx (your BID chat)
  chatName: 'BID',        // used to find the chat if chatUrl is empty
  promptTemplate: '{project}',
  focusTab: false,
  timeoutSec: 240,
  relayUrl: '',           // e.g. http://127.0.0.1:8787 when the relay runs on this VPS
  relayToken: ''
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getSettings = () => chrome.storage.sync.get(DEFAULTS);

let queue = Promise.resolve();

// Accept B2 by its fixed ID, or by name (its ID can differ, e.g. when loaded from another copy).
async function isB2(id) {
  if (id === B2_ID) return true;
  try { return (await chrome.management.get(id)).name.startsWith('Bid Assistant B2'); } catch (_) { return false; }
}

chrome.runtime.onConnectExternal.addListener(async (port) => {
  const queued = [];
  const early = (m) => queued.push(m);
  port.onMessage.addListener(early);       // don't lose messages sent while we verify the sender
  if (!(await isB2(port.sender?.id))) { port.disconnect(); return; }
  port.onMessage.removeListener(early);
  let alive = true;
  port.onDisconnect.addListener(() => { alive = false; });
  const post = (m) => { if (alive) { try { port.postMessage(m); } catch (_) {} } };

  const handle = (msg) => {
    if (msg?.type === 'DIAG') { diagnose().then((r) => post({ type: 'DIAG', ...r })); return; }
    if (msg?.type !== 'GENERATE') return; // PINGs just keep the worker alive
    queue = queue.then(() => generate(msg.text, (s) => post({ type: 'STATUS', text: s }))
      .then((bid) => post({ type: 'RESULT', bid }))
      .catch((e) => post({ type: 'ERROR', error: String(e?.message || e) })));
  };
  port.onMessage.addListener(handle);
  queued.forEach(handle);
});

// ---------- tab handling ----------

function waitForTabComplete(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); };
    const l = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === 'complete') done(); }).catch(done);
  });
}

async function ask(tabId, msg, timeout = 20000) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg),
    sleep(timeout).then(() => { throw new Error('The ChatGPT tab does not respond.'); })
  ]);
}

// Chrome's Memory Saver unloads background tabs; reload such a tab before using it.
async function wakeTab(tab) {
  const t = await chrome.tabs.get(tab.id);
  if (t.discarded || t.frozen) {
    await chrome.tabs.reload(t.id);
    await sleep(500);
    await waitForTabComplete(t.id);
  }
  return chrome.tabs.get(tab.id);
}

async function ensureContentScript(tabId) {
  for (let i = 0; i < 10; i++) {
    try { const r = await ask(tabId, { type: 'PING' }); if (r?.ok) return; } catch (_) {}
    if (i === 3) {
      try { await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] }); } catch (_) {}
    }
    await sleep(500);
  }
  throw new Error('Could not talk to the chatgpt.com page. Reload the ChatGPT tab and try again.');
}

const normUrl = (u) => (u || '').split(/[?#]/)[0].replace(/\/$/, '');

async function getBidTab(settings, status) {
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
  const target = normUrl(settings.chatUrl);

  // 1) explicit chat URL from settings
  if (target) {
    let tab = tabs.find((t) => normUrl(t.url) === target);
    if (!tab) {
      status('Opening BID chat…');
      tab = await chrome.tabs.create({ url: settings.chatUrl, active: false });
    }
    await waitForTabComplete(tab.id);
    return wakeTab(tab);
  }

  // 2) an open tab whose title is the chat name ("BID", "BID - ChatGPT", …)
  const name = (settings.chatName || 'BID').trim().toLowerCase();
  let tab = tabs.find((t) => (t.title || '').trim().toLowerCase().split(/\s+[-|–]\s+/)[0] === name);
  if (tab) return wakeTab(tab);

  // 3) open chatgpt.com and find the chat named BID
  tab = tabs[0];
  if (!tab) {
    status('Opening chatgpt.com…');
    tab = await chrome.tabs.create({ url: 'https://chatgpt.com/', active: false });
  }
  await waitForTabComplete(tab.id);
  tab = await wakeTab(tab);
  await ensureContentScript(tab.id);
  let href = null;
  for (let i = 0; i < 10 && !href; i++) {
    let r = null;
    try { r = await ask(tab.id, { type: 'FIND_CHAT_LINK', name: settings.chatName || 'BID' }); } catch (_) {}
    if (r?.loggedOut) throw new Error('You are not logged in to chatgpt.com in this Chrome. Log in, then try again.');
    href = r?.href;
    if (!href) await sleep(700);
  }
  if (!href) {
    throw new Error(`Could not find a chat named "${settings.chatName || 'BID'}" in ChatGPT. Set the BID chat URL in the B3 popup.`);
  }
  // remember it for next time
  chrome.storage.sync.set({ chatUrl: href });
  status('Opening BID chat…');
  await chrome.tabs.update(tab.id, { url: href });
  await sleep(500);
  await waitForTabComplete(tab.id);
  return tab;
}

// ---------- main flow ----------

async function generate(projectText, status) {
  if (!projectText || !projectText.trim()) throw new Error('No project details received.');
  if (!(await hasOpenWindow())) throw new Error('Chrome with B3 has no open window. Open Chrome on that computer.');
  const settings = await getSettings();

  const tab = await getBidTab(settings, status);
  if (settings.focusTab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  await ensureContentScript(tab.id);

  status('Waiting for ChatGPT input box…');
  let st = null;
  for (let i = 0; i < 60; i++) {
    try { st = await ask(tab.id, { type: 'STATE' }); } catch (_) { st = null; }
    if (st?.hasInput && !st.streaming) break;
    await sleep(500);
  }
  if (!st?.hasInput) {
    if (st?.loggedOut) throw new Error('You are not logged in to chatgpt.com in this Chrome. Log in, then try again.');
    throw new Error('ChatGPT input box not found. Open the BID chat on chatgpt.com once, then try again.');
  }
  if (st.streaming) throw new Error('ChatGPT is still answering in the BID chat. Try again when it is done.');

  const prompt = (settings.promptTemplate || '{project}').includes('{project}')
    ? settings.promptTemplate.replace('{project}', () => projectText)
    : `${settings.promptTemplate}\n\n${projectText}`;

  // an answer to the very same project from an earlier try: must not be taken for the new one
  const earlier = ((await ask(tab.id, { type: 'STATE', prompt })).answer || {}).text || '';

  status('Sending project to ChatGPT…');
  try {
    const sent = await ask(tab.id, { type: 'SEND', text: prompt });
    if (!sent?.ok) throw new Error(sent?.error || 'Failed to send the message to ChatGPT.');
    status('ChatGPT is writing the bid…');
    return await waitForAnswer(tab.id, prompt, earlier, Number(settings.timeoutSec) || 240);
  } finally {
    ask(tab.id, { type: 'DONE' }, 3000).catch(() => {}); // the label on chatgpt.com: "B3 ready" again
  }
}

// Wait until the answer to `prompt` is complete. How long its text must stay unchanged first:
const STILL_SEC = {
  finished: 1,    // ChatGPT shows its Copy / 👍 buttons under the answer
  stopped: 3,     // the stop button was there and is gone now
  noSignal: 15,   // neither was ever seen: wait longer, a pause while typing must not cut the bid off
  stuck: 30       // the stop button is still shown, but nothing changes any more (only with a code box)
};
const NO_ANSWER_SEC = 90; // nothing readable, and ChatGPT isn't writing

// Chrome pauses drawing in a background tab, so a finished answer may not be on the page until the tab is shown.
const SHOW_TAB_SEC = 10; // background tab and nothing new on the page for this long: show it

async function waitForAnswer(tabId, prompt, earlier, timeoutSec) {
  const start = Date.now();
  const secs = () => Math.round((Date.now() - start) / 1000);
  const version = chrome.runtime.getManifest().version;
  let text = '', since = start, lastBusy = start, sawStop = false, s = null, silent = 0, undo = null;
  const show = async () => { undo = await showTab(tabId); since = lastBusy = Date.now(); };

  try {
    while (Date.now() - start < timeoutSec * 1000) {
      await sleep(1000);
      const label = `B3 ${version}: writing bid… ${secs()} s` + (secs() > 30 ? ` (${text.length} characters read)` : '');
      try { s = await ask(tabId, { type: 'STATE', prompt, skip: earlier, label }, 8000); silent = 0; }
      catch (_) { // page is re-rendering, or Chrome froze the background tab
        if (++silent >= 2 && !undo) await show();
        continue;
      }
      const a = (s && s.answer) || { text: '' };
      if (s.streaming) { lastBusy = Date.now(); sawStop = true; }
      if (a.text !== text) { text = a.text; since = Date.now(); }
      const still = (Date.now() - since) / 1000;

      // background tab: only an answer with its Copy / 👍 buttons is surely complete
      if (s.hidden && !undo && !(text && a.finished)) {
        if (still >= SHOW_TAB_SEC) await show();
        continue;
      }
      if (!text) {
        if (Date.now() - lastBusy > NO_ANSWER_SEC * 1000) break;
        continue;
      }
      const need = s.streaming ? (a.finished ? STILL_SEC.stopped * 2 : /```/.test(text) ? STILL_SEC.stuck : Infinity)
        : a.finished ? STILL_SEC.finished : sawStop ? STILL_SEC.stopped : STILL_SEC.noSignal;
      if (still >= need) { chrome.storage.local.remove('lastReport'); return text; }
    }
    // no complete answer: keep a description of the page (no chat text) for the B3 popup
    let report = '';
    try { report = (await ask(tabId, { type: 'REPORT', prompt }, 8000)).text; } catch (e) { report = 'no report: ' + (e?.message || e); }
    await chrome.storage.local.set({ lastReport: `${new Date().toLocaleString()} | after ${secs()} s | characters read: ${text.length} | tab shown: ${!!undo}\n${report}` });
    throw new Error((text ? 'ChatGPT did not finish its answer in time.' : 'B3 could not read ChatGPT\'s answer.') +
      (s?.hidden ? ' The ChatGPT window is minimized or covered: keep it visible.' : '') + ' Open the B3 popup and click "Copy report".');
  } finally {
    if (undo) await undo().catch(() => {});
  }
}

// Bring the ChatGPT tab to the front of its window. Returns a function that puts everything back.
async function showTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    const [current] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (win.state === 'minimized') await chrome.windows.update(win.id, { state: 'normal' });
    await chrome.tabs.update(tabId, { active: true });
    return async () => {
      // unless you changed tabs yourself meanwhile
      if (current && current.id !== tabId && (await chrome.tabs.get(tabId)).active) await chrome.tabs.update(current.id, { active: true });
      if (win.state === 'minimized') await chrome.windows.update(win.id, { state: 'minimized' });
    };
  } catch (_) { return async () => {}; }
}

// ---------- setup check (B2 popup "Check setup") ----------

async function diagnose() {
  const lines = [];
  const settings = await getSettings();
  lines.push('✓ B3 (ChatGPT) is installed and reachable');
  lines.push(settings.chatUrl ? `✓ BID chat URL set: ${settings.chatUrl}` : `• No BID chat URL set — B3 will look for a chat named "${settings.chatName}"`);
  const tabs = await chrome.tabs.query({ url: 'https://chatgpt.com/*' });
  if (!tabs.length) {
    lines.push('• No chatgpt.com tab open — B3 will open one when you click Write bid');
    return { ok: true, lines };
  }
  let tab = tabs.find((t) => normUrl(t.url) === normUrl(settings.chatUrl)) || tabs[0];
  try {
    tab = await wakeTab(tab);
    await ensureContentScript(tab.id);
    const st = await ask(tab.id, { type: 'STATE' });
    if (st.loggedOut) { lines.push('✗ Not logged in to chatgpt.com in this Chrome'); return { ok: false, lines }; }
    lines.push(`✓ chatgpt.com tab reachable (${tab.title || tab.url})`);
    if (!settings.chatUrl) {
      const r = await ask(tab.id, { type: 'FIND_CHAT_LINK', name: settings.chatName || 'BID' });
      lines.push(r?.href ? `✓ Found "${settings.chatName}" chat: ${r.href}` : `✗ No chat named "${settings.chatName}" in this ChatGPT account — set the BID chat URL in the B3 popup`);
      if (r?.href) chrome.storage.sync.set({ chatUrl: r.href });
      return { ok: !!r?.href, lines };
    }
    return { ok: true, lines };
  } catch (e) {
    lines.push('✗ ' + (e?.message || e));
    return { ok: false, lines };
  }
}

// ---------- remote mode: take jobs from the relay server ----------
// B2 (on another PC) posts jobs to the relay; we long-poll /api/next, run them, post the result.

let relayLoopRunning = false;
let relayLastError = '';

const relayBase = (u) => (u || '').trim().replace(/\/+$/, '');

async function relayFetch(settings, path, opts = {}) {
  return fetch(relayBase(settings.relayUrl) + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + settings.relayToken.trim(), 'Content-Type': 'application/json', ...(opts.headers || {}) }
  });
}

// Chrome may keep running in the background with no window open: then B3 takes no jobs
// (opening the ChatGPT tab would make Chrome open a new window by itself).
async function hasOpenWindow() {
  try { return (await chrome.windows.getAll({ windowTypes: ['normal'] })).length > 0; } catch (_) { return true; }
}

async function relayLoop() {
  if (relayLoopRunning) return;
  relayLoopRunning = true;
  try {
    while (true) {
      const settings = await getSettings();
      if (!settings.relayUrl || !settings.relayToken) break;
      if (!(await hasOpenWindow())) break; // restarted by the alarm once a window is open again
      let res;
      try {
        res = await relayFetch(settings, '/api/next?ai=b3');
      } catch (e) {
        relayLastError = 'Cannot reach relay: ' + (e?.message || e);
        await sleep(5000);
        continue;
      }
      if (res.status === 401) { relayLastError = 'Relay says the token is wrong'; await sleep(15000); continue; }
      if (res.status === 204) { relayLastError = ''; continue; }
      if (!res.ok) { relayLastError = 'Relay error ' + res.status; await sleep(5000); continue; }
      relayLastError = '';
      const job = await res.json();
      const post = (kind, body) => relayFetch(settings, `/api/jobs/${job.id}/${kind}`, { method: 'POST', body: JSON.stringify(body) }).catch(() => {});
      await new Promise((done) => {
        queue = queue.then(() => generate(job.text, (st) => post('status', { status: st }))
          .then((bid) => post('result', { bid }))
          .catch((e) => post('result', { error: String(e?.message || e) }))
          .finally(done));
      });
    }
  } finally {
    relayLoopRunning = false;
  }
}

// Keep B3 awake while it serves the relay: Chrome stops an extension's background after ~30 s
// without activity, and then a new job would wait on the relay until the alarm below wakes B3
// (B2 shows "Preparing…" meanwhile). A small extension call every 20 s counts as activity.
setInterval(async () => {
  const { relayUrl, relayToken } = await getSettings();
  if (relayUrl && relayToken) {
    chrome.runtime.getPlatformInfo(() => {});
    relayLoop(); // restarts the loop if it ever stopped
  }
}, 20000);

// The service worker can still be stopped (Chrome restart, crash); the alarm restarts the loop every 30 s.
chrome.alarms.create('relay', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'relay') relayLoop(); });
chrome.runtime.onStartup.addListener(relayLoop);
chrome.runtime.onInstalled.addListener(relayLoop);
chrome.storage.onChanged.addListener((c) => { if (c.relayUrl || c.relayToken) relayLoop(); });
relayLoop();

// popup "Test relay" button
chrome.runtime.onMessage.addListener((msg, _s, sendResponse) => {
  if (msg?.type !== 'RELAY_STATUS') return;
  (async () => {
    const settings = await getSettings();
    if (!settings.relayUrl) return sendResponse({ text: 'No pairing code saved (fine if B2 is in this same Chrome).' });
    try {
      const r = await relayFetch(settings, '/api/health?ai=b3');
      if (r.status === 401) return sendResponse({ text: '✗ The pairing code is wrong (token mismatch).' });
      const h = await r.json();
      sendResponse({ text: relayLoopRunning && !relayLastError
        ? '✓ Connected — waiting for bids from B2'
        : '✗ Not connected yet' + (relayLastError ? ': ' + relayLastError : ' — try again in 30 s') });
    } catch (e) {
      sendResponse({ text: '✗ Cannot reach relay: ' + (e?.message || e) });
    }
  })();
  return true;
});
