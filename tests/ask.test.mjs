// Asking questions on the map: serve.mjs runs the Claude Code CLI or Codex on the person's own sign-in,
// read-only, and turns their event stream into progress lines and an answer board. Stand-in CLIs
// (fixtures/fake-cli) record what they were given, so these run without either one installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { REPO, shopApp, run, cleanup } from './helpers.mjs';

const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-cli');
let root;
const servers = [];

/** Starts the map's server with these environment overrides; returns { base, token, page, log }. */
async function serve(env, args = []) {
  const log = path.join(root, `fake-${servers.length}.log`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [path.join(root, 'floorplan', 'serve.mjs'), ...args, '--port', String(port), '--no-open'], {
    cwd: root, env: { ...process.env, FLOORPLAN_NO_PROMPTS: '1', FLOORPLAN_ENGINE: '', FAKE_LOG: log, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server didn't start: ${out}`)), 20000);
    server.stdout.on('data', (d) => { out += d; const m = /Floorplan: (http:\/\/\S+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
    server.on('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
  });
  const html = await (await fetch(base + '/')).text();
  const page = JSON.parse(/window\.FLOORPLAN_SERVER=(\{.*?\});/.exec(html)[1]);
  return { base, token: page.token, page, calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [] };
}

/** Asks one question and returns its server-sent events as [{ event, data }]. */
async function ask(s, question, session, model, thinking) {
  const r = await fetch(s.base + '/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question, session, model, thinking }) });
  return (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ event: /^event: (\w+)/.exec(b)[1], data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) }));
}
const pick = (events, name) => events.filter((e) => e.event === name).map((e) => e.data);

test('OMP model filtering matches names, IDs, and selectors, always retains default, and restores on clear', () => {
  const viewer = fs.readFileSync(path.join(REPO, 'skills', 'floorplan', 'assets', 'viewer.html'), 'utf8');
  const source = /function matchingOmpModels\(models, query\) \{[\s\S]*?\n\}/.exec(viewer)?.[0];
  assert.ok(source, 'viewer defines its OMP model filtering behavior');
  const matchingOmpModels = vm.runInNewContext(`(${source.replace(/^function matchingOmpModels/, 'function')})`);
  const models = [
    { id: 'alpha-v2', selector: 'vendor/alpha-v2', name: 'Alpha Model' },
    { id: 'beta', selector: 'vendor/beta', name: 'Beta Model' },
  ];
  const filtered = (query) => JSON.parse(JSON.stringify(matchingOmpModels(models, query)));
  assert.deepEqual(filtered('ALPHA'), [{ selector: '', id: '', name: 'OMP default' }, models[0]], 'matches display names case-insensitively and keeps default');
  assert.deepEqual(filtered('VENDOR/BETA'), [{ selector: '', id: '', name: 'OMP default' }, models[1]], 'matches stable selectors case-insensitively and keeps default');
  assert.deepEqual(filtered('unlisted'), [{ selector: '', id: '', name: 'OMP default' }], 'keeps only default for a no-match query');
  assert.deepEqual(filtered(''), [{ selector: '', id: '', name: 'OMP default' }, ...models], 'clearing restores the entire scoped catalog');
});

test('OMP model identity uses the provider-qualified selector, never the raw ID', async () => {
  fs.writeFileSync(path.join(root, '.fake-omp-models.json'), JSON.stringify([
    { provider: 'ollama', id: 'gemma4:26b', selector: 'ollama/gemma4:26b', name: 'Gemma 4 26B', thinking: ['low', 'high'] },
  ]));
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
  });
  assert.deepEqual(s.page.models, [{ provider: 'ollama', id: 'gemma4:26b', selector: 'ollama/gemma4:26b', name: 'Gemma 4 26B', thinking: ['low', 'high'] }]);
  const [unqualified] = pick(await ask(s, 'Reject raw ID', undefined, 'gemma4:26b'), 'failure');
  assert.match(unqualified.message, /model is not available/i);
  assert.equal(s.calls().length, 0, 'rejects a raw ID before spawning OMP');
  const [answer] = pick(await ask(s, 'Use qualified selector', undefined, 'ollama/gemma4:26b', 'high'), 'answer');
  assert.ok(answer);
  assert.deepEqual(s.calls()[0].args.slice(s.calls()[0].args.indexOf('--model'), s.calls()[0].args.indexOf('--model') + 2), ['--model', 'ollama/gemma4:26b']);
});

// built "by Claude Code" whichever agent runs the tests, so the engine order below is predictable
before(() => { root = shopApp(); run('scan.mjs', root); run('build.mjs', root, '--no-claude-md', '--agent', 'claude'); });
after(async () => {
  // wait for the servers to exit first: on Windows their working folder can't be removed while they run
  await Promise.all(servers.filter((s) => s.exitCode === null).map((s) => new Promise((resolve) => { s.once('exit', resolve); s.kill(); })));
  cleanup(root);
});


test('OMP Ask can switch model and Thinking on a follow-up while retaining prior turns', async () => {
  fs.writeFileSync(path.join(root, '.fake-omp-models.json'), JSON.stringify([
    { provider: 'scope', id: 'model-a', name: 'Model A', thinking: ['low', 'high'] },
    { provider: 'scope', id: 'model-b', name: 'Model B', thinking: ['medium'] },
  ]));
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
  });
  const [first] = pick(await ask(s, 'How do refunds work?', undefined, 'scope/model-a', 'high'), 'answer');
  assert.ok(first);
  const [stale] = pick(await ask(s, 'Invalid model', first.session, 'scope/not-listed', ''), 'failure');
  assert.match(stale.message, /model.*available/i);
  const [unsupported] = pick(await ask(s, 'Invalid Thinking', first.session, 'scope/model-b', 'high'), 'failure');
  assert.match(unsupported.message, /thinking.*not available/i);
  const [second] = pick(await ask(s, 'Who can ask for one?', first.session, 'scope/model-b', 'medium'), 'answer');
  assert.ok(second);
  const calls = s.calls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args.slice(calls[1].args.indexOf('--model'), calls[1].args.indexOf('--model') + 2), ['--model', 'scope/model-b']);
  assert.ok(calls[1].args.includes('--thinking=medium'));
  assert.ok(calls[1].args.includes('--no-session'));
  assert.match(calls[1].input, /Earlier in this conversation:\nQ: How do refunds work\?/);
});

