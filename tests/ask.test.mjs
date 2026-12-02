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


test('OMP settings control is one accessible searchable modal with Apply, Cancel, and Default', () => {
  const viewer = fs.readFileSync(path.join(REPO, 'skills', 'floorplan', 'assets', 'viewer.html'), 'utf8');
  assert.match(viewer, /document\.createElement\('dialog'\)/);
  assert.match(viewer, /modal\.showModal\(\)/);
  assert.match(viewer, /Search models by name or ID/);
  assert.match(viewer, /data-apply/);
  assert.match(viewer, /data-cancel/);
  assert.match(viewer, /\['Default', \.\.\.variants\]/);
  assert.match(viewer, /trigger\.textContent = .+\n\s*label\(\);/);
  assert.doesNotMatch(viewer, /<select[^>]*id="ask-model"/);
  assert.match(viewer, /summary\.textContent = 'Ollama settings'/);
  assert.match(viewer, /document\.addEventListener\('securitypolicyviolation', onPolicyViolation\)/);
  assert.match(viewer, /add\('CSP effective directive', violation\.effectiveDirective\)/);
  assert.match(viewer, /add\('CSP violated directive', violation\.violatedDirective\)/);
  assert.match(viewer, /description\.textContent = value == null \|\| value === '' \? 'Not set' : String\(value\)/);
  assert.match(viewer, /safeDiagnosticUrl\(event\.blockedURI\)/);
  assert.match(viewer, /safeDiagnosticUrl\(event\.sourceFile\)/);
});
test('OMP model settings stay editable after a failed Ask and after success', () => {
  const viewer = fs.readFileSync(path.join(REPO, 'skills', 'floorplan', 'assets', 'viewer.html'), 'utf8');
  assert.match(viewer, /if \(mode === 'ask'\) \{ body\.model = askState\.model \|\| ''; body\.thinking = askState\.thinking \|\| ''; \}/);
  assert.doesNotMatch(viewer, /askState\.lockModel/);
  assert.doesNotMatch(viewer, /Model and Thinking choices are fixed for this conversation/);
  assert.doesNotMatch(viewer, /locked \? 'disabled'/);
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
  assert.doesNotMatch(JSON.stringify({ page: s.page, failure }), /topsecret|private|fragment|never-display-this|user:/);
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
