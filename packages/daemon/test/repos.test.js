import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES_PATH, FINDING_STATUS } from '../../core/protocol.js';
import {
  EMPTY_HINT,
  RepoRegistry,
  gitRun,
  implicitRepoName,
  normPath,
  resolveScope,
  samePath,
  scanRepos,
} from '../src/repos.js';
import { createWorktree, listWorktrees, removeWorktree, worktreePathOf, worktreeRoot } from '../src/worktree.js';
import { writeRulesFile, writeRulesFiles } from '../src/rules.js';

/** 每个用例一个独立临时目录，避免互相污染 */
function mkTmp(tag = 'repos') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zonghen-${tag}-`));
}

async function git(cwd, args) {
  const res = await gitRun(cwd, args);
  if (res.code !== 0) throw new Error(`git ${args.join(' ')} 失败: ${res.stderr || res.stdout}`);
  return res.stdout;
}

/** 造一个真实 git 仓库，带一次提交 */
async function mkRepo(dir, fileName = 'a.js', content = 'export const a = 1;\n') {
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, ['init']);
  await git(dir, ['config', 'user.email', 'zonghen@test.local']);
  await git(dir, ['config', 'user.name', 'zonghen-test']);
  await git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, fileName), content, 'utf8');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'init']);
  return dir;
}

function mkConfig(workspace, extra = {}) {
  return {
    workspace,
    dataDir: path.join(workspace, '.zonghen'),
    rules: { injectPath: DEFAULT_RULES_PATH },
    worktree: { enabled: true, dir: '.zonghen/wt' },
    verify: { commands: [], timeoutMs: 60000 },
    repos: { enabled: true, cacheTtlMs: 15000 },
    ...extra,
  };
}

/** 只实现多仓库相关查询的 store 替身 */
function mkStore(findings = []) {
  return {
    listFindings(filter = {}) {
      let items = findings.slice();
      if (filter.status) items = items.filter((f) => f.status === filter.status);
      if (Object.prototype.hasOwnProperty.call(filter, 'repo') && filter.repo !== undefined) {
        const wanted = String(filter.repo || '')
          .trim()
          .toLowerCase();
        items = items.filter(
          (f) =>
            String(f.repo || '')
              .trim()
              .toLowerCase() === wanted,
        );
      }
      return items;
    },
  };
}

function findingOf(file, repo, extra = {}) {
  return {
    id: `f-${repo || 'coop'}-${file}`,
    repo,
    file,
    line: 1,
    severity: 'major',
    status: FINDING_STATUS.OPEN,
    rule: 'no-var',
    message: `${repo || 'coop'} 的问题`,
    ts: Date.now(),
    ...extra,
  };
}

// ---------------- 1. 仓库识别：单仓库 / 多仓库 / 空协同区 ----------------

test('scanRepos：workspace 自身是 git 仓库时识别为单仓库模式', async () => {
  const ws = mkTmp('single');
  await mkRepo(ws);
  const snap = await scanRepos(ws);
  assert.equal(snap.mode, 'single');
  assert.equal(snap.repos.length, 1);
  assert.equal(snap.repos[0].isRoot, true);
  assert.equal(snap.repos[0].name, implicitRepoName(ws));
  assert.ok(snap.repos[0].branch);
  assert.ok(snap.repos[0].head);
  assert.equal(snap.repos[0].dirtyCount, 0);
  assert.equal(snap.hint, '');
  assert.ok(samePath(snap.repos[0].rootPath, ws));
});

test('scanRepos：协同区根目录下识别多个 git 仓库，忽略非仓库与数据目录', async () => {
  const coop = mkTmp('multi');
  await mkRepo(path.join(coop, 'repoA'));
  await mkRepo(path.join(coop, 'repoB'));
  fs.mkdirSync(path.join(coop, 'plain'), { recursive: true });
  fs.mkdirSync(path.join(coop, '.zonghen'), { recursive: true });
  fs.mkdirSync(path.join(coop, '.trae', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(coop, 'repoA', 'dirty.js'), 'const x = 1;\n', 'utf8');

  const snap = await scanRepos(coop);
  assert.equal(snap.mode, 'multi');
  assert.deepEqual(
    snap.repos.map((r) => r.name),
    ['repoA', 'repoB'],
  );
  const a = snap.repos[0];
  assert.equal(a.isRoot, false);
  assert.ok(samePath(a.rootPath, path.join(coop, 'repoA')));
  assert.ok(a.branch);
  assert.equal(a.dirtyCount, 1);
  assert.deepEqual(a.dirtyFiles, ['dirty.js']);
  assert.equal(snap.repos[1].dirtyCount, 0);
  assert.equal(snap.hint, '');
});

test('scanRepos：无任何 git 仓库时降级为空协同区并给出中文 hint', async () => {
  const coop = mkTmp('empty');
  fs.mkdirSync(path.join(coop, '.zonghen'), { recursive: true });
  fs.mkdirSync(path.join(coop, '.trae', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(coop, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(coop, 'readme.md'), '# hi\n', 'utf8');

  const snap = await scanRepos(coop);
  assert.equal(snap.mode, 'empty');
  assert.deepEqual(snap.repos, []);
  assert.equal(snap.hint, EMPTY_HINT);
  assert.equal(EMPTY_HINT, '协同区内未发现 git 仓库');
});

// ---------------- 2. 仓库注册表：缓存、重扫、意见统计 ----------------

test('RepoRegistry：默认走 TTL 缓存，rescan 后能看到新建仓库', async () => {
  const coop = mkTmp('cache');
  await mkRepo(path.join(coop, 'repoA'));
  const registry = new RepoRegistry({ config: mkConfig(coop), store: mkStore(), ttlMs: 60000 });

  const first = await registry.list();
  assert.equal(first.mode, 'multi');
  assert.equal(first.count, 1);
  assert.ok(registry.peek());

  // 新建仓库但缓存仍新鲜：列表不变
  await mkRepo(path.join(coop, 'repoC'));
  const cached = await registry.list();
  assert.equal(cached.count, 1);

  // 手动重扫：立刻反映真实情况
  const rescanned = await registry.rescan();
  assert.equal(rescanned.count, 2);
  assert.deepEqual(
    rescanned.repos.map((r) => r.name),
    ['repoA', 'repoC'],
  );
});

test('RepoRegistry：findingsOpen 按仓库归属统计，无 repo 的历史意见归到根仓库', async () => {
  const ws = mkTmp('count');
  await mkRepo(ws);
  const store = mkStore([findingOf('a.js', null), findingOf('b.js', null, { severity: 'blocker' })]);
  const registry = new RepoRegistry({ config: mkConfig(ws), store, ttlMs: 60000 });
  const snap = await registry.list();
  assert.equal(snap.mode, 'single');
  assert.equal(snap.repos[0].findingsOpen, 2);

  const coop = mkTmp('count-multi');
  await mkRepo(path.join(coop, 'repoA'));
  await mkRepo(path.join(coop, 'repoB'));
  const store2 = mkStore([findingOf('a.js', 'repoA'), findingOf('x.js', 'repoB'), findingOf('y.js', 'repoB')]);
  const registry2 = new RepoRegistry({ config: mkConfig(coop), store: store2, ttlMs: 60000 });
  const snap2 = await registry2.list();
  assert.equal(snap2.repos.find((r) => r.name === 'repoA').findingsOpen, 1);
  assert.equal(snap2.repos.find((r) => r.name === 'repoB').findingsOpen, 2);
});

// ---------------- 3. 归属解析：repo / rootPath / file 前缀 / 协同区级 ----------------

test('resolveScope：单仓库模式不传 repo 时保持 repo=null 且根为 workspace', async () => {
  const ws = mkTmp('scope-single');
  await mkRepo(ws);
  const registry = new RepoRegistry({ config: mkConfig(ws), store: mkStore(), ttlMs: 60000 });
  const scope = await resolveScope(registry, { file: 'src/a.js' });
  assert.equal(scope.ok, true);
  assert.equal(scope.mode, 'single');
  assert.equal(scope.repo, null);
  assert.equal(scope.coop, false);
  assert.equal(scope.implicit, true);
  assert.equal(scope.file, undefined);
  assert.ok(samePath(scope.rootPath, ws));
});

test('resolveScope：多仓库模式按 repo / 文件前缀 / rootPath 落到具体仓库', async () => {
  const coop = mkTmp('scope-multi');
  await mkRepo(path.join(coop, 'repoA'));
  await mkRepo(path.join(coop, 'repoB'));
  const registry = new RepoRegistry({ config: mkConfig(coop), store: mkStore(), ttlMs: 60000 });

  const byRepo = await resolveScope(registry, { repo: 'repoA', file: 'src/a.js' });
  assert.equal(byRepo.ok, true);
  assert.equal(byRepo.repo, 'repoA');
  assert.ok(samePath(byRepo.rootPath, path.join(coop, 'repoA')));
  assert.equal(byRepo.file, 'src/a.js');

  // repo 名大小写不敏感
  const byUpper = await resolveScope(registry, { repo: 'REPOB' });
  assert.equal(byUpper.repo, 'repoB');

  const byPrefix = await resolveScope(registry, { file: 'repoB/src/b.js' });
  assert.equal(byPrefix.repo, 'repoB');
  assert.equal(byPrefix.file, 'src/b.js');
  assert.equal(byPrefix.inferred, true);

  const byRoot = await resolveScope(registry, { rootPath: path.join(coop, 'repoA') });
  assert.equal(byRoot.repo, 'repoA');

  // 无归属信息 → 协同区级
  const coopLevel = await resolveScope(registry, { file: 'notes.md' });
  assert.equal(coopLevel.ok, true);
  assert.equal(coopLevel.repo, null);
  assert.equal(coopLevel.coop, true);
  assert.ok(samePath(coopLevel.rootPath, coop));
});

test('resolveScope：多仓库下 file 未带前缀时按真实路径归属仓库，避免漏审放行', async () => {
  const coop = mkTmp('scope-infer');
  await mkRepo(path.join(coop, 'repoA'));
  await mkRepo(path.join(coop, 'repoB'));
  fs.mkdirSync(path.join(coop, 'repoA', 'src'), { recursive: true });
  fs.writeFileSync(path.join(coop, 'repoA', 'src', 'a.js'), 'export const a = 1;\n', 'utf8');
  const registry = new RepoRegistry({ config: mkConfig(coop), store: mkStore(), ttlMs: 60000 });

  // 相对路径落在 repoA 内：归属 repoA，并归一为仓库内相对路径
  const rel = await resolveScope(registry, { file: 'src/a.js' });
  assert.equal(rel.ok, true);
  assert.equal(rel.repo, 'repoA');
  assert.equal(rel.file, 'src/a.js');
  assert.equal(rel.inferred, true);
  assert.ok(samePath(rel.rootPath, path.join(coop, 'repoA')));

  // 绝对路径同样能判出归属仓库
  const abs = await resolveScope(registry, { file: path.join(coop, 'repoB', 'src', 'a.js') });
  assert.equal(abs.repo, 'repoB');
  assert.equal(abs.file, 'src/a.js');

  // 协同区根下、不属于任何仓库的文件仍按协同区级处理
  fs.writeFileSync(path.join(coop, 'notes.md'), '# notes\n', 'utf8');
  const coopLevel = await resolveScope(registry, { file: 'notes.md' });
  assert.equal(coopLevel.repo, null);
  assert.equal(coopLevel.coop, true);
});

test('resolveScope：仓库不存在时返回 repo_not_found 与可选仓库列表', async () => {
  const coop = mkTmp('scope-miss');
  await mkRepo(path.join(coop, 'repoA'));
  const registry = new RepoRegistry({ config: mkConfig(coop), store: mkStore(), ttlMs: 60000 });
  const scope = await resolveScope(registry, { repo: 'nope' });
  assert.equal(scope.ok, false);
  assert.equal(scope.code, 'repo_not_found');
  assert.deepEqual(scope.available, ['repoA']);
  assert.match(scope.error, /未找到仓库: nope/);

  const emptyCoop = mkTmp('scope-miss-empty');
  fs.mkdirSync(path.join(emptyCoop, '.zonghen'), { recursive: true });
  const registry2 = new RepoRegistry({ config: mkConfig(emptyCoop), store: mkStore(), ttlMs: 60000 });
  const scope2 = await resolveScope(registry2, { repo: 'nope' });
  assert.equal(scope2.ok, false);
  assert.match(scope2.error, /协同区内未发现 git 仓库/);
});

// ---------------- 4. worktree：单仓库路径不变，多仓库落在协同区 ----------------

test('worktreePathOf：单仓库保持 <root>/<task>，多仓库为 <root>/<repo>/<task>', async () => {
  const coop = mkTmp('wtpath');
  const config = mkConfig(coop);
  assert.equal(worktreePathOf(config, 't1'), path.join(coop, '.zonghen', 'wt', 't1'));
  assert.equal(worktreePathOf(config, 't1', 'repoA'), path.join(coop, '.zonghen', 'wt', 'repoA', 't1'));
  assert.equal(worktreeRoot(config), path.join(coop, '.zonghen', 'wt'));
  assert.throws(() => worktreePathOf(config, 't1', '../evil'), /repo 含非法字符/);
});

test('createWorktree：多仓库 worktree 落在协同区 .zonghen/wt/<repo>/<task>，用仓库根建', async () => {
  const coop = mkTmp('wt-create');
  const repoA = path.join(coop, 'repoA');
  await mkRepo(repoA);
  const config = mkConfig(coop);

  const info = await createWorktree(config, 'multi1', 'HEAD', { repo: 'repoA', repoRoot: repoA });
  const expected = path.join(coop, '.zonghen', 'wt', 'repoA', 'multi1');
  assert.equal(info.repo, 'repoA');
  assert.equal(info.taskId, 'multi1');
  assert.ok(samePath(info.dir, expected));
  assert.ok(fs.existsSync(expected));
  assert.ok(samePath(info.rootPath, repoA));

  // 仓库自身工作树不被打扰：新工作树登记在仓库的 worktree 列表里
  const listed = (await git(repoA, ['worktree', 'list', '--porcelain']))
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => normPath(l.slice(9).trim()));
  assert.ok(listed.includes(normPath(expected)));

  const fromRegistry = await listWorktrees(config, { repo: 'repoA', repoRoot: repoA });
  assert.equal(fromRegistry.length, 1);
  assert.equal(fromRegistry[0].taskId, 'multi1');
  assert.equal(fromRegistry[0].repo, 'repoA');

  const removed = await removeWorktree(config, 'multi1', { repo: 'repoA', repoRoot: repoA });
  assert.equal(removed.repo, 'repoA');
  assert.equal(fs.existsSync(expected), false);
});

test('createWorktree：单仓库模式路径与报错文案保持旧行为', async () => {
  const ws = mkTmp('wt-single');
  await mkRepo(ws);
  const config = mkConfig(ws);
  const info = await createWorktree(config, 's1');
  assert.ok(samePath(info.dir, path.join(ws, '.zonghen', 'wt', 's1')));
  assert.equal(info.repo, undefined);
  await removeWorktree(config, 's1');

  const notRepo = mkTmp('wt-norepo');
  fs.mkdirSync(path.join(notRepo, 'repoX'), { recursive: true });
  const cfg2 = mkConfig(notRepo);
  await assert.rejects(
    () => createWorktree(cfg2, 's2', 'HEAD', { repo: 'repoX', repoRoot: path.join(notRepo, 'repoX') }),
    /仓库 repoX 不是 git 仓库/,
  );
  await assert.rejects(() => createWorktree(cfg2, 's3'), /工作区不是 git 仓库/);
});

// ---------------- 5. 规则回灌：仓库级 + 协同区汇总双写 ----------------

test('writeRulesFiles：指定仓库时双写仓库内规则与协同区汇总规则', async () => {
  const coop = mkTmp('rules');
  const repoA = path.join(coop, 'repoA');
  const repoB = path.join(coop, 'repoB');
  await mkRepo(repoA);
  await mkRepo(repoB);
  const config = mkConfig(coop);
  const store = mkStore([
    findingOf('src/a.js', 'repoA', { message: '仓库A的问题' }),
    findingOf('src/b.js', 'repoB', { message: '仓库B的问题' }),
    findingOf('notes.md', null, { message: '协同区级的问题' }),
  ]);

  const res = writeRulesFiles(config, store, { repo: 'repoA', repoRoot: repoA });
  const repoTarget = path.join(repoA, DEFAULT_RULES_PATH);
  const coopTarget = path.join(coop, DEFAULT_RULES_PATH);
  assert.ok(samePath(res.primary, repoTarget));
  assert.deepEqual(res.written.map(normPath), [normPath(repoTarget), normPath(coopTarget)]);

  const repoText = fs.readFileSync(repoTarget, 'utf8');
  assert.match(repoText, /仓库A的问题/);
  assert.doesNotMatch(repoText, /仓库B的问题/);

  const coopText = fs.readFileSync(coopTarget, 'utf8');
  assert.match(coopText, /仓库A的问题/);
  assert.match(coopText, /仓库B的问题/);
  assert.match(coopText, /协同区级的问题/);
});

test('writeRulesFile：未指定仓库时只写 workspace，返回单路径保持旧契约', async () => {
  const ws = mkTmp('rules-single');
  await mkRepo(ws);
  const config = mkConfig(ws);
  const store = mkStore([findingOf('a.js', null, { message: '单仓库问题' })]);
  const written = writeRulesFile(config, store);
  assert.equal(typeof written, 'string');
  assert.ok(samePath(written, path.join(ws, DEFAULT_RULES_PATH)));
  assert.match(fs.readFileSync(written, 'utf8'), /单仓库问题/);
});

test('writeRulesFiles：repoRoot 等于 workspace（单仓库模式）时只写一处', async () => {
  const ws = mkTmp('rules-same');
  await mkRepo(ws);
  const config = mkConfig(ws);
  const store = mkStore([findingOf('a.js', null)]);
  const res = writeRulesFiles(config, store, { repo: null, repoRoot: ws });
  assert.equal(res.written.length, 1);
  assert.ok(samePath(res.written[0], path.join(ws, DEFAULT_RULES_PATH)));
});