test('OMP Ask sends the current model and Thinking every turn and Default omits overrides', async () => {
  fs.writeFileSync(path.join(root, '.fake-omp-models.json'), JSON.stringify([
    { provider: 'scope', id: 'model-a', selector: 'scope/model-a', name: 'Model A', thinking: ['low', 'high'] },
    { provider: 'scope', id: 'model-b', selector: 'scope/model-b', name: 'Model B', thinking: ['medium'] },
  ]));
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
  });
  const [first] = pick(await ask(s, 'First', undefined, 'scope/model-a', 'low'), 'answer');
  const [second] = pick(await ask(s, 'Second', first.session, 'scope/model-b', 'medium'), 'answer');
  assert.ok(second);
  const calls = s.calls();
  assert.deepEqual(calls[0].args.slice(calls[0].args.indexOf('--model'), calls[0].args.indexOf('--model') + 2), ['--model', 'scope/model-a']);
  assert.ok(calls[0].args.includes('--thinking=low'));
  assert.deepEqual(calls[1].args.slice(calls[1].args.indexOf('--model'), calls[1].args.indexOf('--model') + 2), ['--model', 'scope/model-b']);
  assert.ok(calls[1].args.includes('--thinking=medium'));
  const [defaultAnswer] = pick(await ask(s, 'Default', undefined, '', ''), 'answer');
  assert.ok(defaultAnswer);
  const defaultCall = s.calls()[2];
  assert.ok(!defaultCall.args.includes('--model'));
  assert.ok(!defaultCall.args.some((arg) => arg.startsWith('--thinking=')));
});


