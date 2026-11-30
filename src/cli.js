#!/usr/bin/env node
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Bot } from './bot.js';
import { ILinkClient, login, validateAccount } from './ilink.js';
import { accountDir, configPath, loadIfPresent, loadReceiverState, lock, privateDir, receiverLabels, receiverName, save, validateReceiverConfig } from './local.js';
import { NativeAgent } from './native-agent.js';
import { Pi } from './pi.js';
import { discoverProjects, loadProjects } from './projects.js';
import { showQR } from './qr.js';
import { errorMessage, hasErrorCode } from './validation.js';

/** @import { Account } from './ilink.js' */
/** @import { ReceiverConfig } from './local.js' */

const usage = `用法：wechat-botagent [命令] [选项]
  (无命令) 或 start [--qr-link]   首次扫码后自动启动；已有授权直接启动
  init [--qr-link] [--workspace PATH] [--receiver pi|claude|codex] [--model MODEL]
       [--pi PATH | --claude PATH | --codex PATH]
                                 单独扫码或重新授权，不启动 Bot
  run                            只启动已授权的 Bot
  check-config                   只检查本地配置
  help                           显示帮助
配置：~/.wechat-botagent/config.json
--qr-link：只显示扫码链接，不渲染终端二维码`;

const qrLinkOption = /** @type {const} */ ({ type: 'boolean' });

/** @param {string} root @param {string[]} args @param {AbortSignal} signal */
async function init(root, args, signal) {
  const { values } = parseArgs({ args, options: {
    workspace: { type: 'string' }, receiver: { type: 'string' }, model: { type: 'string' },
    pi: { type: 'string' }, claude: { type: 'string' }, codex: { type: 'string' }, 'qr-link': qrLinkOption,
  } });
  const path = configPath(root);
  const cfg = await loadIfPresent(path) ?? {};
  const receiver = receiverName(values.receiver ?? cfg.receiver);
  if (values.receiver !== undefined) cfg.receiver = receiver;
  if ('workspace' in values) cfg.workspace = values.workspace;
  if ('model' in values) cfg[receiver === 'pi' ? 'model' : `${receiver}_model`] = values.model;
  for (const agent of /** @type {const} */ (['pi', 'claude', 'codex'])) {
    if (agent === receiver || values[agent] !== undefined) {
      const key = `${agent}_command`;
      const value = values[agent] ?? cfg[key] ?? agent;
      cfg[key] = typeof value === 'string' && value.includes(sep) ? resolve(value) : value;
    }
  }
  if (typeof cfg.workspace === 'string' && cfg.workspace) cfg.workspace = resolve(cfg.workspace);
  else if (!cfg.workspace) {
    const workspace = join(root, 'workspace');
    await privateDir(workspace);
    cfg.workspace = workspace;
  }
  cfg.read_tools ??= false;
  await validateReceiverConfig(cfg);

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
  console.log(`微信扫码登录成功，凭据已保存至 ${path}。`);
  return cfg;
}

/** @param {string} root @param {Account} account @param {ReceiverConfig} config @param {AbortSignal} signal */
async function run(root, account, config, signal) {
  const { receiver, model } = config;
  const transport = new ILinkClient(account);
  await privateDir(join(root, 'accounts'));
  const dir = accountDir(root, account);
  await privateDir(dir);
  const sessionDir = join(dir, `${receiver}-sessions`);
  await privateDir(sessionDir);
  const { state, saveState } = await loadReceiverState(join(dir, 'state.json'), receiver);
  const agent = receiver === 'pi' ? new Pi({ ...config, sessionDir }) : new NativeAgent({ ...config, receiver, sessionDir });
  const bot = new Bot({ ownerID: account.owner_id, agentName: receiverLabels[receiver], model, transport, agent,
    projects: () => loadProjects(configPath(root)), save: saveState });
  console.log('开始轮询微信私聊；可在微信发送 /status，按 Ctrl-C 停止。');
  await bot.run(state, signal);
}

/** @param {string[]} args @param {AbortController} controller */
async function main(args, controller) {
  const [first, ...rest] = args;
  const help = ['help', '-h', '--help'];
  const command = first == null || first.startsWith('-') ? 'start' : first;
  const options = first?.startsWith('-') ? args : rest;
  if (help.includes(first) || (options.length === 1 && help.includes(options[0]))) {
    console.log(usage);
    return;
  }
  if (!['start', 'init', 'run', 'check-config'].includes(command)) throw new Error('未知命令；请使用 --help 查看命令');
  if (['run', 'check-config'].includes(command) && options.length) throw new Error('此命令不接受额外参数');
  if (command === 'start') parseArgs({ args: options, options: { 'qr-link': qrLinkOption } });
  const root = join(homedir(), '.wechat-botagent');
  const { signal } = controller;
  const release = command === 'check-config' ? undefined : await lock(root, controller);
  try {
    signal.throwIfAborted();
    if (command === 'init') {
      await init(root, options, signal);
      console.log('再次运行 wechat-botagent 即可启动。');
      return;
    }
    let cfg = await loadIfPresent(configPath(root));
    if (!cfg && command === 'start') cfg = await init(root, options, signal);
    if (!cfg) throw new Error('尚未配置微信账号，请直接运行 wechat-botagent 完成授权并启动');
    const { account } = cfg;
    validateAccount(account);
    const config = await validateReceiverConfig(cfg);
    if (command === 'check-config') {
      await discoverProjects(configPath(root), cfg);
      console.log('本地配置检查通过（未连接微信或模型）。');
    } else await run(root, account, config, signal);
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
