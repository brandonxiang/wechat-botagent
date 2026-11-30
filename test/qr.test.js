import test from 'node:test';
import assert from 'node:assert/strict';
import { showQR } from '../src/qr.js';

const link = 'https://liteapp.weixin.qq.com/q/example?data=%2F%2B%3D';

test('normal login displays the QR code and the exact WeChat link', () => {
  const lines = [];
  showQR(link, { print: line => lines.push(line), render: (content, options, done) => {
    assert.equal(content, link);
    assert.equal(options.small, true);
    done('qr-image');
  } });
  assert.ok(lines.includes('qr-image'));
  assert.ok(lines.includes(link));
});

test('--qr-link skips rendering and retains the browser link', () => {
  const lines = [];
  showQR(link, { linkOnly: true, print: line => lines.push(line), render: () => assert.fail('must not render') });
  assert.ok(lines.includes(link));
  assert.ok(lines.some(line => line.includes('保持此终端运行')));
});

test('QR rendering failure falls back to the link; non-links are not printed', () => {
  const lines = [];
  showQR(link, { print: line => lines.push(line), render: () => { throw new Error('render unavailable'); } });
  assert.ok(lines.includes(link));
  assert.throws(() => showQR(`${link}\nextra`, { linkOnly: true, print: () => assert.fail('must not print invalid link') }), /未返回/);
  assert.throws(() => showQR('opaque-qr-data', { linkOnly: true }), /未返回/);
});
