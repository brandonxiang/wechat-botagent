import { spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { systemPrompt } from './agent-prompt.js';
import { isSessionID, loadIfPresent, receiverLabels, save } from './local.js';
import { isRecord } from './validation.js';

/** @import { ReceiverConfig } from './local.js' */

const maxOutput = 8 * 1024 * 1024;
const codexDisabled = ['shell_tool', 'unified_exec', 'shell_snapshot', 'hooks', 'plugins', 'apps',
  'remote_plugin', 'skill_mcp_dependency_install', 'multi_agent', 'multi_agent_v2', 'browser_use', 'computer_use',
  'code_mode', 'code_mode_host', 'workspace_dependencies', 'image_generation', 'memories'];

/** @param {string} raw */
function jsonObject(raw) {
  try {
    /** @type {unknown} */
    const value = JSON.parse(raw);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** @param {string} raw */
function claudeResult(raw) {
  const value = jsonObject(raw);
  if (value?.type !== 'result' || value.is_error !== false || typeof value.result !== 'string') return undefined;
  return { id: value.session_id, text: value.result.trim() };
}

/** @param {string} raw */
function codexResult(raw) {
  /** @type {unknown} */
  let id;
  let text = '', completed = false;
  for (const line of raw.split('\n')) {
    const event = jsonObject(line);
    if (!event) continue;
    if (event.type === 'turn.failed' || event.type === 'error') return undefined;
    if (event.type === 'thread.started') {
      if (id !== undefined && id !== event.thread_id) return undefined;
      id = event.thread_id;
    }
    if (event.type === 'item.completed' && isRecord(event.item) && event.item.type === 'agent_message' && typeof event.item.text === 'string') {
      text = event.item.text.trim();
    }
    if (event.type === 'turn.completed') completed = true;
  }
  return completed ? { id, text } : undefined;
}

/** @param {string} [model] @param {string} [id] */
function claudeArgs(model, id) {
  const settings = JSON.stringify({ disableAllHooks: true });
  return ['--print', '--output-format', 'json', '--tools', '', '--permission-mode', 'dontAsk',
    '--setting-sources', '', '--settings', settings, '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--disable-slash-commands', '--no-chrome', '--append-system-prompt', systemPrompt,
    ...(model ? ['--model', model] : []), ...(id ? ['--resume', id] : [])];
}

/** @param {string} workspace @param {string} [model] @param {string} [id] */
function codexArgs(workspace, model, id) {
  return ['--ask-for-approval', 'never', 'exec', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
    '--sandbox', 'read-only', '--json', '--color', 'never', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '-c', 'notify=[]',
    '-c', 'project_doc_max_bytes=0', '-c', 'project_root_markers=[]',
    '-c', `projects={${JSON.stringify(workspace)}={trust_level="untrusted"}}`,
    '-c', 'allow_login_shell=false', '-c', `developer_instructions=${JSON.stringify(systemPrompt)}`,
    '--enable', 'skip_host_skill_discovery', ...codexDisabled.flatMap(feature => ['--disable', feature]),
    ...(model ? ['--model', model] : []), ...(id ? ['resume', id] : []), '-'];
}

/** @param {string} command @param {string[]} args @param {string} cwd @param {string} prompt
 * @param {AbortSignal} signal @param {string} failure @param {NodeJS.ProcessEnv} [env] @returns {Promise<string>} */
function collect(command, args, cwd, prompt, signal, failure, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'], killSignal: 'SIGKILL' });
    let output = '', bytes = 0, failed = false;
    const fail = () => { failed = true; };
    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.setEncoding('utf8').on('data', /** @param {string} chunk */ chunk => {
      if (failed) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxOutput) {
        fail();
        child.kill('SIGKILL');
      } else output += chunk;
    });
    const discardPipes = () => { child.stdin.destroy(); child.stdout.destroy(); };
    signal.addEventListener('abort', discardPipes, { once: true });
    child.once('close', code => {
      signal.removeEventListener('abort', discardPipes);
      if (signal.aborted) reject(signal.reason);
      else if (failed || code !== 0) reject(new Error(failure));
      else resolve(output);
    });
    child.stdin.end(prompt, 'utf8');
  });
}

export class NativeAgent {
  /** @param {Omit<ReceiverConfig, 'receiver'> & {receiver: 'claude' | 'codex', sessionDir: string}} options */
  constructor({ receiver, command, model, workspace, sessionDir }) {
    this.receiver = receiver;
    this.command = command;
    this.model = model;
    this.workspace = workspace;
    this.sessionDir = sessionDir;
  }

  /** @param {string} session @param {string} prompt @param {AbortSignal} [signal] @param {string} [workspace] */
  async run(session, prompt, signal, workspace = this.workspace) {
    if (!isSessionID(session)) throw new Error('本机会话 ID 无效');
    const deadline = AbortSignal.timeout(5 * 60_000);
    const childSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    childSignal.throwIfAborted();
    const cwd = await realpath(workspace);
    const bindingPath = join(this.sessionDir, `${session}.json`);
    const binding = await loadIfPresent(bindingPath);
    const id = binding?.id;
    if (binding && (!isSessionID(id) || binding.cwd !== cwd)) throw new Error('本地会话绑定无效或工作区已变化，请使用 /new');
    const resume = isSessionID(id) ? id : undefined;
    const claude = this.receiver === 'claude';
    const args = claude ? claudeArgs(this.model, resume) : codexArgs(cwd, this.model, resume);
    const label = receiverLabels[this.receiver];
    const failure = `${label} 未返回有效回复，请在本机检查 CLI、登录状态和模型配置`;
    const env = claude ? { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : undefined;
    childSignal.throwIfAborted();
    const output = await collect(this.command, args, cwd, prompt, childSignal, failure, env);
    const result = claude ? claudeResult(output) : codexResult(output);
    if (!result?.text || !isSessionID(result.id) || (resume && resume !== result.id)) throw new Error(failure);
    childSignal.throwIfAborted();
    if (!resume) await save(bindingPath, { id: result.id, cwd });
    return result.text;
  }
}
