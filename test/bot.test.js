import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot, splitText } from '../src/bot.js';
import { SessionExpired } from '../src/ilink.js';

const signal = () => new AbortController().signal;
const incoming = (from, group, id, text) => ({
  from_user_id: from, group_id: group, client_id: id, context_token: 'route', message_type: 1,
  item_list: [{ type: 1, text_item: { text } }],
});

test('owner-only text routing, /new, persisted dedup and cursor', async () => {
  const prompts = [], replies = [];
  let saved;
  const bot = new Bot({ ownerID: 'owner', transport: { reply: async (msg, text) => replies.push([msg.from_user_id, msg.context_token, text]) },
    agent: { run: async (session, text) => { prompts.push([session, text]); return 'reply'; } },
    save: async state => { saved = structuredClone(state); },
  });
  const updates = { get_updates_buf: 'next', msgs: [null,
    incoming('other', '', 'reject1', 'do not send'), incoming('owner', 'group', 'reject2', 'do not send'),
    incoming('owner', '', 'a', 'prompt one'), incoming('owner', '', 'a', 'duplicate'),
    incoming('owner', '', 'b', '/new'), incoming('owner', '', 'c', 'prompt two'),
  ] };
  await bot.handle({ session: 'original', cursor: '', recent: [] }, updates, signal());
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[0], ['original', 'prompt one']);
  assert.notEqual(prompts[1][0], 'original');
  assert.equal(prompts[1][1], 'prompt two');
  assert.deepEqual(replies[0], ['owner', 'route', 'reply']);
  assert.equal(replies.length, 3);
  assert.equal(saved.session, prompts[1][0]);
  assert.equal(saved.cursor, 'next');
  assert.equal(saved.recent.length, 3);
  await bot.handle(saved, updates, signal());
  assert.equal(replies.length, 3);
});

test('poll loop passes the persisted cursor and stops on expired login', async () => {
  const cursors = [], replies = [];
  const bot = new Bot({ ownerID: 'owner', transport: {
    async poll(cursor) {
      cursors.push(cursor);
      if (cursors.length > 1) throw new SessionExpired();
      return { get_updates_buf: 'new-cursor', msgs: [incoming('owner', '', 'a', '/status')] };
    },
    async reply(msg, text) { replies.push(text); },
  }, save: async () => {} });
  await assert.rejects(bot.run({ session: 'saved', cursor: 'saved-cursor', recent: [] }, signal()), SessionExpired);
  assert.deepEqual(cursors, ['saved-cursor', 'new-cursor']);
  assert.match(replies[0], /Agent：Pi/);
});

test('Unicode splitting preserves characters and caps reply length', () => {
  const text = '中文🙂'.repeat(1300);
  const parts = splitText(text);
  assert.equal(parts.length, 3);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(part => Array.from(part).length <= 1500));
  const truncated = splitText(text.repeat(5));
  assert.equal(truncated.length, 12);
  assert.match(truncated.at(-1), /回复已截断/);
});