function ompViewer({ models = [], ollama = null, model = null, fetch = async () => { throw new Error('offline'); } } = {}) {
  const viewer = fs.readFileSync(path.join(REPO, 'skills', 'floorplan', 'assets', 'viewer.html'), 'utf8');
  const escStart = viewer.indexOf('const h = (s) =>');
  const escEnd = viewer.indexOf('// ---------- when the browser says no ----------');
  const askStart = viewer.indexOf('const askState =');
  const askEnd = viewer.indexOf("$('#ask-form').addEventListener('submit'");
  assert.ok(escStart > 0 && escEnd > escStart && askStart > escEnd && askEnd > askStart);
  const unesc = (s) => String(s ?? '').replace(/&(?:quot|#39|lt|gt|amp);/g, (m) => ({ '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' })[m]);
  const matchSel = (node, sel) => {
    if (!node || !node.tagName || node.tagName.startsWith('#')) return false;
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    if (sel.startsWith('.')) return node.classList.contains(sel.slice(1));
    const m = /^([a-z0-9]+)?(?:\[([a-z0-9-]+)(?:="([^"]*)")?\])?$/i.exec(sel);
    if (!m || (!m[1] && !m[2])) return false;
    if (m[1] && node.tagName.toLowerCase() !== m[1].toLowerCase()) return false;
    if (m[2] && (m[3] !== undefined ? node.getAttribute(m[2]) !== m[3] : !node.hasAttribute(m[2]))) return false;
    return true;
  };
  let doc;
  const makeEl = (tag) => {
    const attrs = new Map(), listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(), id: '', className: '', type: '', value: '', title: '', placeholder: '',
      hidden: false, disabled: false, open: false, _text: '', children: [], parentNode: null, attrs, listeners, onclick: null,
      dataset: new Proxy(attrs, {
        get: (a, k) => a.get('data-' + String(k).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())),
        set: (a, k, v) => (a.set('data-' + String(k).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()), String(v)), true),
      }),
      classList: {
        add(...cs) { const s = new Set(node.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.add(c)); node.className = [...s].join(' '); },
        remove(...cs) { const s = new Set(node.className.split(/\s+/).filter(Boolean)); cs.forEach((c) => s.delete(c)); node.className = [...s].join(' '); },
        contains(c) { return node.className.split(/\s+/).filter(Boolean).includes(c); },
        toggle(c, force) { const on = force !== undefined ? Boolean(force) : !this.contains(c); on ? this.add(c) : this.remove(c); return on; },
      },
      setAttribute(k, v) {
        const s = String(v ?? ''); attrs.set(k, s);
        if (k === 'id') node.id = s;
        if (k === 'class') node.className = s;
        if (k === 'type') node.type = s;
        if (k === 'title') node.title = s;
        if (k === 'placeholder') node.placeholder = s;
        if (k === 'hidden') node.hidden = true;
        if (k === 'disabled') node.disabled = true;
      },
      getAttribute(k) { return k === 'id' && node.id ? node.id : k === 'class' && node.className ? node.className : attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k) || (k === 'id' && Boolean(node.id)) || (k === 'class' && Boolean(node.className)); },
      removeAttribute(k) { attrs.delete(k); if (k === 'hidden') node.hidden = false; if (k === 'disabled') node.disabled = false; },
      append(...items) {
        for (const item of items) {
          const child = typeof item === 'object' && item ? item : Object.assign(makeEl('#text'), { _text: String(item ?? '') });
          if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((x) => x !== child);
          child.parentNode = node;
          node.children.push(child);
        }
      },
      appendChild(child) { node.append(child); return child; },
      prepend(...items) {
        for (const child of [...items].reverse()) {
          if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((x) => x !== child);
          child.parentNode = node;
          node.children.unshift(child);
        }
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((x) => x !== child);
        child.parentNode = node;
        const i = node.children.indexOf(ref);
        if (i >= 0) node.children.splice(i, 0, child); else node.children.push(child);
        return child;
      },
      get textContent() { return node._text + node.children.map((c) => c.textContent).join(''); },
      set textContent(v) { node.children = []; node._text = String(v ?? ''); },
      set innerHTML(html) {
        node.children = []; node._text = '';
        const stack = [node], voidTags = new Set(['input', 'img', 'br', 'hr', 'path', 'circle', 'rect', 'ellipse']);
        const tokenRe = /<!--[\s\S]*?-->|<\/([a-z0-9]+)\s*>|<([a-z0-9]+)((?:\s+[a-z0-9:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/gi;
        let m;
        while ((m = tokenRe.exec(String(html ?? '')))) {
          const [, closeTag, openTag, attrStr, selfClose, text] = m;
          const cur = stack[stack.length - 1];
          if (text) cur.append(unesc(text));
          else if (closeTag) { if (stack.length > 1 && cur.tagName.toLowerCase() === closeTag.toLowerCase()) stack.pop(); }
          else if (openTag) {
            const child = makeEl(openTag);
            const attrRe = /([a-z0-9:-]+)(?:="([^"]*)")?/gi;
            let am;
            while ((am = attrRe.exec(attrStr || ''))) child.setAttribute(am[1], unesc(am[2] ?? ''));
            cur.append(child);
            if (!selfClose && !voidTags.has(openTag.toLowerCase())) stack.push(child);
          }
        }
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => { for (const c of n.children) { if (matchSel(c, sel)) out.push(c); walk(c); } };
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      closest(sel) {
        for (let cur = node; cur && cur.tagName && !cur.tagName.startsWith('#'); cur = cur.parentNode) if (matchSel(cur, sel)) return cur;
        return null;
      },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatchEvent(ev) {
        ev.target ??= node;
        ev.defaultPrevented ??= false;
        ev.preventDefault ??= () => { ev.defaultPrevented = true; };
        for (let cur = node; cur; cur = cur.parentNode) {
          ev.currentTarget = cur;
          if (ev.type === 'click' && typeof cur.onclick === 'function') cur.onclick(ev);
          for (const fn of [...(cur.listeners.get(ev.type) || [])]) fn(ev);
        }
        return !ev.defaultPrevented;
      },
      click() { node.dispatchEvent({ type: 'click', target: node, button: 0 }); },
      focus() { doc.activeElement = node; },
      showModal() { node.open = true; },
      close() { node.open = false; },
    };
    return node;
  };
  doc = makeEl('#document');
  doc.createElement = (tag) => makeEl(tag);
  doc.activeElement = null;
  doc.innerHTML = '<div id="ask"><div id="ask-sheet" class="glass" hidden></div><div id="ask-warn" hidden></div><form id="ask-form" class="glass"><span id="ask-chips"></span><input id="ask-input"><span class="engine" id="ask-engine"></span><button id="ask-send" type="submit" disabled></button></form></div>';
  const location = { href: 'http://127.0.0.1:4378/' };
  const server = { token: 'test-token', cli: true, engine: 'omp', want: 'omp', version: 'omp 19.4.1-test', model, models, ollama, change: true };
  const state = { container: 'root', view: { visible: [] }, answer: null, flow: null };
  const ctx = {
    document: doc, location, URL, AbortController, TextDecoder, fetch,
    window: { FLOORPLAN_SERVER: server, location },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout: () => 0,
    $: (sel) => doc.querySelector(sel),
    G: { project: { name: 'Shop' }, recent: { items: [] } },
    PLAN: false,
    AGENT: { id: 'omp', name: 'OMP', app: 'Oh My Pi', cli: 'OMP', docs: 'https://omp.sh/docs/cli', signIn: 'Sign in to your OMP profile, then ask again.' },
    Cap: (t) => t[0].toUpperCase() + t.slice(1),
    Q: { exists: () => true, brief: (id) => ({ id, name: id }), show: (id) => ({ id }), find: () => [], path: () => [], overview: () => ({}) },
    info: (id) => ({ id, name: id, path: id }),
    colorOf: () => '#000', iconKey: () => 'file', icon: () => '', iconI: () => '', plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    state, parentOf: new Map(),
    go: (c, opts) => { state.container = c; opts?.after?.(); },
    fit() {}, select() {}, centerOn() {}, reveal() {}, flowStep() {}, closeSheet() {}, showBoard() {}, toast() {}, copy: async () => true,
  };
  const api = vm.runInNewContext(`${viewer.slice(escStart, escEnd)}\n${viewer.slice(askStart, askEnd)}\n;({ askState, detectEngine, safeDiagnosticUrl, showFailure, submitAsk })`, ctx);
  return { ...api, doc, $: (sel) => doc.querySelector(sel), $$: (sel) => doc.querySelectorAll(sel) };
}

test('OMP settings control is one accessible searchable modal with Apply, Cancel, and Default', async () => {
  const models = [
    { provider: 'ollama', id: 'gemma4:26b', selector: 'ollama/gemma4:26b', name: 'Gemma 4 26B', thinking: ['low', 'high'] },
    { provider: 'scope', id: 'model-b', selector: 'scope/model-b', name: 'Model B', thinking: ['medium'] },
  ];
  const ollama = {
    endpoint: { source: 'OLLAMA_BASE_URL', value: 'https://ollama.example:11434/v1' },
    contextLength: null,
    apiKeySet: true,
    defaultEndpoint: 'http://127.0.0.1:11434',
    note: 'No env override means OMP may use explicit provider config.',
  };
  const v = ompViewer({ models, ollama });
  await v.detectEngine();

  const trigger = v.$('#ask-model');
  const modal = v.$('#omp-settings');
  const search = v.$('#omp-search');
  assert.equal(trigger.tagName, 'BUTTON', 'settings trigger is a button rather than a select element');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'dialog');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.textContent, 'OMP default · Thinking: Default');
  assert.equal(modal.tagName, 'DIALOG');
  assert.equal(modal.open, false);

  trigger.click();
  assert.equal(modal.open, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(v.doc.activeElement, search);
  assert.equal(search.getAttribute('aria-label'), 'Search models by name or ID');
  assert.deepEqual(v.$$('[data-model]').map((b) => b.dataset.model), ['', 'ollama/gemma4:26b', 'scope/model-b']);
  assert.deepEqual(v.$$('[data-thinking]').map((b) => b.textContent), ['Default']);

  search.value = 'gemma';
  search.dispatchEvent({ type: 'input' });
  assert.deepEqual(v.$$('[data-model]').map((b) => b.dataset.model), ['', 'ollama/gemma4:26b']);
  assert.equal(v.$('#omp-empty').hidden, true);

  search.value = 'unlisted-model';
  search.dispatchEvent({ type: 'input' });
  assert.deepEqual(v.$$('[data-model]').map((b) => b.dataset.model), ['']);
  assert.equal(v.$('#omp-empty').hidden, false);

  search.value = '';
  search.dispatchEvent({ type: 'input' });
  v.$('[data-model="ollama/gemma4:26b"]').click();
  assert.equal(v.$('[data-model="ollama/gemma4:26b"]').getAttribute('aria-selected'), 'true');
  assert.deepEqual(v.$$('[data-thinking]').map((b) => b.textContent), ['Default', 'low', 'high']);
  v.$('[data-thinking="high"]').click();
  assert.equal(v.$('[data-thinking="high"]').getAttribute('aria-pressed'), 'true');

  v.$('[data-cancel]').click();
  assert.equal(modal.open, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.textContent, 'OMP default · Thinking: Default');
  assert.equal(v.askState.model, '');
  assert.equal(v.askState.thinking, '');

  trigger.click();
  assert.equal(v.$('[data-model=""]').getAttribute('aria-selected'), 'true');
  assert.equal(v.$('[data-thinking=""]').getAttribute('aria-pressed'), 'true');
  v.$('[data-model="ollama/gemma4:26b"]').click();
  v.$('[data-thinking="high"]').click();
  v.$('[data-apply]').click();
  assert.equal(modal.open, false);
  assert.equal(trigger.textContent, 'Gemma 4 26B · Thinking: high');
  assert.equal(v.askState.model, 'ollama/gemma4:26b');
  assert.equal(v.askState.thinking, 'high');

  trigger.click();
  v.$('[data-model="scope/model-b"]').click();
  assert.deepEqual(v.$$('[data-thinking]').map((b) => b.textContent), ['Default', 'medium']);
  assert.equal(v.$('[data-thinking=""]').getAttribute('aria-pressed'), 'true', 'unsupported Thinking variant resets to Default');
  v.$('[data-apply]').click();
  assert.equal(trigger.textContent, 'Model B · Thinking: Default');
  assert.equal(v.askState.model, 'scope/model-b');
  assert.equal(v.askState.thinking, '');

  for (const bare of ['inline', 'eval', 'wasm-eval', 'data', 'blob', 'about', 'filesystem']) {
    assert.equal(v.safeDiagnosticUrl(bare), bare, `bare CSP token "${bare}" stays an opaque identifier`);
  }
  assert.equal(v.safeDiagnosticUrl(''), 'Not reported');
  assert.equal(v.safeDiagnosticUrl('data:text/plain;base64,SGVsbG8='), 'data:[resource omitted]');
  assert.equal(v.safeDiagnosticUrl('blob:http://127.0.0.1:4378/550e8400'), 'blob:[resource omitted]');
  assert.equal(v.safeDiagnosticUrl('https://user:topsecret@ollama.example:11434/v1/chat?token=private#frag'), 'https://ollama.example:11434/v1/chat');
  assert.equal(v.safeDiagnosticUrl('http://user:topsecret@:bad/v1/chat?token=private#frag'), 'http://:bad/v1/chat');
  assert.equal(v.safeDiagnosticUrl('user:topsecret@:bad/v1/chat?token=private#frag'), ':bad/v1/chat');

  v.showFailure('Why did Ollama fail?', 'cli_error', 'Connection refused', '', {
    ollama: { model: 'ollama/gemma4:26b', thinking: '', version: 'omp 19.4.1-test', environment: ollama },
    csp: [{
      effectiveDirective: 'connect-src',
      violatedDirective: "default-src 'none'",
      blockedURI: 'data',
      sourceURL: 'https://user:topsecret@ollama.example:11434/v1/client.js?key=private#frag',
      lineNumber: 27,
      columnNumber: 9,
    }],
  });
  assert.equal(v.$('#ask-sheet').querySelector('summary')?.textContent, 'Ollama settings');
  const rows = Object.fromEntries(v.$$('dt').map((dt, i) => [dt.textContent, v.$$('dd')[i]?.textContent]));
  assert.deepEqual(rows, {
    'Model selector': 'ollama/gemma4:26b',
    Thinking: 'Not set',
    'OMP version': 'omp 19.4.1-test',
    'Endpoint override': 'OLLAMA_BASE_URL: https://ollama.example:11434/v1',
    'Implicit OMP default (not effective config)': 'http://127.0.0.1:11434',
    'Context length': 'Not set',
    OLLAMA_API_KEY: 'Set (value hidden)',
    Error: 'Connection refused',
    'CSP effective directive': 'connect-src',
    'CSP violated directive': "default-src 'none'",
    'CSP blocked URI': 'data',
    'CSP source URL': 'https://ollama.example:11434/v1/client.js',
    'CSP line / column': '27 / 9',
  });
  assert.doesNotMatch(v.$('#ask-sheet').textContent, /topsecret|private|frag|127\.0\.0\.1:4378\/data/);
});

test('OMP model settings stay editable after a failed Ask and after success', async () => {
  const models = [
    { provider: 'ollama', id: 'gemma4:26b', selector: 'ollama/gemma4:26b', name: 'Gemma 4 26B', thinking: ['low', 'high'] },
    { provider: 'scope', id: 'model-a', selector: 'scope/model-a', name: 'Model A', thinking: ['low', 'high'] },
    { provider: 'scope', id: 'model-b', selector: 'scope/model-b', name: 'Model B', thinking: ['medium'] },
  ];
  const ollama = {
    endpoint: { source: 'OLLAMA_BASE_URL', value: 'https://ollama.example:11434/v1' },
    contextLength: '32768',
    apiKeySet: true,
    defaultEndpoint: 'http://127.0.0.1:11434',
    note: 'No env override means OMP may use explicit provider config.',
  };
  const requests = [];
  const sseResponse = (events) => {
    const payload = new TextEncoder().encode(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(''));
    let read = false;
    return {
      ok: true,
      status: 200,
      body: { getReader: () => ({ read: async () => (read ? { done: true } : (read = true, { done: false, value: payload })) }) },
    };
  };
  let v;
  v = ompViewer({
    models,
    ollama,
    fetch: async (url, opts) => {
      const body = JSON.parse(opts.body);
      requests.push(body);
      if (requests.length === 1) {
        v.doc.dispatchEvent({
          type: 'securitypolicyviolation',
          effectiveDirective: 'connect-src',
          violatedDirective: "default-src 'none'",
          blockedURI: 'wasm-eval',
          sourceFile: 'https://user:secret@ollama.example:11434/v1/runtime.js?token=hide#part',
          lineNumber: 12,
          columnNumber: 4,
        });
        throw new TypeError('Failed to fetch');
      }
      return sseResponse([{
        event: 'answer',
        data: { title: `Title ${requests.length}`, answer: `Answered ${body.question}`, session: 'omp-session-1', items: [] },
      }]);
    },
  });
  await v.detectEngine();

  const choose = (selector, thinking) => {
    v.$('#ask-model').click();
    v.$(`[data-model="${selector}"]`).click();
    v.$(`[data-thinking="${thinking}"]`).click();
    v.$('[data-apply]').click();
  };

  choose('ollama/gemma4:26b', 'high');
  v.$('#ask-input').value = 'Why did Ollama fail?';
  await v.submitAsk();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], { question: 'Why did Ollama fail?', mode: 'ask', session: null, model: 'ollama/gemma4:26b', thinking: 'high' });
  const diag = Object.fromEntries(v.$$('dt').map((dt, i) => [dt.textContent, v.$$('dd')[i]?.textContent]));
  assert.equal(diag['Model selector'], 'ollama/gemma4:26b');
  assert.equal(diag['Thinking'], 'high');
  assert.equal(diag['Endpoint override'], 'OLLAMA_BASE_URL: https://ollama.example:11434/v1');
  assert.equal(diag['CSP blocked URI'], 'wasm-eval');
  assert.equal(diag['CSP source URL'], 'https://ollama.example:11434/v1/runtime.js');
  assert.doesNotMatch(v.$('#ask-sheet').textContent, /secret|hide|part/);

  assert.equal(v.$('#ask-model').disabled, false, 'model settings trigger stays enabled after a failed Ask');
  choose('scope/model-a', 'low');
  assert.equal(v.$('#ask-model').textContent, 'Model A · Thinking: low');
  v.$('#ask-input').value = 'How do refunds work?';
  await v.submitAsk();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { question: 'How do refunds work?', mode: 'ask', session: null, model: 'scope/model-a', thinking: 'low' });
  assert.equal(v.askState.session, 'omp-session-1');

  assert.equal(v.$('#ask-model').disabled, false, 'model settings trigger stays enabled after a successful Ask');
  choose('scope/model-b', 'medium');
  assert.equal(v.$('#ask-model').textContent, 'Model B · Thinking: medium');
  v.$('#ask-input').value = 'Who can ask for one?';
  await v.submitAsk();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2], { question: 'Who can ask for one?', mode: 'ask', session: 'omp-session-1', model: 'scope/model-b', thinking: 'medium' });
});


