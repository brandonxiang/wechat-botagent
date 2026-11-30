import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountDir, configPath, load, lock, privateDir, save, validateState } from '../src/local.js';
import { Pi } from '../src/pi.js';

const exec = promisify(execFile);
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-botagent-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Go config and state remain compatible; check-config does not use the network', async t => {
  const home = await temp(t);
  const root = join(home, '.wechat-botagent');
  await privateDir(root);
  const account = { token: 'test-token', bot_id: 'test-bot', owner_id: 'test-owner', base_url: 'https://ilinkai.weixin.qq.com' };
  const cfg = { account, workspace: root, pi_command: process.execPath, read_tools: false };
  await save(configPath(root), cfg);
  assert.equal((await lstat(configPath(root))).mode & 0o777, 0o600);
  assert.deepEqual(await load(configPath(root)), cfg);
  assert.equal(accountDir(root, account), join(root, 'accounts', createHash('sha256').update('test-bot\u0000test-owner').digest('hex')));
  assert.deepEqual(validateState({ cursor: 'cursor', session: '461c1323-3c27-46a1-95e5-b734cbe7c341', recent: null }), {
    cursor: 'cursor', session: '461c1323-3c27-46a1-95e5-b734cbe7c341', recent: [],
  });
  const dirLink = join(home, 'alias');
  await symlink(root, dirLink);
  await assert.rejects(privateDir(dirLink), /私有目录/);
  const fileLink = join(root, 'alias.json');
  await symlink(configPath(root), fileLink);
  await assert.rejects(load(fileLink), { code: 'ELOOP' });
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const { stdout } = await exec(process.execPath, [cli, 'check-config'], { env: { ...process.env, HOME: home }, timeout: 3000 });
  assert.match(stdout, /本地配置检查通过/);
  assert.doesNotMatch(stdout, /test-token/);
  await save(configPath(root), { ...cfg, projects: [{ path: '.', alias: '--default' }] });
  await assert.rejects(exec(process.execPath, [cli, 'check-config'], { env: { ...process.env, HOME: home }, timeout: 3000 }), /项目 alias/);
});

test('local lock prevents simultaneous runs and can be reacquired', async t => {
  const root = await temp(t);
  const release = await lock(root, new AbortController());
  try {
    await assert.rejects(lock(root, new AbortController()), /已有/);
  } finally {
    await release();
  }
  await (await lock(root, new AbortController()))();
});

test('Pi receives prompts only via stdin and returns the final assistant text', async t => {
  const dir = await temp(t);
  const command = join(dir, 'fake-pi');
  await writeFile(command, `#!/bin/sh
set -eu
case " $* " in *" --no-tools "*) ;; *) exit 1;; esac
case " $* " in *" --session-id test-session "*) ;; *) exit 2;; esac
case " $* " in *" @do-not-read "*) exit 3;; esac
IFS= read -r prompt || :
[ "$prompt" = @do-not-read ] || exit 4
printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"intermediate"}]}}'
printf '%s' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"thinking","text":"hidden"},{"type":"text","text":"final reply"}]}}'
`, { mode: 0o700 });
  const agent = new Pi({ command, workspace: dir, sessionDir: dir });
  assert.equal(await agent.run('test-session', '@do-not-read'), 'final reply');
});

test('Pi can run in the selected workspace without changing its tool restrictions', async t => {
  const dir = await temp(t);
  const project = join(dir, 'selected');
  await mkdir(project);
  const command = join(dir, 'fake-pi');
  await writeFile(command, `#!/bin/sh
set -eu
case " $* " in *" --no-tools "*) ;; *) exit 1;; esac
/bin/cat >/dev/null
printf '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"%s"}]}}\\n' "\${PWD##*/}"
`, { mode: 0o700 });
  const agent = new Pi({ command, workspace: dir, sessionDir: dir });
  assert.equal(await agent.run('test-session', 'prompt', undefined, project), 'selected');
});

test('Pi reports a safe local hint when provider authorization refresh fails', async t => {
  const dir = await temp(t);
  const command = join(dir, 'fake-pi');
  await writeFile(command, `#!/bin/sh
/bin/cat >/dev/null
printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"HTTP 401: failed to refresh token test-private-value","content":[]}}'
`, { mode: 0o700 });
  const agent = new Pi({ command, workspace: dir, sessionDir: dir });
  await assert.rejects(agent.run('test-session', 'prompt'), {
    message: 'Pi 模型授权刷新失败，请在本机重新登录模型服务商',
  });
});

test('aborting a Pi turn shuts down the spawned process', { timeout: 3000 }, async t => {
  const dir = await temp(t);
  const command = join(dir, 'fake-pi');
  await writeFile(command, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
  const agent = new Pi({ command, workspace: dir, sessionDir: dir });
  const controller = new AbortController();
  const turn = agent.run('test-session', 'prompt', controller.signal);
  controller.abort();
  await assert.rejects(turn, { name: 'AbortError' });
});
