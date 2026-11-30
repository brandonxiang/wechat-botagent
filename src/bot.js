import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { messageKey, messageText, SessionExpired } from './ilink.js';
import { isThreadName, THREAD_NAME_MAX_LENGTH } from './local.js';
import { errorMessage } from './validation.js';

/** @import { ILinkClient, Updates } from './ilink.js' */
/** @import { BotState, Thread } from './local.js' */
/** @import { Pi } from './pi.js' */
/** @import { Project } from './projects.js' */
/**
 * @typedef {object} BotOptions
 * @property {string} ownerID
 * @property {string} [agentName]
 * @property {string} [model]
 * @property {Pick<ILinkClient, 'poll' | 'reply'>} transport
 * @property {Pick<Pi, 'run'>} agent
 * @property {() => Promise<Project[]>} [projects]
 * @property {(state: BotState) => Promise<void>} save
 * @property {(message: string) => void} [log]
 */

/** @param {string} text */
export function splitText(text) {
  const limit = 1500, maxParts = 12;
  const chars = Array.from(text);
  const parts = [];
  let start = 0;
  while (chars.length - start > limit) {
    if (parts.length === maxParts - 1) {
      const suffix = '\n…（回复已截断）';
      parts.push(chars.slice(start, start + limit - Array.from(suffix).length).join('') + suffix);
      return parts;
    }
    let end = start + limit;
    for (let i = end - 1; i >= start + limit / 2; i--) {
      if (chars[i] === '\n') { end = i + 1; break; }
    }
    parts.push(chars.slice(start, end).join(''));
    start = end;
  }
  if (start < chars.length) parts.push(chars.slice(start).join(''));
  return parts;
}

/** @param {BotState} state @returns {Thread[]} */
function listThreads(state) {
  // Before the first /new, older state files already represent Thread 1.
  return state.threads ?? (state.session ? [{ session: state.session, workspace: state.workspace }] : []);
}

/** @param {BotState} state @param {Thread} thread */
function activateThread(state, thread) {
  state.session = thread.session;
  if (thread.workspace === undefined) delete state.workspace;
  else state.workspace = thread.workspace;
}

/** @param {BotState} state @param {string} [workspace] */
function createThread(state, workspace) {
  const thread = { session: randomUUID(), workspace };
  state.threads = [...listThreads(state), thread];
  activateThread(state, thread);
  return state.threads.length;
}

/** @param {BotState} state @param {string} name */
function renameThread(state, name) {
  if (!name) return '用法：/thread rename <名称>';
  if (!isThreadName(name)) return `Thread 名称须为单行、无控制字符，最多 ${THREAD_NAME_MAX_LENGTH} 个字符。`;
  const threads = listThreads(state);
  const index = threads.findIndex(thread => thread.session === state.session);
  if (index < 0) return '暂无 Thread，请用 /new 创建。';
  if (threads[index].name !== name) {
    state.threads = threads.map((thread, i) => i === index ? { ...thread, name } : thread);
  }
  return `Thread ${index + 1} 已命名为「${name}」。`;
}

export class Bot {
  /** @param {BotOptions} options */
  constructor({ ownerID, agentName = 'Pi', model, transport, agent, projects = async () => [], save, log = console.error }) {
    this.ownerID = ownerID;
    this.agentName = agentName;
    this.model = model;
    this.transport = transport;
    this.agent = agent;
    this.projects = projects;
    this.save = save;
    this.log = log;
  }

