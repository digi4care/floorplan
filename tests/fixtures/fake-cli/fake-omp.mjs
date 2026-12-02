// Stands in for `omp` in tests: records the invocation and emits the JSONL events from print mode.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === 'models' && args[1] === '--json') {
  const file = new URL('.fake-omp-models.json', `file://${process.cwd()}/`);
  console.log(fs.readFileSync(file, 'utf8'));
  process.exit(0);
}
if (args[0] === '--version') { console.log('omp 19.4.1-test'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const env = Object.fromEntries(['OMPCODE', 'PI_SESSION_ID', 'PI_SESSION_FILE', 'PI_TOOL_CALL_ID', 'PI_TERMINAL_OWNER_PID']
    .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input, env }) + '\n');
  const out = (event) => console.log(JSON.stringify(event));
  const say = (text) => out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
  out({ type: 'session', version: 3, id: 'fake-session', cwd: process.cwd() });
  out({ type: 'agent_start' });
  out({ type: 'turn_start' });
  if (input.includes('SIGNED-OUT')) {
    say('The refund lookup is running.');
    out({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'The refund lookup is running.' }] }], isTerminal: false });
    say('Checking the signed-in profile.');
    out({ type: 'error', message: 'No model available for this profile.' });
    out({ type: 'agent_end', messages: [], isTerminal: true });
    return;
  }
  out({ type: 'tool_start', name: 'read' });
  say('Let me check the refund route.');
  let answer = JSON.stringify({
    title: 'Refunds', answer: 'Refunds go through [[f:shop-api/routes/orders.js]].',
    items: [{ id: 'f:shop-api/routes/orders.js', note: 'Holds the refund endpoint.' }], steps: [], followups: ['Who can ask for one?'],
  });
  if (process.env.FAKE_CHANGES) {
    const replies = JSON.parse(fs.readFileSync(process.env.FAKE_CHANGES, 'utf8'));
    const countFile = process.env.FAKE_CHANGES + '.n';
    const count = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
    answer = typeof replies[Math.min(count, replies.length - 1)] === 'string'
      ? replies[Math.min(count, replies.length - 1)]
      : JSON.stringify(replies[Math.min(count, replies.length - 1)]);
    fs.writeFileSync(countFile, String(count + 1));
  }
  say(answer);
  out({ type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Refunds go through [[f:shop-api/routes/orders.js]].' }] } });
  out({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: answer }] }], isTerminal: true });
});
