import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPath, save } from '../src/local.js';
import { loadProjects } from '../src/projects.js';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wechat-projects-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return realpath(dir);
}

test('loads the project config afresh, scans one level, and deduplicates canonical directories', async t => {
  const dir = await setup(t);
  const path = configPath(dir);
  const alpha = join(dir, 'roots', 'alpha');
  const extra = join(dir, 'extra');
  const newer = join(dir, 'roots', 'newer');
  await mkdir(join(alpha, 'nested'), { recursive: true });
  await mkdir(extra);
  await symlink(alpha, join(dir, 'roots', 'link'));
  await symlink(join(dir, 'missing-target'), join(dir, 'roots', 'broken'));
  await writeFile(join(dir, 'roots', 'file'), 'not a directory');
  const config = { project_roots: ['roots', 'missing'], projects: [{ path: 'roots/link', alias: 'first' }, { path: './extra' }] };
  await save(path, config);
  assert.deepEqual(await loadProjects(path), [{ name: 'extra', path: extra }, { name: 'first', path: alpha }]);
  await mkdir(newer);
  config.projects[0].alias = 'alpha-renamed';
  await save(path, config);
  assert.deepEqual(await loadProjects(path), [{ name: 'alpha-renamed', path: alpha }, { name: 'extra', path: extra }, { name: 'newer', path: newer }]);
});

test('disambiguates default names without consuming later names or explicit aliases', async t => {
  const dir = await setup(t);
  const path = configPath(dir);
  const dirs = ['a/service', 'b/service', 'a/service-1', 'c/custom'];
  for (const sub of dirs) await mkdir(join(dir, sub), { recursive: true });
  await save(path, { project_roots: ['b', 'a'], projects: [{ path: 'c/custom', alias: 'service-2' }] });
  assert.deepEqual(await loadProjects(path), [
    { name: 'service-1', path: join(dir, 'a/service-1') },
    { name: 'service-2', path: join(dir, 'c/custom') },
    { name: 'service-3', path: join(dir, 'a/service') },
    { name: 'service-4', path: join(dir, 'b/service') },
  ]);
  await save(path, { projects: [{ path: 'a/service', alias: 'same' }, { path: 'b/service', alias: 'same' }] });
  await assert.rejects(loadProjects(path), /别名重复/);
  await save(path, { projects: [{ path: 'missing' }] });
  await assert.rejects(loadProjects(path), { code: 'ENOENT' });
});