test('OMP model discovery and first Ask leave the user config unchanged', async () => {
  const home = path.join(root, 'omp-home');
  const config = path.join(home, '.omp', 'agent', 'settings.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  const sentinel = Buffer.from('{"defaultModel":"sentinel/model"}\n');
  fs.writeFileSync(config, sentinel);
  fs.writeFileSync(path.join(root, '.fake-omp-models.json'), JSON.stringify([
    { provider: 'scope', id: 'model-a', selector: 'scope/model-a', name: 'Model A' },
  ]));
  const s = await serve({
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
  });
  assert.equal(s.page.engine, 'omp');
  assert.deepEqual(s.page.models, [{ provider: 'scope', id: 'model-a', selector: 'scope/model-a', name: 'Model A', thinking: [] }]);
  const [answer] = pick(await ask(s, 'How do refunds work?', undefined, 'scope/model-a'), 'answer');
  assert.ok(answer);
  assert.deepEqual(fs.readFileSync(config), sentinel);
  const call = s.calls()[0];
  assert.deepEqual(call.args.slice(call.args.indexOf('--model'), call.args.indexOf('--model') + 2), ['--model', 'scope/model-a']);
});



test('with only OMP installed, Ask parses JSONL and uses a read-only ephemeral run', async () => {
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
    OMPCODE: '1', PI_SESSION_ID: 'outer-session', PI_SESSION_FILE: '/tmp/outer.jsonl',
    PI_TOOL_CALL_ID: 'outer-tool', PI_TERMINAL_OWNER_PID: '123',
  });
  assert.equal(s.page.engine, 'omp');
  assert.equal(s.page.cli, true);

  const [answer] = pick(await ask(s, 'How do refunds work?'), 'answer');
  assert.equal(answer.title, 'Refunds');
  assert.equal(answer.answer, 'Refunds go through [[f:shop-api/routes/orders.js]].');
  assert.deepEqual(answer.items.map((i) => i.id), ['f:shop-api/routes/orders.js']);
  const call = s.calls()[0];
  assert.match(answer.session, /^[0-9a-f]{16}$/);
  assert.ok(!call.args.includes('--model'), 'OMP default must omit --model');
  const flag = (name) => call.args[call.args.indexOf(name) + 1];
  assert.ok(call.args.includes('-p'));
  assert.ok(call.args.includes('--mode=json'));
  assert.ok(call.args.includes('--no-session'));
  assert.equal(flag('--tools'), 'read,grep,glob');
  assert.equal(flag('--approval-mode'), 'always-ask');
  for (const arg of ['--no-context-files', '--no-skills', '--no-rules', '--no-extensions']) assert.ok(call.args.includes(arg));
  assert.equal(fs.realpathSync(flag('--cwd')), fs.realpathSync(root));
  assert.match(call.input, /How do refunds work\?/);
  assert.match(call.input, /node floorplan\/query\.mjs/);
  assert.deepEqual(call.env, {});
});

