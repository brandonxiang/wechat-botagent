import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { load } from './local.js';
import { hasErrorCode, isRecord } from './validation.js';

/** @typedef {{ name: string, path: string }} Project */

const unsafeName = /[\s/\\\p{C}]/u;
/** @param {string} name */
const reservedName = name => name === '--default' || name === '.' || name === '..' || /^\d+$/.test(name);
/** @param {string} a @param {string} b */
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** @param {string} base @param {unknown} path */
function resolvePath(base, path) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new Error('项目路径必须为非空字符串');
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return resolve(base, path);
}

/** @param {string} path */
export async function loadProjects(path) {
  return discoverProjects(path, await load(path));
}

/** @param {string} configPath @param {Record<string, unknown>} config @returns {Promise<Project[]>} */
export async function discoverProjects(configPath, { project_roots: roots = [], projects = [] }) {
  if (!Array.isArray(roots)) throw new Error('project_roots 必须为数组');
  if (!Array.isArray(projects)) throw new Error('projects 必须为数组');
  const base = dirname(configPath);
  /** @type {Map<string, {name: string, alias?: string}>} */
  const directories = new Map();

  /** @param {string} path @param {string} [alias] */
  async function add(path, alias) {
    const canonical = await realpath(path);
    if (!(await stat(canonical)).isDirectory()) throw new Error(`项目路径不是目录：${path}`);
    const previous = directories.get(canonical);
    if (alias && previous?.alias && alias !== previous.alias) throw new Error(`同一项目目录不能有多个别名：${path}`);
    const basenameForDisplay = basename(path).replace(/[\s/\\\p{C}]+/gu, '-');
    const name = !basenameForDisplay ? 'project' : reservedName(basenameForDisplay) ? `project-${basenameForDisplay}` : basenameForDisplay;
    directories.set(canonical, { name: previous?.name ?? name, alias: alias || previous?.alias });
  }

  for (const root of roots) {
    const path = resolvePath(base, root);
    const entries = await readdir(path, { withFileTypes: true }).catch(err => {
      if (hasErrorCode(err, 'ENOENT')) return [];
      throw err;
    });
    for (const entry of entries.sort((a, b) => compare(a.name, b.name))) {
      const child = join(path, entry.name);
      if (entry.isSymbolicLink()) {
        const info = await stat(child).catch(err => {
          if (hasErrorCode(err, 'ENOENT')) return undefined;
          throw err;
        });
        if (!info?.isDirectory()) continue;
      } else if (!entry.isDirectory()) continue;
      await add(child);
    }
  }
  for (const entry of projects) {
    if (!isRecord(entry)) throw new Error('projects 的每一项必须包含 path，可选 alias');
    const { alias } = entry;
    if (alias !== undefined && (typeof alias !== 'string' || unsafeName.test(alias) || reservedName(alias))) {
      throw new Error('项目 alias 不能包含空白、控制字符或路径分隔符，也不能是纯数字、.、.. 或 --default');
    }
    await add(resolvePath(base, entry.path), alias);
  }

  /** @type {Map<string, string>} */
  const names = new Map();
  /** @type {Map<string, string[]>} */
  const defaults = new Map();
  for (const [path, { name, alias }] of directories) {
    if (alias) {
      if (names.has(alias)) throw new Error(`项目别名重复：${alias}`);
      names.set(alias, path);
    } else {
      const paths = defaults.get(name) ?? [];
      paths.push(path);
      defaults.set(name, paths);
    }
  }
  for (const [name, paths] of [...defaults].sort(([a], [b]) => compare(a, b))) {
    if (paths.length === 1 && !names.has(name)) {
      names.set(name, paths[0]);
      continue;
    }
    let n = 1;
    for (const path of paths.sort(compare)) {
      let candidate = `${name}-${n++}`;
      while (names.has(candidate) || defaults.has(candidate)) candidate = `${name}-${n++}`;
      names.set(candidate, path);
    }
  }
  return [...names].sort(([a], [b]) => compare(a, b)).map(([name, path]) => ({ name, path }));
}
