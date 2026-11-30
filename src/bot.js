import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { messageKey, messageText, SessionExpired } from './ilink.js';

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
  constructor({ ownerID, model, transport, agent, save, log = console.error }) {
    Object.assign(this, { ownerID, model, transport, agent, save, log });
  }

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
        if (err.name !== 'TimeoutError') {
          this.log(`微信收件失败，${backoff / 1000} 秒后继续：${err.message}`);
          await sleep(backoff, undefined, { signal });
          backoff = Math.min(backoff * 2, 30_000);
          continue;
        }
      }
      backoff = 1000;
      if (Number.isSafeInteger(updates?.longpolling_timeout_ms) && updates.longpolling_timeout_ms > 0) {
        timeout = Math.min(Math.max(updates.longpolling_timeout_ms, 1000), 65_000) + 5000;
      }
      if (updates) await this.handle(state, updates, signal);
      if (!updates?.msgs?.length && Date.now() - start < 500) await sleep(500, undefined, { signal });
    }
    signal.throwIfAborted();
  }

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
          this.log(`微信回复失败，跳过剩余分段以避免重复发送：${err.message}`);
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
          this.log(`Pi 执行失败：${err.message}`);
          return 'Pi 暂时无法回复，请在本机检查模型和运行日志。';
        }
    }
  }
}
