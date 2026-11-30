import test from 'node:test';
import assert from 'node:assert/strict';
import { Bot, splitText } from '../src/bot.js';
import { SessionExpired } from '../src/ilink.js';
import { validateState } from '../src/local.js';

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

test('project commands are owner-only, persist selection, and route Pi to the selected workspace', async () => {
  const replies = [], prompts = [];
  let saved, scans = 0;
  let projects = [{ name: 'alpha', path: '/private/alpha' }, { name: 'beta', path: '/private/beta' }];
  const options = { ownerID: 'owner', transport: { reply: async (_, text) => replies.push(text) },
    agent: { run: async (session, text, _, workspace) => { prompts.push({ session, text, workspace }); return 'reply'; } },
    projects: async () => { scans++; return projects; },
    save: async state => { saved = structuredClone(state); },
  };
  let bot = new Bot(options);
  await bot.handle(validateState({}), { msgs: [
    incoming('other', '', '1', '/project-list'), incoming('owner', 'group', '2', '/new 1'),
    incoming('owner', '', '3', '/project-list'), incoming('owner', '', '4', '/new 2'),
    incoming('owner', '', '5', '/new /private/unregistered'),
  ] }, signal());
  assert.equal(scans, 3);
  assert.equal(replies.length, 3);
  assert.match(replies[0], /1\. alpha\n2\. beta/);
  assert.doesNotMatch(replies.join('\n'), /\/private/);
  assert.match(replies[1], /beta/);
  assert.match(replies[2], /未找到/);
  assert.equal(saved.workspace, '/private/beta');
  assert.deepEqual(prompts, []);

  bot = new Bot(options);
  const restored = validateState(saved);
  const session = restored.session;
  await bot.handle(restored, { msgs: [incoming('owner', '', '6', 'continue'), incoming('owner', '', '7', '/new')] }, signal());
  assert.deepEqual(prompts[0], { session, text: 'continue', workspace: '/private/beta' });
  assert.notEqual(saved.session, session);
  assert.equal(saved.workspace, '/private/beta');

  projects = [projects[0]];
  await bot.handle(restored, { msgs: [incoming('owner', '', '8', 'blocked'), incoming('owner', '', '9', '/new alpha'),
    incoming('owner', '', '10', '/new --default'), incoming('owner', '', '11', 'default prompt')] }, signal());
  assert.match(replies[5], /当前项目已不在列表中/);
  assert.match(replies[6], /alpha/);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].workspace, undefined);
  assert.equal(saved.workspace, undefined);
});

test('invalid project config fails closed without leaking paths or blocking the default workspace', async () => {
  const bot = new Bot({ ownerID: 'owner', projects: async () => { throw new Error('/private/config.json'); },
    agent: { run: async () => 'default reply' }, log: () => {} });
  const state = validateState({ workspace: '/private/project' });
  const result = await bot.answer(state, '/project-list', signal());
  assert.match(result, /无法加载/);
  assert.doesNotMatch(result, /\/private/);
  assert.match(await bot.answer(state, 'prompt', signal()), /无法加载/);
  await bot.answer(state, '/new --default', signal());
  assert.equal(await bot.answer(state, 'prompt', signal()), 'default reply');
});