test('the omp CLI flags select OMP directly and OMP follow-ups carry prior turns', async () => {
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
  }, ['--engine', 'omp', '--omp', path.join(FAKE, 'fake-omp.mjs')]);
  assert.equal(s.page.engine, 'omp');
  const [first] = pick(await ask(s, 'How do refunds work?'), 'answer');
  const [second] = pick(await ask(s, 'Who can ask for one?', first.session), 'answer');
  assert.equal(second.session, first.session);
  const calls = s.calls();
  assert.match(calls[1].input, /Earlier in this conversation:\nQ: How do refunds work\?/);
  assert.match(calls[1].input, /A: Refunds go through/);
});

test('an OMP run that cannot reach a model reports failure rather than an empty answer', async () => {
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
  });
  const [failure] = pick(await ask(s, 'SIGNED-OUT question'), 'failure');
  assert.equal(failure.code, 'cli_error');
  assert.equal(pick(await ask(s, 'SIGNED-OUT again'), 'answer').length, 0);
});

test('failed Ollama Ask exposes redacted diagnostics without endpoint credentials or secrets', async () => {
  fs.writeFileSync(path.join(root, '.fake-omp-models.json'), JSON.stringify([
    { provider: 'ollama', id: 'gemma4:26b', selector: 'ollama/gemma4:26b', name: 'Gemma 4 26B', thinking: ['high'] },
  ]));
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
    FLOORPLAN_MODEL: 'ollama/gemma4:26b',
    OLLAMA_BASE_URL: 'https://user:topsecret@ollama.example:11434/v1?token=private#fragment',
    OLLAMA_HOST: 'http://ignored.example',
    OLLAMA_CONTEXT_LENGTH: '32768',
    OLLAMA_API_KEY: 'never-display-this',
  });
  assert.deepEqual(s.page.ollama, {
    endpoint: { source: 'OLLAMA_BASE_URL', value: 'https://ollama.example:11434/v1' },
    contextLength: '32768',
    apiKeySet: true,
    defaultEndpoint: 'http://127.0.0.1:11434',
    note: 'No env override means OMP may use explicit provider config.',
  });
  const [failure] = pick(await ask(s, 'SIGNED-OUT question', undefined, 'ollama/gemma4:26b', 'high'), 'failure');
  assert.equal(failure.ollama.model, 'ollama/gemma4:26b');
  assert.equal(failure.ollama.thinking, 'high');
  assert.equal(failure.ollama.version, 'omp 19.4.1-test');
  assert.deepEqual(failure.ollama.environment, s.page.ollama);
  const [flagFailure] = pick(await ask(s, 'SIGNED-OUT question'), 'failure');
  assert.equal(flagFailure.ollama?.model, 'ollama/gemma4:26b');
  assert.deepEqual(flagFailure.ollama?.environment, s.page.ollama);
  assert.doesNotMatch(JSON.stringify({ page: s.page, failure, flagFailure }), /topsecret|private|fragment|never-display-this|user:/);
});

