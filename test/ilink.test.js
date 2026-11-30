import test from 'node:test';
import assert from 'node:assert/strict';
import { ILinkClient, login, messageKey, SessionExpired, validateURL } from '../src/ilink.js';

const base = 'https://ilinkai.weixin.qq.com';
const account = { token: 'test-token', bot_id: 'bot', owner_id: 'owner', base_url: base };
const signal = () => new AbortController().signal;

test('poll and reply preserve routing and uint64 message IDs', async () => {
  let calls = 0;
  const client = new ILinkClient(account, async (url, request) => {
    calls++;
    assert.equal(url.origin, base);
    assert.equal(request.redirect, 'manual');
    assert.equal(request.headers.Authorization, 'Bearer test-token');
    assert.equal(request.headers.AuthorizationType, 'ilink_bot_token');
    assert.equal(request.headers['iLink-App-Id'], 'bot');
    const body = JSON.parse(request.body);
    assert.match(body.base_info.bot_agent, /^wechat-botagent\//);
    if (calls === 1) {
      assert.equal(url.pathname, '/ilink/bot/getupdates');
      assert.equal(body.get_updates_buf, 'previous');
      return new Response('{"get_updates_buf":"next","msgs":[{"message_id":18446744073709551615,"from_user_id":"owner","context_token":"context"}]}');
    }
    assert.equal(url.pathname, '/ilink/bot/sendmessage');
    assert.equal(body.msg.to_user_id, 'owner');
    assert.equal(body.msg.context_token, 'context');
    assert.equal(body.msg.message_state, 2);
    assert.equal(body.msg.item_list[0].text_item.text, '你好');
    return Response.json({ ret: 0 });
  });
  const result = await client.poll('previous', 100, signal());
  assert.equal(result.get_updates_buf, 'next');
  assert.equal(messageKey(result.msgs[0]), 'message:18446744073709551615');
  await client.reply(result.msgs[0], '你好', signal());
  assert.equal(calls, 2);
});

test('QR login requests the phone verification code when required', async () => {
  const steps = [];
  const result = await login({
    signal: signal(),
    display: qr => steps.push(qr),
    verify: async () => { steps.push('verify'); return '012345'; },
    fetchImpl: async (url, request) => {
      assert.equal(url.origin, base);
      assert.equal(request.headers.Authorization, undefined);
      if (url.pathname.endsWith('/get_bot_qrcode')) {
        assert.equal(url.searchParams.get('bot_type'), '3');
        assert.equal(request.method, 'POST');
        assert.deepEqual(JSON.parse(request.body), { local_token_list: [] });
        return Response.json({ qrcode: 'login-key', qrcode_img_content: 'scan-me' });
      }
      assert.equal(url.pathname, '/ilink/bot/get_qrcode_status');
      assert.equal(url.searchParams.get('qrcode'), 'login-key');
      assert.equal(request.method, 'GET');
      if (!url.searchParams.has('verify_code')) return Response.json({ status: 'need_verifycode' });
      assert.equal(url.searchParams.get('verify_code'), '012345');
      return Response.json({ status: 'confirmed', bot_token: 'test-token', ilink_bot_id: 'bot', ilink_user_id: 'owner' });
    },
  });
  assert.deepEqual(result, account);
  assert.deepEqual(steps, ['scan-me', 'verify']);
});

test('reject external API hosts and HTTP redirects; detect session expiry', async () => {
  for (const url of ['http://weixin.qq.com', 'https://evilweixin.qq.com', 'https://weixin.qq.com.example.org', 'https://weixin.qq.com@evil.example', `${base}:443`, `${base}/path`, `${base}?q=1`]) {
    assert.throws(() => validateURL(url));
  }
  assert.equal(validateURL(`${base}/`), base);
  const redirect = new ILinkClient(account, async () => Response.redirect('https://example.com/secret'));
  await assert.rejects(redirect.poll('', 100, signal()), err => /微信 HTTP 302/.test(err.message) && !err.message.includes('example.com'));
  const expired = new ILinkClient(account, async () => Response.json({ errcode: -14, errmsg: 'sensitive' }));
  await assert.rejects(expired.poll('', 100, signal()), SessionExpired);
});

test('login refuses an untrusted region host before following it', async () => {
  await assert.rejects(login({ display: () => {}, signal: signal(), fetchImpl: async url => {
    if (url.pathname.endsWith('/get_bot_qrcode')) return Response.json({ qrcode: 'key', qrcode_img_content: 'scan' });
    assert.equal(url.origin, base);
    return Response.json({ status: 'scaned_but_redirect', redirect_host: 'example.com' });
  } }), /weixin\.qq\.com/);
});