test('switches between existing Threads and restores each session and workspace after reload', async () => {
  const original = '461c1323-3c27-46a1-95e5-b734cbe7c341';
  const workspace = '/private/alpha';
  const prompts = [], replies = [];
  let saved;
  const options = { ownerID: 'owner', projects: async () => [{ name: 'alpha', path: workspace }],
    agent: { run: async (session, text, _, cwd) => { prompts.push([session, text, cwd]); return 'reply'; } },
    transport: { reply: async (_, text) => replies.push([text, saved?.session]) },
    save: async state => { saved = JSON.parse(JSON.stringify(state)); },
  };
  const legacy = validateState({ session: original, cursor: 'cursor' });
  await new Bot(options).handle(legacy, { msgs: [
    incoming('owner', '', '1', '/new alpha'), incoming('other', '', '2', '/thread 1'),
    incoming('owner', 'group', '3', '/thread 1'), incoming('owner', '', '4', '/thread'),
    incoming('owner', '', '5', '/thread 999'), incoming('owner', '', '6', 'project prompt'),
  ] }, signal());
  const second = saved.session;
  assert.notEqual(second, original);
  assert.equal(saved.threads.length, 2);
  assert.match(replies[1][0], /1\. 默认工作区\n2\. alpha（当前）/);
  assert.doesNotMatch(replies[1][0], /\/private/);
  assert.match(replies[2][0], /未找到/);
  assert.deepEqual(prompts[0], [second, 'project prompt', workspace]);

  await new Bot(options).handle(validateState(saved), { msgs: [
    incoming('owner', '', '7', '/thread 1'), incoming('owner', '', '8', 'resume default'),
    incoming('owner', '', '9', '/thread 2'), incoming('owner', '', '10', 'resume project'),
    incoming('owner', '', '11', '/status'),
  ] }, signal());
  assert.deepEqual(prompts.slice(1), [[original, 'resume default', undefined], [second, 'resume project', workspace]]);
  assert.deepEqual(replies[4], ['已切换到 Thread 1。', original]);
  assert.deepEqual(replies[6], ['已切换到 Thread 2。', second]);
  assert.match(replies[8][0], /Thread：2/);
  assert.equal(saved.threads.length, 2);
  assert.equal(saved.cursor, 'cursor');
  assert.throws(() => validateState({ ...saved, threads: [{ session: original }] }), /Thread 记录无效/);
  assert.throws(() => validateState({ ...saved, threads: [...saved.threads, saved.threads[0]] }), /Thread 记录无效/);
});

test('renames only the active Thread, saves before replying, and keeps its session and workspace', async () => {
  const session = '461c1323-3c27-46a1-95e5-b734cbe7c341';
  const workspace = '/private/alpha';
  const state = validateState({ session, workspace });
  const replies = [];
  let saved;
  const options = { ownerID: 'owner', projects: async () => [{ name: 'alpha', path: workspace }],
    agent: { run: async () => assert.fail('rename must not call Pi') },
    save: async state => { saved = JSON.parse(JSON.stringify(state)); },
    transport: { reply: async (_, text) => replies.push([text, saved?.threads[0].name]) },
  };
  const bot = new Bot(options);
  await bot.handle(state, { msgs: [
    incoming('other', '', '', '/thread rename ignored'), incoming('owner', 'group', '', '/thread rename ignored'),
    incoming('owner', '', '', '/thread rename 登录问题 排查'),
  ] }, signal());
  assert.deepEqual(replies, [['Thread 1 已命名为「登录问题 排查」。', '登录问题 排查']]);
  assert.deepEqual(saved.threads, [{ session, workspace, name: '登录问题 排查' }]);
  assert.equal(saved.session, session);
  assert.equal(saved.workspace, workspace);
  const restored = validateState(saved);
  const reloaded = new Bot(options);
  assert.match(await reloaded.answer(restored, '/thread', signal()), /1\. 「登录问题 排查」 · alpha（当前）/);
  await reloaded.answer(restored, '/new --default', signal());
  assert.match(await reloaded.answer(restored, '/thread rename', signal()), /用法/);
  assert.match(await reloaded.answer(restored, '/thread rename first\nsecond', signal()), /须为单行/);
  assert.match(await reloaded.answer(restored, `/thread rename ${'🙂'.repeat(61)}`, signal()), /最多 60/);
  assert.equal(restored.threads[1].name, undefined);
  await reloaded.answer(restored, '/thread rename 另一个会话', signal());
  await reloaded.answer(restored, '/thread 1', signal());
  assert.equal(restored.session, session);
  assert.deepEqual(restored.threads.map(thread => thread.name), ['登录问题 排查', '另一个会话']);
});

test('switching to a Thread does not bypass project registration', async () => {
  const bot = new Bot({ ownerID: 'owner', projects: async () => [],
    agent: { run: async () => assert.fail('must not call Pi') } });
  const previous = { session: '461c1323-3c27-46a1-95e5-b734cbe7c341', workspace: '/private/removed' };
  const current = { session: '461c1323-3c27-46a1-95e5-b734cbe7c342' };
  const state = validateState({ ...current, threads: [previous, current] });
  assert.equal(await bot.answer(state, '/thread 1', signal()), '已切换到 Thread 1。');
  assert.match(await bot.answer(state, 'prompt', signal()), /当前项目已不在列表中/);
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
