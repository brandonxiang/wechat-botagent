import { constants } from 'node:fs';
import { access, lstat, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { validateAccount } from './ilink.js';
import lockfile from 'proper-lockfile';

export const configPath = root => join(root, 'config.json');
export const accountDir = (root, account) => join(root, 'accounts', createHash('sha256').update(`${account.bot_id}\0${account.owner_id}`).digest('hex'));

export async function privateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error(`需要非符号链接的私有目录：${path}`);
}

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
    if (err.code === 'ELOCKED') throw new Error('已有 wechat-botagent init/run 在使用此配置目录；上次异常退出后请稍等再试');
    throw err;
  }
}

export async function load(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 16 * 1024 * 1024) {
      throw new Error(`不是可用的私有文件：${path}`);
    }
    try {
      const data = JSON.parse(await file.readFile({ encoding: 'utf8' }));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('expected object');
      return data;
    } catch {
      throw new Error(`JSON 无效：${path}`);
    }
  } finally {
    await file.close();
  }
}

export async function loadIfPresent(path) {
  try {
    return await load(path);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  }
}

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

export async function validateConfig(cfg, { requireAccount = true } = {}) {
  if (requireAccount) validateAccount(cfg.account);
  if (typeof cfg.workspace !== 'string' || !isAbsolute(cfg.workspace)) throw new Error('workspace 必须为绝对路径');
  if (!(await stat(cfg.workspace).catch(() => null))?.isDirectory()) throw new Error('workspace 不是可用目录');
  if (cfg.model != null && typeof cfg.model !== 'string') throw new Error('model 必须为字符串');
  if (cfg.read_tools != null && typeof cfg.read_tools !== 'boolean') throw new Error('read_tools 必须为布尔值');
  if (typeof cfg.pi_command !== 'string' || !cfg.pi_command) throw new Error('pi_command 不能为空');
  return findCommand(cfg.pi_command);
}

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

export function validateState(state) {
  if (state.session && (typeof state.session !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(state.session))) {
    throw new Error('本机会话 ID 无效');
  }
  if (state.cursor != null && typeof state.cursor !== 'string') throw new Error('本地轮询游标无效');
  if (state.recent != null && (!Array.isArray(state.recent) || !state.recent.every(key => typeof key === 'string' && /^[0-9a-f]{64}$/.test(key)))) {
    throw new Error('本地消息去重状态无效');
  }
  return { cursor: state.cursor || '', session: state.session || '', recent: state.recent?.slice(-256) ?? [] };
}