test('Ollama diagnostics identify no env override and ignore invalid context length', async () => {
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
    OLLAMA_BASE_URL: '',
    OLLAMA_HOST: '',
    OLLAMA_CONTEXT_LENGTH: '0',
    OLLAMA_API_KEY: '',
  });
  assert.deepEqual(s.page.ollama, {
    endpoint: null,
    contextLength: null,
    apiKeySet: false,
    defaultEndpoint: 'http://127.0.0.1:11434',
    note: 'No env override means OMP may use explicit provider config.',
  });
  const [failure] = pick(await ask(s, 'SIGNED-OUT question', undefined, 'ollama/gemma4:26b'), 'failure');
  assert.equal(failure.ollama.environment.endpoint, null);
});

test('Ollama diagnostics use OLLAMA_HOST when BASE_URL is absent and redact URL secrets', async () => {
  const s = await serve({
    FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'),
    FLOORPLAN_CODEX: path.join(root, 'no-such-cli'),
    FLOORPLAN_OMP: path.join(FAKE, 'fake-omp.mjs'),
    OLLAMA_BASE_URL: '',
    OLLAMA_HOST: 'http://user:hostsecret@ollama.local:11434/api?key=hidden#discard',
    OLLAMA_API_KEY: 'hostsecret',
  });
  assert.deepEqual(s.page.ollama.endpoint, { source: 'OLLAMA_HOST', value: 'http://ollama.local:11434/api' });
  assert.doesNotMatch(JSON.stringify(s.page.ollama), /hostsecret|hidden|discard|user:/);
});
test('open.mjs forwards OMP engine and binary options to the map server', () => {
  const project = shopApp();
  const port = 41000 + Math.floor(Math.random() * 10000);
  try {
    run('scan.mjs', project);
    run('build.mjs', project, '--no-claude-md', '--agent', 'omp');
    const output = run('open.mjs', project, '--no-open', '--port', String(port), '--engine', 'omp', '--omp', path.join(FAKE, 'fake-omp.mjs'));
    assert.match(output, /ASK  works: questions run through omp \(omp 19\.4\.1-test\)/);
  } finally {
    try { execFileSync(process.execPath, [path.join(project, 'floorplan', 'serve.mjs'), '--stop'], { stdio: 'ignore' }); } catch {}
    cleanup(project);
  }
});