  /** @param {BotState} state @param {AbortSignal} signal */
  async run(state, signal) {
    signal.throwIfAborted();
    if (!state.session) {
      state.session = randomUUID();
      await this.save(state);
    }
    let timeout = 35_000, backoff = 1000;
    while (!signal.aborted) {
      const start = Date.now();
      let updates;
      try {
        updates = await this.transport.poll(state.cursor, timeout, signal);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof SessionExpired) throw err;
        if (!(err instanceof Error) || err.name !== 'TimeoutError') {
          this.log(`微信收件失败，${backoff / 1000} 秒后继续：${errorMessage(err)}`);
          await sleep(backoff, undefined, { signal });
          backoff = Math.min(backoff * 2, 30_000);
          continue;
        }
      }
      backoff = 1000;
      const nextTimeout = updates?.longpolling_timeout_ms;
      if (nextTimeout !== undefined && Number.isSafeInteger(nextTimeout) && nextTimeout > 0) {
        timeout = Math.min(Math.max(nextTimeout, 1000), 65_000) + 5000;
      }
      if (updates) await this.handle(state, updates, signal);
      if (!updates?.msgs?.length && Date.now() - start < 500) await sleep(500, undefined, { signal });
    }
    signal.throwIfAborted();
  }

  /** @param {BotState} state @param {Updates} updates @param {AbortSignal} signal */
  async handle(state, updates, signal) {
    for (const msg of updates.msgs ?? []) {
      signal.throwIfAborted();
      if (!this.ownerID || msg?.from_user_id !== this.ownerID || (msg.group_id != null && msg.group_id !== '') ||
          msg.message_type !== 1 || typeof msg.context_token !== 'string' || !msg.context_token) continue;
      const text = messageText(msg);
      if (!text) continue;
      const key = messageKey(msg);
      const digest = key && createHash('sha256').update(key).digest('hex');
      if (digest && state.recent.includes(digest)) continue;
      const priorSession = state.session;
      const priorThreads = state.threads;
      const answer = await this.answer(state, text, signal);
      signal.throwIfAborted();
      const threadChanged = priorSession !== state.session || priorThreads !== state.threads;
      if (threadChanged) {
        if (digest) state.recent = [...state.recent.slice(-255), digest];
        // Acknowledge thread changes only after saving them.
        await this.save(state);
        signal.throwIfAborted();
      }
      for (const part of splitText(answer)) {
        try {
          await this.transport.reply(msg, part, signal);
        } catch (err) {
          signal.throwIfAborted();
          if (err instanceof SessionExpired) throw err;
          this.log(`微信回复失败，跳过剩余分段以避免重复发送：${errorMessage(err)}`);
          break;
        }
      }
      if (digest && !threadChanged) {
        state.recent = [...state.recent.slice(-255), digest];
        await this.save(state);
      }
    }
    signal.throwIfAborted();
    if (typeof updates.get_updates_buf === 'string' && state.cursor !== updates.get_updates_buf) {
      state.cursor = updates.get_updates_buf;
      await this.save(state);
    }
  }

  /** @param {BotState} state @param {string|undefined} target @param {AbortSignal} signal */
  async threadCommand(state, target, signal) {
    const threads = listThreads(state);
    if (target !== undefined) {
      const thread = /^[1-9]\d*$/u.test(target) ? threads[Number(target) - 1] : undefined;
      if (!thread) return '未找到该 Thread，请发送 /thread 查看编号。';
      if (thread.session === state.session) return `当前已在 Thread ${target}。`;
      activateThread(state, thread);
      return `已切换到 Thread ${target}。`;
    }
    if (!threads.length) return '暂无 Thread，请用 /new 创建。';
    /** @type {Map<string, string>} */
    let names = new Map();
    if (threads.some(thread => thread.workspace !== undefined)) {
      try {
        names = new Map((await this.projects()).map(p => [p.path, p.name]));
      } catch (err) {
        signal.throwIfAborted();
        this.log(`Thread 项目名称加载失败：${errorMessage(err)}`);
      }
      signal.throwIfAborted();
    }
    const lines = threads.map(({ session, workspace, name }, i) => {
      const label = workspace === undefined ? '默认工作区' : (names.get(workspace) ?? '未能识别的项目');
      return `${i + 1}. ${name ? `「${name}」 · ${label}` : label}${session === state.session ? '（当前）' : ''}`;
    });
    return `Thread 列表（用 /thread 加编号切换）：\n${lines.join('\n')}`;
  }

  /** @param {BotState} state @param {string} text @param {AbortSignal} signal */
  async answer(state, text, signal) {
    if (Buffer.byteLength(text) > 32 * 1024) return '消息太长，请分段发送。';
    const [command, target, ...extra] = text.trim().split(/\s+/u);
    if (text === '/help') return `/status 查看状态\n/project-list 查看已登记项目\n/new [项目名、编号或 --default] 开始新会话\n/thread [编号] 查看或切换会话\n/thread rename <名称> 重命名当前会话\n/help 查看命令\n其他文本交给本机 ${this.agentName}。`;
    if (text === '/status') {
      const current = listThreads(state).findIndex(thread => thread.session === state.session) + 1;
      return `微信已连接\nAgent：${this.agentName}\n模型：${this.model || `${this.agentName} 默认模型`}${current ? `\nThread：${current}` : ''}`;
    }
    if (command === '/thread') {
      if (target === 'rename') return renameThread(state, text.trim().replace(/^\/thread\s+rename/u, '').trim());
      return extra.length ? '用法：/thread [编号] 或 /thread rename <名称>' : this.threadCommand(state, target, signal);
    }
    if (command === '/project-list' && target !== undefined) return '用法：/project-list';
    if (command === '/new' && extra.length) return '用法：/new [项目名、编号或 --default]';
    if (command === '/new' && target === '--default') {
      const id = createThread(state);
      return `已在默认工作区开启新的 ${this.agentName} 会话（Thread ${id}）。`;
    }
    const needsProjects = command === '/project-list' || (command === '/new' && target) || state.workspace;
    /** @type {Project[]} */
    let projects = [];
    if (needsProjects) {
      try {
        projects = await this.projects();
        signal.throwIfAborted();
      } catch (err) {
        signal.throwIfAborted();
        this.log(`项目列表加载失败：${errorMessage(err)}`);
        return '无法加载项目列表，请在本机检查项目配置。可发送 /new --default 回到默认工作区。';
      }
    }
    if (command === '/project-list') {
      return projects.length
        ? `已登记项目（用 /new 加项目名或编号选择）：\n${projects.map((p, i) => `${i + 1}. ${p.name}${p.path === state.workspace ? '（当前）' : ''}`).join('\n')}`
        : '尚未登记项目。请在本机配置 project_roots 或 projects。';
    }
    if (command === '/new' && target) {
      const project = /^\d+$/u.test(target) ? projects[Number(target) - 1] : projects.find(p => p.name === target);
      if (!project) return '未找到该项目，请发送 /project-list 查看可选项目。';
      const id = createThread(state, project.path);
      return `已在项目「${project.name}」开启新的 ${this.agentName} 会话（Thread ${id}）。`;
    }
    if (state.workspace && !projects.some(p => p.path === state.workspace)) {
      return '当前项目已不在列表中。请用 /new 选择其他项目，或发送 /new --default。';
    }
    if (command === '/new') {
      const id = createThread(state, state.workspace);
      return `已切换到新的 ${this.agentName} 会话（Thread ${id}）。`;
    }
    try {
      return await this.agent.run(state.session, text, signal, state.workspace);
    } catch (err) {
      signal.throwIfAborted();
      this.log(`${this.agentName} 执行失败：${errorMessage(err)}`);
      return `${this.agentName} 暂时无法回复，请在本机检查模型和运行日志。`;
    }
  }
}
