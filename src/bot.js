import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { messageKey, messageText, SessionExpired } from './ilink.js';
import { errorMessage } from './validation.js';

/** @import { ILinkClient, Updates } from './ilink.js' */
/** @import { BotState } from './local.js' */
/** @import { Pi } from './pi.js' */
/**
 * @typedef {object} BotOptions
 * @property {string} ownerID
 * @property {string} [model]
 * @property {Pick<ILinkClient, 'poll' | 'reply'>} transport
 * @property {Pick<Pi, 'run'>} agent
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

export class Bot {
  /** @param {BotOptions} options */
  constructor({ ownerID, model, transport, agent, save, log = console.error }) {
    this.ownerID = ownerID;
    this.model = model;
    this.transport = transport;
    this.agent = agent;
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
      const answer = await this.answer(state, text, signal);
      signal.throwIfAborted();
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
      if (digest) state.recent = [...state.recent.slice(-255), digest];
      if (digest || priorSession !== state.session) await this.save(state);
    }
    signal.throwIfAborted();
    if (typeof updates.get_updates_buf === 'string' && state.cursor !== updates.get_updates_buf) {
      state.cursor = updates.get_updates_buf;
      await this.save(state);
    }
  }

  /** @param {BotState} state @param {string} text @param {AbortSignal} signal */
  async answer(state, text, signal) {
    switch (text) {
      case '/help': return '/status 查看状态\n/new 开始新会话\n/help 查看命令\n其他文本交给本机 Pi。';
      case '/status': return `微信已连接\nAgent：Pi\n模型：${this.model || 'Pi 默认模型'}`;
      case '/new':
        state.session = randomUUID();
        return '已切换到新的 Pi 会话。';
      default:
        if (Buffer.byteLength(text) > 32 * 1024) return '消息太长，请分段发送。';
        try {
          return await this.agent.run(state.session, text, signal);
        } catch (err) {
          signal.throwIfAborted();
          this.log(`Pi 执行失败：${errorMessage(err)}`);
          return 'Pi 暂时无法回复，请在本机检查模型和运行日志。';
        }
    }
  }
}