test('with only Codex installed, questions run through Codex, read-only and out of its history', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  assert.equal(s.page.engine, 'codex');
  assert.equal(s.page.cli, true);

  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Searching the map for "refund"', 'Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.title, 'Refunds');
  assert.deepEqual(answer.items.map((i) => i.id), ['f:shop-api/routes/orders.js']);
  assert.match(answer.session, /^[0-9a-f]{16}$/);

  const [call] = s.calls();
  const flag = (name) => call.args[call.args.indexOf(name) + 1];
  assert.equal(call.args[0], 'exec');
  assert.equal(flag('--sandbox'), 'read-only');
  assert.ok(call.args.includes('--ephemeral'), 'nothing is saved to the Codex history');
  // Node runs serve.mjs from its real path, and on macOS the temp folder /var/… is really /private/var/…
  assert.equal(fs.realpathSync(flag('-C')), fs.realpathSync(root));
  assert.match(call.input, /How do refunds work\?/);
  assert.match(call.input, /node floorplan\/query\.mjs/);
});

test('Codex gets an answer schema it accepts: every property required, nothing extra', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  await ask(s, 'What is this?');
  const { schema } = s.calls()[0];
  const check = (node, where) => {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, where);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), where);
      for (const [k, v] of Object.entries(node.properties)) check(v, `${where}.${k}`);
    }
    if (node.type === 'array') check(node.items, `${where}[]`);
  };
  check(schema, 'answer');
  assert.ok(schema.required.includes('steps') && schema.required.includes('followups'));
});

