#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Bot } from './bot.js';
import { ILinkClient, login, validateAccount } from './ilink.js';
import { accountDir, configPath, loadIfPresent, lock, privateDir, save, validatePiConfig, validateState } from './local.js';
import { Pi } from './pi.js';
import { showQR } from './qr.js';
import { errorMessage, hasErrorCode } from './validation.js';

/** @import { Account } from './ilink.js' */
/** @import { PiConfig } from './local.js' */

const usage = `用法：pnpm start <命令> [选项]
  init [--qr-link] [--workspace PATH] [--model PROVIDER/MODEL] [--pi PATH]
                                                              微信扫码登录；--qr-link 不渲染终端二维码
  check-config                                                检查本地配置
  run                                                         前台收发私聊
配置：~/.wechat-botagent/config.json`;

/** @param {string} root @param {string[]} args @param {AbortSignal} signal */
async function init(root, args, signal) {
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, model: { type: 'string' }, pi: { type: 'string' }, 'qr-link': { type: 'boolean' },
  } });
  const path = configPath(root);
  const cfg = await loadIfPresent(path) ?? {};
  if ('workspace' in values) cfg.workspace = values.workspace;
  if ('model' in values) cfg.model = values.model;
  if ('pi' in values) cfg.pi_command = values.pi;
  if (typeof cfg.workspace === 'string' && cfg.workspace) cfg.workspace = resolve(cfg.workspace);
  else if (!cfg.workspace) {
    const workspace = join(root, 'workspace');
    await privateDir(workspace);
    cfg.workspace = workspace;
  }
  cfg.pi_command ||= 'pi';
  if (typeof cfg.pi_command === 'string' && cfg.pi_command.includes(sep)) cfg.pi_command = resolve(cfg.pi_command);
  cfg.read_tools ??= false;
  await validatePiConfig(cfg);

  const deadline = AbortSignal.timeout(5 * 60_000);
  const loginSignal = AbortSignal.any([signal, deadline]);
  /** @type {ReturnType<typeof createInterface> | undefined} */
  let rl;
  try {
    cfg.account = await login({ display: content => showQR(content, { linkOnly: values['qr-link'] }), signal: loginSignal, verify: async s => {
      rl ??= createInterface({ input: process.stdin, output: process.stdout });
      return (await rl.question('请输入手机微信显示的验证码：', { signal: s })).trim();
    } });
  } catch (err) {
    if (deadline.aborted && !signal.aborted) throw new Error('登录超时，请重新运行 init');
    throw err;
  } finally {
    rl?.close();
  }
  signal.throwIfAborted();
  await save(path, cfg);
  console.log(`微信扫码登录成功，凭据已保存至 ${path}。\n运行 pnpm start run 开始接收私聊。`);
}

/** @param {string} root @param {Account} account @param {PiConfig} pi @param {AbortSignal} signal */
async function run(root, account, pi, signal) {
  const transport = new ILinkClient(account);
  await privateDir(join(root, 'accounts'));
  const dir = accountDir(root, account);
  await privateDir(dir);
  const sessionDir = join(dir, 'pi-sessions');
  await privateDir(sessionDir);
  const path = join(dir, 'state.json');
  const state = validateState(await loadIfPresent(path) ?? {});
  const agent = new Pi({ ...pi, sessionDir });
  const bot = new Bot({ ownerID: account.owner_id, model: pi.model, transport, agent, save: value => save(path, value) });
  console.log('开始轮询微信私聊；可在微信发送 /status，按 Ctrl-C 停止。');
  await bot.run(state, signal);
}

/** @param {string[]} args @param {AbortController} controller */
async function main(args, controller) {
  const [command, ...rest] = args;
  if (!command || ['help', '-h', '--help'].includes(command) || (command === 'init' && rest.length === 1 && ['-h', '--help'].includes(rest[0]))) {
    console.log(usage);
    return;
  }
  if (!['init', 'run', 'check-config'].includes(command)) throw new Error('未知命令；请运行 pnpm start help');
  if (command !== 'init' && rest.length) throw new Error('此命令不接受额外参数');
  const root = join(homedir(), '.wechat-botagent');
  const { signal } = controller;
  const release = command === 'check-config' ? undefined : await lock(root, controller);
  try {
    signal.throwIfAborted();
    if (command === 'init') return await init(root, rest, signal);
    const cfg = await loadIfPresent(configPath(root));
    if (!cfg) throw new Error('尚未配置微信账号，请先运行 init');
    const { account } = cfg;
    validateAccount(account);
    const pi = await validatePiConfig(cfg);
    if (command === 'check-config') console.log('本地配置检查通过（未连接微信或模型）。');
    else await run(root, account, pi, signal);
  } finally {
    try {
      await release?.();
    } catch (err) {
      if (!signal.aborted || !hasErrorCode(err, 'ERELEASED')) throw err;
    }
  }
}

const controller = new AbortController();
const stop = () => controller.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  await main(process.argv.slice(2), controller);
} catch (err) {
  /** @type {unknown} */
  const reason = controller.signal.reason;
  if (!(reason instanceof Error && reason.name === 'AbortError')) {
    console.error('wechat-botagent:', errorMessage(reason ?? err));
    process.exitCode = 1;
  }
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
