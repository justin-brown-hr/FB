// B3 content script on chatgpt.com: low-level primitives used by background.js (same jobs as B1 on claude.ai).
// Selectors have fallbacks because chatgpt.com changes its markup from time to time.
(() => {
  const prev = window.__bidAssistantB3;
  if (prev && typeof prev.alive === 'function' && prev.alive()) return;
  window.__bidAssistantB3 = { alive: () => { try { return !!chrome.runtime.id; } catch (_) { return false; } } };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const shown = (el) => !!el && el.getClientRects().length > 0;

  function findInput() {
    return (
      document.querySelector('#prompt-textarea[contenteditable="true"]') ||
      document.querySelector('div#prompt-textarea') ||
      document.querySelector('textarea#prompt-textarea') ||
      document.querySelector('form div.ProseMirror[contenteditable="true"]') ||
      document.querySelector('form [contenteditable="true"]') ||
      document.querySelector('form textarea')
    );
  }

  function findSendButton() {
    return (
      document.querySelector('button[data-testid="send-button"]') ||
      document.querySelector('#composer-submit-button') ||
      document.querySelector('button[aria-label="Send prompt" i]') ||
      document.querySelector('button[aria-label*="Send" i]')
    );
  }

  // Only the real "stop the answer" button counts (not voice / dictation buttons).
  const STOP_RX = /^stop( streaming| generating| response| answer)?$/i;
  function isStreaming() {
    const stop = document.querySelector('button[data-testid="stop-button"]');
    if (stop && shown(stop)) return true;
    if (document.querySelector('[data-message-author-role="assistant"] .result-streaming, .result-streaming')) return true;
    return Array.from(document.querySelectorAll('button[aria-label]'))
      .some((b) => STOP_RX.test(b.getAttribute('aria-label').trim()) && shown(b));
  }

  function assistantMessages() {
    return Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));
  }

  // the conversation turn around an assistant message (ChatGPT wraps each turn in an <article>)
  const turnOf = (el) => (el && (el.closest('article, [data-testid^="conversation-turn"]') || el.parentElement)) || null;

  // ChatGPT shows Copy / 👍 / 👎 / read-aloud buttons under an answer only once it is finished
  function turnFinished(el) {
    const turn = turnOf(el);
    if (!turn) return false;
    return !!turn.querySelector('[data-testid="copy-turn-action-button"], [data-testid="good-response-turn-action-button"], [data-testid="bad-response-turn-action-button"], button[aria-label="Copy" i], button[aria-label="Good response" i], button[aria-label="Read aloud" i]');
  }

  function messageText(el) {
    if (!el) return '';
    // the answer's rendered markdown (skips "Thought for …" reasoning panels)
    const blocks = Array.from(el.querySelectorAll('.markdown'))
      .filter((b) => !b.closest('details, [class*="reasoning" i], [class*="thought" i]'))
      .filter((b) => !b.parentElement?.closest('.markdown'));
    const parts = blocks.length ? blocks : [el];
    return parts.map(withFences).join('\n\n').trim();
  }

  // innerText of a block, with each code box wrapped in ``` so B2 can tell where the bid starts and ends.
  // (A ChatGPT code box shows a header with the language and "Copy code"; only the code itself is kept.)
  function withFences(block) {
    let text = block.innerText || '';
    block.querySelectorAll('pre').forEach((pre) => {
      const code = (pre.querySelector('code') || pre).innerText.replace(/\n+$/, '');
      if (!code.trim()) return;
      const whole = pre.innerText.replace(/\n+$/, '');
      const target = text.includes(whole) ? whole : code;
      const i = text.indexOf(target);
      if (i >= 0) text = text.slice(0, i) + '```\n' + code + '\n```' + text.slice(i + target.length);
    });
    return text;
  }

  const isLoggedOut = () =>
    /^\/(auth|login|logout|signup)/.test(location.pathname) ||
    (!findInput() && !!document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]'));

  function state() {
    const msgs = assistantMessages();
    // the last answer that has text (skips empty placeholders, e.g. after a "thinking" block)
    let last = null, lastText = '';
    for (let i = msgs.length - 1; i >= 0; i--) { const t = messageText(msgs[i]); if (t) { last = msgs[i]; lastText = t; break; } }
    const finished = !!last && turnFinished(last);
    return {
      loggedOut: isLoggedOut(),
      hasInput: !!findInput(),
      streaming: finished ? false : isStreaming(),
      finished,
      msgCount: msgs.length,
      lastText
    };
  }

  const editorText = (el) => (el.value ?? el.innerText ?? '').trim();

  async function insertText(text) {
    const el = findInput();
    if (!el) throw new Error('ChatGPT input box not found.');
    el.focus();

    if (el.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }

    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);

    // 1) synthetic paste: the editor keeps line breaks
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (_) {}
    await sleep(400);
    const btn = findSendButton();
    if (editorText(el) || (btn && !btn.disabled)) return; // text (or a pasted-text attachment) is in

    // 2) fallback: insertText line by line
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (line) document.execCommand('insertText', false, line);
      if (i < lines.length - 1) document.execCommand('insertParagraph', false, null);
    });
    await sleep(200);
    if (!editorText(el)) throw new Error('Could not type into the ChatGPT input box.');
  }

  async function send(text) {
    await insertText(text);
    for (let i = 0; i < 20; i++) {
      const btn = findSendButton();
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') { btn.click(); return; }
      await sleep(250);
    }
    const el = findInput();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  }

  // the chat named e.g. "BID": sidebar link first, then ChatGPT's own chat list
  async function findChatLink(name) {
    const want = name.trim().toLowerCase();
    const links = Array.from(document.querySelectorAll('a[href*="/c/"]'));
    const link = links.find((a) => a.innerText.trim().toLowerCase() === want) ||
                 links.find((a) => a.innerText.trim().toLowerCase().startsWith(want + ' '));
    if (link) return link.href;
    try {
      const session = await (await fetch('/api/auth/session', { credentials: 'include' })).json();
      const token = session && session.accessToken;
      if (token) {
        for (let offset = 0; offset < 500; offset += 100) {
          const res = await fetch(`/backend-api/conversations?offset=${offset}&limit=100&order=updated`, { credentials: 'include', headers: { Authorization: 'Bearer ' + token } });
          if (!res.ok) break;
          const data = await res.json();
          const items = (data && data.items) || [];
          const hit = items.find((c) => (c.title || '').trim().toLowerCase() === want);
          if (hit && hit.id) return `${location.origin}/c/${hit.id}`;
          if (items.length < 100) break;
        }
      }
    } catch (_) {}
    return null;
  }

  // small badge so you can see B3 is active on chatgpt.com (click to hide it)
  function badge(text, color) {
    let b = document.getElementById('fba-b3-badge');
    if (!b) {
      b = document.createElement('div');
      b.id = 'fba-b3-badge';
      b.title = 'Bid Assistant B3 is active (click to hide)';
      b.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:8px;z-index:2147483000;padding:3px 10px;border-radius:999px;font:600 11px system-ui,sans-serif;color:#fff;cursor:pointer;opacity:.85;box-shadow:0 1px 4px rgba(0,0,0,.3)';
      b.onclick = () => b.remove();
      document.body.appendChild(b);
    }
    b.textContent = text;
    b.style.background = color;
  }
  const ready = () => badge('B3 ready', '#10a37f');
  document.querySelectorAll('#fba-b3-badge').forEach((e) => e.remove());
  if (!isLoggedOut()) ready();

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'PING': sendResponse({ ok: true, url: location.href }); return;
      case 'STATE': sendResponse(state()); return;
      case 'FIND_CHAT_LINK':
        if (isLoggedOut()) { sendResponse({ loggedOut: true }); return; }
        findChatLink(msg.name || 'BID').then((href) => sendResponse({ href }), () => sendResponse({ href: null }));
        return true; // async
      case 'SEND':
        badge('B3: writing bid…', '#d97757');
        setTimeout(() => document.getElementById('fba-b3-badge') && ready(), 120000);
        send(msg.text).then(() => sendResponse({ ok: true }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true; // async
    }
  });
})();
