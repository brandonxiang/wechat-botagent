import { spawn } from 'node:child_process';
import { isRecord } from './validation.js';

/** @import { PiConfig } from './local.js' */

const systemPrompt = '你是通过微信私聊提供服务的本机助手。只处理用户明确提出的任务，不主动发送消息、发布、部署、删除重要数据或更改权限。不要披露凭据或其他敏感信息。使用适合微信阅读的简短纯文本回复。';
const maxEventLength = 8 * 1024 * 1024;

/** @param {unknown} detail */
function authFailureHint(detail) {
  if (typeof detail !== 'string') return '';
  // Return fixed hints only; provider errors may contain credentials or request data.
  if (/refresh[ _-]token/i.test(detail)) return 'Pi 模型授权刷新失败，请在本机重新登录模型服务商';
  if (/\b401\b|unauthori[sz]ed|invalid[ _-](?:api[ _-]key|token)|no api key|not authenticated/i.test(detail)) {
    return 'Pi 模型认证失败，请在本机检查模型服务商的登录状态';
  }
  return '';
}

export class Pi {
  /** @param {PiConfig & { sessionDir: string }} options */
  constructor({ command, model, workspace, sessionDir, readTools }) {
    this.command = command;
    this.model = model;
    this.workspace = workspace;
    this.sessionDir = sessionDir;
    this.readTools = readTools;
  }

  /** @param {string} session @param {string} prompt @param {AbortSignal} [signal] @param {string} [workspace] @returns {Promise<string>} */
  async run(session, prompt, signal, workspace = this.workspace) {
    const deadline = AbortSignal.timeout(5 * 60_000);
    const childSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    childSignal.throwIfAborted();
    const args = ['--mode', 'json', '-p', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-prompt-templates', '--no-context-files', '--session-dir', this.sessionDir, '--session-id', session,
      '--append-system-prompt', systemPrompt];
    if (this.readTools) args.push('--tools', 'read,grep,find,ls');
    else args.push('--no-tools');
    if (this.model) args.push('--model', this.model);

    return new Promise((resolve, reject) => {
      const child = spawn(this.command, args, {
        cwd: workspace, stdio: ['pipe', 'pipe', 'ignore'], signal: childSignal, killSignal: 'SIGKILL',
      });
      let buffer = '', text = '', failureHint = '', failed = false, streamError = false, spawnError = false;
      /** @param {string} line */
      function parse(line) {
        /** @type {unknown} */
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (!isRecord(event) || event.type !== 'message_end' || !isRecord(event.message)) return;
        const msg = event.message;
        if (msg.role !== 'assistant') return;
        failed = msg.stopReason === 'error' || msg.stopReason === 'aborted';
        failureHint = failed ? authFailureHint(msg.errorMessage) : '';
        text = Array.isArray(msg.content)
          ? msg.content.filter(isRecord).flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n').trim()
          : '';
      }
      child.on('error', () => { spawnError = true; });
      child.stdin.on('error', () => { streamError = true; });
      child.stdout.on('error', () => { streamError = true; });
      child.stdout.setEncoding('utf8').on('data', /** @param {string} chunk */ chunk => {
        if (streamError) return;
        buffer += chunk;
        let start = 0;
        for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n', start)) {
          if (end - start > maxEventLength) break;
          parse(buffer.slice(start, end));
          start = end + 1;
        }
        buffer = buffer.slice(start);
        if (buffer.length > maxEventLength) {
          streamError = true;
          child.kill('SIGKILL');
        }
      });
      const discardPipes = () => { child.stdin.destroy(); child.stdout.destroy(); };
      childSignal.addEventListener('abort', discardPipes, { once: true });
      child.once('close', code => {
        childSignal.removeEventListener('abort', discardPipes);
        if (buffer && !streamError) parse(buffer);
        if (childSignal.aborted) reject(childSignal.reason);
        else if (spawnError || streamError || code !== 0 || failed || !text) {
          reject(new Error(failureHint || 'Pi 未返回有效回复，请在本机检查 Pi 和模型配置'));
        } else resolve(text);
      });
      // Pi expands @file positional inputs. WeChat prompts are only sent via stdin.
      child.stdin.end(prompt, 'utf8');
    });
  }
}