test('a Codex follow-up carries the conversation so far', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  const [first] = pick(await ask(s, 'How do refunds work?'), 'answer');
  const [second] = pick(await ask(s, 'Who can ask for one?', first.session), 'answer');
  assert.equal(second.session, first.session);
  const calls = s.calls();
  assert.doesNotMatch(calls[0].input, /Earlier in this conversation/);
  assert.match(calls[1].input, /Earlier in this conversation:\nQ: How do refunds work\?\nA: Refunds go through/);
  // an unknown session starts a fresh conversation
  const [other] = pick(await ask(s, 'Start over', 'not-a-session'), 'answer');
  assert.notEqual(other.session, first.session);
  assert.doesNotMatch(s.calls()[2].input, /Earlier in this conversation/);
});

test('a signed-out Codex says so, so the map can tell the person to sign in', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  const [failure] = pick(await ask(s, 'SIGNED-OUT question'), 'failure');
  assert.equal(failure.code, 'not_logged_in');
  assert.equal(pick(await ask(s, 'SIGNED-OUT again'), 'answer').length, 0);
});

test('the Claude Code CLI comes first for a map Claude built, with read-only tools, and follow-ups resume', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  assert.equal(s.page.engine, 'claude');
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Reading the map overview', 'Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.session, 'test-session');
  await ask(s, 'And then?', answer.session);
  const [first, second] = s.calls();
  assert.ok(first.args.includes('-p'));
  assert.deepEqual(first.args.slice(first.args.indexOf('--allowedTools') + 1), ['Bash(node floorplan/query.mjs:*)', 'Read', 'Grep', 'Glob']);
  assert.ok(first.args.slice(first.args.indexOf('--disallowedTools') + 1).includes('Read(floorplan/index.html)'), 'the generated map page is off limits');
  // none of the person's MCP servers: the empty config arrives as one argument, exactly, on every platform
  assert.ok(first.args.includes('--strict-mcp-config'), 'only the MCP servers given here');
  assert.equal(first.args[first.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.deepEqual(JSON.parse(first.args[first.args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  assert.ok(second.args.includes('--strict-mcp-config') && second.args.includes('--mcp-config'), 'follow-ups too');
  assert.equal(first.input, 'How do refunds work?');
  assert.equal(second.args[second.args.indexOf('--resume') + 1], 'test-session');
});

test('a person with many MCP servers still gets answers: Claude Code is started with none of them', async () => {
  const s = await serve({ FAKE_MANY_MCP: '1', FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'failure'), []);
  assert.equal(pick(events, 'answer')[0]?.title, 'Refunds');
  // the same for the other kinds of request: a new guided flow
  const flow = await fetch(s.base + '/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question: 'Show checkout', mode: 'flow' }) });
  assert.doesNotMatch(await flow.text(), /Prompt is too long/);
  for (const call of s.calls()) assert.equal(call.args[call.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
});

test('--engine picks one CLI and never falls back to the other', async () => {
  const s = await serve({ FLOORPLAN_ENGINE: 'codex', FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  assert.equal(s.page.cli, false);
  assert.equal(s.page.want, 'codex');
  const [failure] = pick(await ask(s, 'Anything?'), 'failure');
  assert.equal(failure.code, 'cli_missing');
  assert.match(failure.message, /Codex not found/);
});

// Windows: a newer npm install of Claude Code has the real program at <npm>/node_modules/@anthropic-ai/claude-code/bin/claude.exe, no cli.js, and only
// shell shims beside it (the extensionless "claude" that `where claude` lists first, and claude.cmd), which can't be spawned. The server must use the real program.
test('on Windows, a Claude Code npm install with only bin/claude.exe is found and run (not the shell shim)', { skip: process.platform !== 'win32' }, async () => {
  const npm = path.join(root, 'fake-npm');
  const pkg = path.join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(npm, 'claude'), '#!/bin/sh\n'); // the shim: a text file that can't be run
  const fakeExe = path.join(pkg, 'claude.exe');
  fs.copyFileSync(process.execPath, fakeExe); // a program that answers --version (a copy, not a link: a link can't be removed afterwards on some Windows runners)
  fs.chmodSync(fakeExe, 0o666); // the copy keeps Node's read-only flag, which stops the folder being cleaned up
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(npm, 'claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  assert.equal(s.page.engine, 'claude');
  assert.equal(s.page.version, process.version);
});
