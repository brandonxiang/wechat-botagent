import { constants } from 'node:fs';
import { access, lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import lockfile from 'proper-lockfile';
import { hasErrorCode, isRecord } from './validation.js';

/** @import { Account } from './ilink.js' */
/** @typedef {{ session: string, workspace?: string, name?: string }} Thread */
/** @typedef {Thread & { cursor: string, recent: string[], threads?: Thread[] }} BotState */
/** @typedef {{ workspace: string, command: string, model?: string, readTools?: boolean }} PiConfig */

/** @param {string} root */
export const configPath = root => join(root, 'config.json');
/** @param {string} root @param {Account} account */
export const accountDir = (root, account) => join(root, 'accounts', createHash('sha256').update(`${account.bot_id}\0${account.owner_id}`).digest('hex'));

/** @param {string} path */
export async function privateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error(`需要非符号链接的私有目录：${path}`);
}

/** @param {string} root @param {AbortController} controller */
export async function lock(root, controller) {
  await privateDir(root);
  try {
    return await lockfile.lock(root, {
      realpath: false,
      lockfilePath: join(root, 'node.lock'),
      stale: 15_000,
      onCompromised: () => controller.abort(new Error('本机运行锁已失效，请重新启动')),
    });
  } catch (err) {
    if (hasErrorCode(err, 'ELOCKED')) throw new Error('已有 wechat-botagent init/run 在使用此配置目录；上次异常退出后请稍等再试');
    throw err;
  }
}

/** @param {string} path */
export async function load(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 16 * 1024 * 1024) {
      throw new Error(`不是可用的私有文件：${path}`);
    }
    try {
      /** @type {unknown} */
      const data = JSON.parse(await file.readFile({ encoding: 'utf8' }));
      if (!isRecord(data)) throw new Error('expected object');
      return data;
    } catch {
      throw new Error(`JSON 无效：${path}`);
    }
  } finally {
    await file.close();
  }
}

/** @param {string} path */
export async function loadIfPresent(path) {
  try {
    return await load(path);
  } catch (err) {
    if (!hasErrorCode(err, 'ENOENT')) throw err;
    return undefined;
  }
}

/** @param {string} path @param {object} data */
export async function save(path, data) {
  const tmp = join(dirname(path), `.state-${randomUUID()}`);
  const file = await open(tmp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(data, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/** @param {Record<string, unknown>} cfg @returns {Promise<PiConfig>} */
export async function validatePiConfig(cfg) {
  const { workspace, model, read_tools: readTools, pi_command: command } = cfg;
  if (typeof workspace !== 'string' || !isAbsolute(workspace)) throw new Error('workspace 必须为绝对路径');
  if (!(await stat(workspace).catch(() => null))?.isDirectory()) throw new Error('workspace 不是可用目录');
  if (model != null && typeof model !== 'string') throw new Error('model 必须为字符串');
  if (readTools != null && typeof readTools !== 'boolean') throw new Error('read_tools 必须为布尔值');
  if (typeof command !== 'string' || !command) throw new Error('pi_command 不能为空');
  return { workspace, model: model ?? undefined, readTools: readTools ?? undefined, command: await findCommand(command) };
}

/** @param {string} command */
async function findCommand(command) {
  const candidates = command.includes(sep)
    ? [resolve(command)]
    : (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, command));
  for (const path of candidates) {
    try {
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error('找不到 Pi CLI，请安装 Pi 或配置 pi_command');
}

/** @param {Record<string, unknown>} state @returns {BotState} */
export function validateState(state) {
  const { session, cursor, recent, workspace, threads } = state;
  if (session != null && session !== '' && !isSessionID(session)) throw new Error('本机会话 ID 无效');
  if (cursor != null && typeof cursor !== 'string') throw new Error('本地轮询游标无效');
  if (recent != null && (!Array.isArray(recent) || !recent.every(isMessageDigest))) {
    throw new Error('本地消息去重状态无效');
  }
  if (workspace != null && !isWorkspace(workspace)) throw new Error('本机会话工作区无效');
  const result = { cursor: cursor ?? '', session: session ?? '', recent: recent?.slice(-256) ?? [], ...(workspace == null ? {} : { workspace }) };
  if (threads === undefined) return result;
  if (!Array.isArray(threads) || !threads.every(isThread) ||
      new Set(threads.map(thread => thread.session.toLowerCase())).size !== threads.length ||
      !threads.some(thread => thread.session === session && thread.workspace === result.workspace)) {
    throw new Error('本地 Thread 记录无效');
  }
  return { ...result, threads };
}

/** @param {unknown} value @returns {value is string} */
function isSessionID(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

/** @param {unknown} value @returns {value is string} */
function isWorkspace(value) {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0');
}

export const THREAD_NAME_MAX_LENGTH = 60;

/** @param {unknown} value @returns {value is string} */
export function isThreadName(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() &&
    !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value) && Array.from(value).length <= THREAD_NAME_MAX_LENGTH;
}

/** @param {unknown} value @returns {value is Thread} */
function isThread(value) {
  return isRecord(value) && isSessionID(value.session) && (value.workspace === undefined || isWorkspace(value.workspace)) &&
    (value.name === undefined || isThreadName(value.name));
}

/** @param {unknown} value @returns {value is string} */
function isMessageDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}
