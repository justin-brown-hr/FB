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

  // ---------------- reading the answer ----------------
  // B3 knows the exact text it sent, so it looks for that text in the chat and reads what comes AFTER it.
  // This does not depend on how chatgpt.com marks its messages, and it can never pick up an older bid.

  const norm = (t) => (t || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
  const composer = () => { const i = findInput(); return i ? (i.closest('form') || i.parentElement) : null; };
  const OURS = '#fba-b3-badge';
  const CODE_BOX = 'pre, [data-writing-block], [data-testid*="writing-block" i], [class*="writing-block" i]';

  // text that identifies the prompt: the project's web address, else its first longer lines
  function promptKeys(prompt) {
    const url = (prompt.match(/https?:\/\/[^\s]+/) || [])[0];
    const lines = prompt.split('\n').map(norm).filter((l) => l.length >= 12);
    return url ? [url] : lines.slice(0, 3);
  }

  // every place in the chat (not the input box or the side menu) that shows the prompt, in page order
  function promptPlaces(prompt) {
    const keys = promptKeys(prompt);
    if (!keys.length) return [];
    const box = composer();
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) {
      const t = norm(n.nodeValue);
      if (t.length < 12 || !keys.some((k) => t.includes(k))) continue;
      const el = n.parentElement;
      if (!el || el.closest('nav, aside, script, style, noscript, textarea, ' + OURS) || (box && box.contains(el))) continue;
      found.push(el);
    }
    return found;
  }

  // the whole bubble of our message: climb while it still holds nothing but prompt text
  function bubbleOf(el, prompt) {
    const mine = new Set(prompt.split('\n').map(norm).filter(Boolean));
    const label = /^(you said:?|show more|show less|edit( message)?|copy)$/i;
    const onlyPrompt = (x) => norm(x.innerText) !== '' && x.innerText.split('\n').map(norm).filter(Boolean).every((l) => mine.has(l) || label.test(l));
    const box = composer();
    while (el.parentElement && el.parentElement !== document.body && !(box && el.parentElement.contains(box)) && onlyPrompt(el.parentElement)) el = el.parentElement;
    return el;
  }

  // the visible page blocks after `el`, up to the input box (or up to `stop`)
  function blocksAfter(el, stop) {
    const box = composer(), out = [];
    for (; el && el !== document.body; el = el.parentElement) {
      for (let s = el.nextElementSibling; s; s = s.nextElementSibling) {
        if ((box && s.contains(box)) || (stop && s.contains(stop))) return out;
        if (s.matches('nav, aside, script, style, noscript, [role="dialog"], ' + OURS) || !shown(s)) continue;
        out.push(s);
      }
      if (el.parentElement && ((box && el.parentElement.contains(box)) || el.parentElement.tagName === 'MAIN')) return out;
    }
    return out;
  }

  // the visible page blocks above the input box
  function blocksAbove() {
    const out = [];
    for (let el = composer(); el && el.tagName !== 'MAIN' && el !== document.body; el = el.parentElement) {
      for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
        if (!s.matches('nav, aside, header, script, style, noscript, [role="dialog"], ' + OURS) && shown(s)) out.unshift(s);
      }
    }
    return out;
  }

  // labels ChatGPT shows around / before an answer: not part of it
  const LABEL_RX = /^(chatgpt said:?|you said:?|show more|show less|edit( message)?|copy|sources|retry)$/i;
  const THINKING_RX = /^(thinking|reasoning|thought|reasoned|worked|analy[sz]ing|searching|searched|reading|looking|working|writing|generating|pro thinking|stopped thinking)\b[^.,:;!?\n]{0,50}(\.{3}|…)?$/i;

  function answerText(blocks, prompt) {
    const mine = new Set(prompt.split('\n').map(norm).filter(Boolean));
    const lines = blocks.map(withFences).join('\n\n').split('\n');
    let fenced = false;
    const kept = [];
    for (const line of lines) {
      const l = norm(line);
      if (/^```/.test(l)) { fenced = !fenced; kept.push(line); continue; }
      const first = !kept.some((k) => norm(k)); // nothing of the answer yet
      if (!fenced && (LABEL_RX.test(l) || (first && (THINKING_RX.test(l) || mine.has(l))))) continue;
      kept.push(line);
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  // the text of a code box without its header ("text", "Copy code", …)
  function codeOf(box) {
    const inner = box.querySelector('code') || box.querySelector('.cm-content');
    let t = ((inner || box).innerText || '').replace(/\u00a0/g, ' ');
    if (!inner) {
      const l = t.split('\n');
      for (let i = 0; i < 5 && l.length && (!norm(l[0]) || /^(text|plain ?text|markdown|txt|copy( code)?|edit|run|wrap|code|expand|collapse|download)$/i.test(norm(l[0]))); i++) l.shift();
      t = l.join('\n');
    }
    return t.replace(/^\n+|\s+$/g, '');
  }

  // innerText of a block, with each code box wrapped in ``` so B2 can tell where the bid starts and ends
  function withFences(block) {
    let boxes = Array.from(block.querySelectorAll(CODE_BOX));
    if (block.matches(CODE_BOX)) boxes = [block];
    boxes = boxes.filter((x) => !x.parentElement?.closest(CODE_BOX) || x === block);
    let text = block.innerText || '', from = 0;
    boxes.forEach((x) => {
      const code = codeOf(x);
      if (!code) return;
      const whole = (x.innerText || '').replace(/\s+$/, '');
      const target = whole && text.indexOf(whole, from) >= 0 ? whole : code;
      const i = text.indexOf(target, from);
      if (i < 0) return;
      const fenced = '```\n' + code + '\n```';
      text = text.slice(0, i) + fenced + text.slice(i + target.length);
      from = i + fenced.length;
    });
    return text;
  }

  // ChatGPT is still answering: a stop button in / next to the input box (not voice, dictation, …)
  const STOP_RX = /\bstop\b/i, NOT_STOP_RX = /voice|dictat|record|speech|speak|read|listen|shar|microphone/i;
  function isStreaming() {
    const box = composer();
    return Array.from(document.querySelectorAll('button[data-testid*="stop" i], button[aria-label*="stop" i]')).some((x) => {
      const label = x.getAttribute('aria-label') || '';
      if (!shown(x) || NOT_STOP_RX.test(label)) return false;
      return x.getAttribute('data-testid') === 'stop-button' || (STOP_RX.test(label) && (/^stop( \w+)?$/i.test(label.trim()) || (box && box.contains(x))));
    });
  }

  // Copy / 👍 / 👎 / read-aloud buttons appear under an answer only when it is finished
  // (a code box has its own Copy button while it is still being written: that one doesn't count)
  const DONE_BTN = '[data-testid$="turn-action-button"], button[aria-label^="Good response" i], button[aria-label^="Bad response" i], button[aria-label^="Copy" i], button[aria-label^="Read aloud" i], button[aria-label^="Regenerate" i]';
  const hasDoneButtons = (blocks) => blocks.some((x) =>
    Array.from(x.querySelectorAll(DONE_BTN)).concat(x.matches(DONE_BTN) ? [x] : []).some((y) => !y.closest(CODE_BOX)));

  const ASSISTANT = '[data-message-author-role="assistant"], [data-turn="assistant"]';
  const assistantMessages = () => Array.from(document.querySelectorAll(ASSISTANT)).filter((x) => !x.parentElement?.closest(ASSISTANT));

  // The answer to `prompt`. `skip` = what this returned just before sending: the answer to an earlier, identical
  // prompt. It only counts as new when it stands below a message that wasn't there before sending.
  function readAnswer(prompt, skip = '') {
    const places = promptPlaces(prompt);
    for (let i = places.length - 1; i >= 0; i--) {
      const bubble = bubbleOf(places[i], prompt);
      const next = places.slice(i + 1).find((p) => !bubble.contains(p));
      const blocks = blocksAfter(bubble, next);
      const marked = assistantMessages().filter((x) => blocks.some((y) => y.contains(x)));
      const text = answerText(marked.length ? marked : blocks, prompt);
      const isNew = oldPlaces && places.length > oldPlaces.size && !oldPlaces.has(places[i]);
      if (text && (text !== skip || isNew)) return { how: 'after the prompt', text, finished: hasDoneButtons(blocks), places: places.length };
    }
    // the prompt isn't visible in the chat (e.g. ChatGPT turned a long one into a file):
    // read what was added below the point where the chat ended before sending
    const wasEmpty = chatEnd && !chatEnd.hadBid; // no bid in the chat yet: everything above the input box is new
    if (!places.length && chatEnd && ((chatEnd.el && chatEnd.el.isConnected) || wasEmpty)) {
      const blocks = chatEnd.el && chatEnd.el.isConnected ? blocksAfter(chatEnd.el) : blocksAbove();
      const marked = assistantMessages().filter((x) => blocks.some((y) => y.contains(x)));
      const text = answerText(marked.length ? marked : blocks, prompt);
      const code = norm(((text.match(/```\n([\s\S]*?)\n```/) || [])[1] || '').split('\n').sort((x, y) => y.length - x.length)[0]);
      if (text && !(code && chatEnd.text.includes(code))) return { how: 'below the old end', text, finished: hasDoneButtons(blocks), places: 0 };
    }
    return { how: '', text: '', finished: false, places: places.length };
  }

  // where the chat ends right now (its last text above the input box), noted just before sending
  let chatEnd = null;
  let oldPlaces = null; // where this same prompt already stood in the chat
  function markChatEnd(prompt) {
    oldPlaces = new Set(promptPlaces(prompt));
    const box = composer();
    let el = null; const all = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) {
      const p = n.parentElement;
      if (!norm(n.nodeValue) || !p || p.closest('nav, aside, script, style, noscript, ' + OURS)) continue;
      if (box && (box.contains(p) || box.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
      el = p; all.push(norm(n.nodeValue));
    }
    chatEnd = { el, text: norm(all.join(' ')), hadBid: !!document.querySelector('main ' + CODE_BOX.split(', ').join(', main ')) };
  }

  const isLoggedOut = () =>
    /^\/(auth|login|logout|signup)/.test(location.pathname) ||
    (!findInput() && !!document.querySelector('[data-testid="login-button"], a[href*="/auth/login"]'));

  function state(prompt, skip) {
    const s = { loggedOut: isLoggedOut(), hasInput: !!findInput(), streaming: isStreaming(), hidden: document.hidden };
    if (prompt) Object.assign(s, { answer: readAnswer(prompt, skip) });
    return s;
  }

  // What the page looks like, without any of your chat text: sent along when B3 can't read an answer.
  function report(prompt) {
    const count = (q) => { try { return document.querySelectorAll(q).length; } catch (_) { return '?'; } };
    const places = promptPlaces(prompt || '');
    const out = [
      `B3 v${chrome.runtime.getManifest().version} | ${location.pathname.replace(/[0-9a-f-]{16,}/gi, '…')} | tab ${document.hidden ? 'in background' : 'visible'}`,
      `prompt found: ${places.length} | writing: ${isStreaming()} | input: ${!!findInput()}`,
      ...['[data-message-author-role="assistant"]', '[data-message-author-role="user"]', '[data-turn]', '[data-testid^="conversation-turn"]', 'article', '.markdown', 'pre', 'pre code', '.cm-content', 'iframe'].map((q) => `${q}: ${count(q)}`),
      'buttons: ' + Array.from(document.querySelectorAll('main button[aria-label], form button[aria-label]')).slice(-14).map((x) => `${x.getAttribute('data-testid') || ''}/${(x.getAttribute('aria-label') || '').slice(0, 24)}`).join(', ')
    ];
    const show = (el, depth) => {
      if (!el || depth > 7 || out.length > 70) return;
      const attrs = Array.from(el.attributes).filter((x) => /^(id|role|data-(testid|turn|message-author-role|writing-block))$/.test(x.name)).map((x) => ` ${x.name}=${x.value.slice(0, 30)}`).join('');
      out.push(`${'  '.repeat(depth)}<${el.tagName.toLowerCase()}${attrs} class="${String(el.getAttribute('class') || '').slice(0, 50)}"> ${(el.innerText || '').length} chars${el.shadowRoot ? ' SHADOW' : ''}`);
      Array.from(el.children).slice(-4).forEach((x) => show(x, depth + 1));
    };
    const box = composer();
    let root = places.length ? bubbleOf(places[places.length - 1], prompt) : box;
    for (let i = 0; root && i < 4 && root.parentElement && root.parentElement !== document.body; i++) root = root.parentElement;
    show(root, 0);
    return out.join('\n');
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
      case 'STATE':
        if (msg.label && document.getElementById('fba-b3-badge')) badge(msg.label, '#d97757');
        sendResponse(state(msg.prompt, msg.skip)); return;
      case 'REPORT': sendResponse({ text: report(msg.prompt) }); return;
      case 'DONE': if (document.getElementById('fba-b3-badge')) ready(); sendResponse({ ok: true }); return;
      case 'FIND_CHAT_LINK':
        if (isLoggedOut()) { sendResponse({ loggedOut: true }); return; }
        findChatLink(msg.name || 'BID').then((href) => sendResponse({ href }), () => sendResponse({ href: null }));
        return true; // async
      case 'SEND':
        badge('B3: writing bid…', '#d97757'); // back to "B3 ready" on DONE
        markChatEnd(msg.text);
        send(msg.text).then(() => sendResponse({ ok: true }))
          .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true; // async
    }
  });
})();
