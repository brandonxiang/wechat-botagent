import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, loadReceiverState, save, validateReceiverConfig } from '../src/local.js';
import { NativeAgent } from '../src/native-agent.js';

const session = '461c1323-3c27-46a1-95e5-b734cbe7c341';
const nativeID = 'a7807b70-c8c9-47fc-805b-c2d5e77c4c61';

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-native-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

for (const receiver of ['claude', 'codex']) {
  test(`${receiver} receives only stdin, is restricted and resumes the bound session after restart`, async t => {
    const dir = await temp(t);
    const command = join(dir, 'agent');
    const project = join(dir, 'selected');
    await mkdir(project);
    await writeFile(command, `#!${process.execPath}
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
const modelFlag = args.indexOf('--model');
assert.equal(args[modelFlag + 1], 'mock-model');
assert.equal(process.cwd(), ${JSON.stringify(project)});
assert.ok(!args.some(arg => arg.startsWith('@private')));
const prompt = require('node:fs').readFileSync(0, 'utf8');
assert.match(prompt, /^@private-(new|resume|mismatch|failure)$/);
const id = prompt.endsWith('mismatch') ? '6c108fb3-83c6-4350-a7d1-a0eed00528d5' : '${nativeID}';
const log = event => console.log(JSON.stringify(event));
if ('${receiver}' === 'claude') {
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.deepEqual(args.slice(modelFlag + 2), prompt.endsWith('new') ? [] : ['--resume', '${nativeID}']);
  log({ type: 'result', is_error: prompt.endsWith('failure'), session_id: id, result: 'reply: ' + prompt });
} else {
  assert.deepEqual(args.slice(0, 4), ['--ask-for-approval', 'never', 'exec', '--ignore-user-config']);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.ok(args.includes('shell_tool') && args.includes('unified_exec') && args.includes('hooks'));
  assert.ok(args.includes('mcp_servers={}') && args.includes('web_search="disabled"'));
  assert.deepEqual(args.slice(modelFlag + 2), prompt.endsWith('new') ? ['-'] : ['resume', '${nativeID}', '-']);
  log({ type: 'thread.started', thread_id: id });
  log({ type: 'item.completed', item: { type: 'reasoning', text: 'not shown' } });
  log({ type: 'item.completed', item: { type: 'agent_message', text: 'reply: ' + prompt } });
  log({ type: prompt.endsWith('failure') ? 'turn.failed' : 'turn.completed' });
}
`, { mode: 0o700 });
    const cfg = { command, model: 'mock-model', workspace: dir, sessionDir: dir, receiver };
    assert.equal(await new NativeAgent(cfg).run(session, '@private-new', undefined, project), 'reply: @private-new');
    assert.deepEqual(await load(join(dir, `${session}.json`)), { id: nativeID, cwd: project });
    const reloaded = new NativeAgent(cfg);
    assert.equal(await reloaded.run(session, '@private-resume', undefined, project), 'reply: @private-resume');
    await assert.rejects(reloaded.run(session, '@private-mismatch', undefined, project), /未返回有效回复/);
    await assert.rejects(reloaded.run(session, '@private-failure', undefined, project), /未返回有效回复/);
    await assert.rejects(reloaded.run(session, '@private-resume'), /工作区已变化/);
    assert.deepEqual(await load(join(dir, `${session}.json`)), { id: nativeID, cwd: project });
  });
}

test('the active receiver uses its own executable, model and tool policy', async t => {
  const workspace = await temp(t);
  const config = { workspace, read_tools: true, pi_command: process.execPath, model: 'provider/pi',
    claude_command: process.execPath, claude_model: 'sonnet', codex_command: process.execPath, codex_model: 'codex-model' };
  const pi = await validateReceiverConfig(config);
  assert.equal(pi.receiver, 'pi');
  assert.equal(pi.model, 'provider/pi');
  assert.equal(pi.readTools, true);
  for (const [receiver, model] of [['claude', 'sonnet'], ['codex', 'codex-model']]) {
    const active = await validateReceiverConfig({ ...config, receiver, pi_command: 'does-not-exist' });
    assert.equal(active.receiver, receiver);
    assert.equal(active.model, model);
    assert.equal(active.command, process.execPath);
    assert.equal(active.readTools, false);
  }
  await assert.rejects(validateReceiverConfig({ ...config, receiver: 'unknown' }), /receiver/);
});

test('switching receivers keeps session histories separate and preserves account-wide cursor and dedup', async t => {
  const path = join(await temp(t), 'state.json');
  const recent = ['a'.repeat(64)];
  await save(path, { session, cursor: 'legacy-cursor', recent, threads: [{ session, name: 'legacy Pi' }] });
  const claude = await loadReceiverState(path, 'claude');
  assert.deepEqual(claude.state, { session: '', cursor: 'legacy-cursor', recent });
  await claude.saveState({ session: nativeID, cursor: 'claude-cursor', recent });
  const codex = await loadReceiverState(path, 'codex');
  assert.deepEqual(codex.state, { session: '', cursor: 'claude-cursor', recent });
  await codex.saveState({ session, cursor: 'codex-cursor', recent });
  const pi = await loadReceiverState(path, 'pi');
  assert.deepEqual(pi.state, { session, cursor: 'codex-cursor', recent, threads: [{ session, name: 'legacy Pi' }] });
  await pi.saveState({ ...pi.state, cursor: 'pi-cursor' });
  assert.deepEqual((await loadReceiverState(path, 'claude')).state, { session: nativeID, cursor: 'pi-cursor', recent });
  assert.deepEqual((await loadReceiverState(path, 'codex')).state, { session, cursor: 'pi-cursor', recent });
});
