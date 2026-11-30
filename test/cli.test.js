import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configPath, load } from '../src/local.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('default CLI logs in and starts in one invocation, then reuses authorization', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wechat-botagent-start-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await symlink(process.execPath, join(home, 'pi'));
  const mock = join(home, 'mock-fetch.mjs');
  await writeFile(mock, `globalThis.fetch = async (url, request) => {
  switch (url.pathname) {
    case '/ilink/bot/get_bot_qrcode':
      if (process.env.TEST_EXISTING_CONFIG === 'yes') throw new Error('unexpected login');
      return Response.json({ qrcode: 'qr-code', qrcode_img_content: 'https://liteapp.weixin.qq.com/q/test' });
    case '/ilink/bot/get_qrcode_status':
      return Response.json({ status: 'confirmed', bot_token: 'test-token', ilink_bot_id: 'bot', ilink_user_id: 'owner' });
    case '/ilink/bot/getupdates':
      if (request.headers.Authorization !== 'Bearer test-token') throw new Error('unexpected credentials');
      // Stop the polling loop immediately after the test sees the authorized request.
      return Response.json({ errcode: -14 });
    default:
      throw new Error('unexpected request: ' + url.pathname);
  }
};`);
  const env = { ...process.env, HOME: home, PATH: `${home}${delimiter}${process.env.PATH ?? ''}` };
  for (const existing of [false, true]) {
    await assert.rejects(exec(process.execPath, ['--import', mock, cli], {
      env: { ...env, TEST_EXISTING_CONFIG: existing ? 'yes' : 'no' }, timeout: 5000,
    }), err => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /开始轮询微信私聊/);
      assert.match(err.stderr, /微信登录已失效/);
      assert.doesNotMatch(err.stdout + err.stderr, /test-token/);
      if (existing) assert.doesNotMatch(err.stdout, /扫码登录成功|liteapp\.weixin\.qq\.com/);
      else assert.match(err.stdout, /https:\/\/liteapp\.weixin\.qq\.com\/q\/test[\s\S]*扫码登录成功[\s\S]*开始轮询/);
      return true;
    });
  }
  const cfg = await load(configPath(join(home, '.wechat-botagent')));
  assert.equal(cfg.account.owner_id, 'owner');
});
