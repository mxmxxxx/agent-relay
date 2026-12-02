import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { enroll, inspectCard, publicCard } from './code-projects.mjs';
import { codeService, modelMatchesBuilder } from './code-service.mjs';
import { runDispatch } from './dispatch.mjs';
import { createEngine } from './engine.mjs';

test('the checkout CLI and a linked personal skill both run from an unrelated project', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'relay-skill-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const installed = path.join(cwd, 'agent-relay');
  await symlink(path.join(import.meta.dirname, 'skills', 'agent-relay'), installed,
    process.platform === 'win32' ? 'junction' : 'dir');
  const help = cli => execFileSync(process.execPath, [cli, '--help'], { cwd, encoding: 'utf8' });
  const fromSkill = help(path.join(installed, 'scripts', 'dispatch.mjs'));
  assert.match(fromSkill, /task <builder> <reviewer>/);
  assert.equal(help(path.join(import.meta.dirname, 'dispatch.mjs')), fromSkill);
});

test('Grok Bot dispatches both general tasks and Antigravity worktree cards end-to-end via dispatch.mjs', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'relay-grok-dispatch-'));
  const dataDir = path.join(folder, 'data');
  const repo = path.join(folder, 'repo');
  let engine;
  t.after(async () => {
    engine?.close();
    await rm(folder, { recursive: true, force: true });
  });

  const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=Relay Test', '-c', 'user.email=relay@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=' + path.join(folder, 'empty-hooks'), '-C', cwd, ...args
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  await mkdir(path.join(repo, 'docs', 'tasks'), { recursive: true });
  await mkdir(path.join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'core.autocrlf', 'false');
  await writeFile(path.join(repo, 'src', 'feature.js'), 'export const enabled = false;\n');
  await writeFile(path.join(repo, 'docs', 'tasks', 'AGY-01.md'), [
    '# AGY-01 Enable feature flag',
    '- builder: Antigravity',
    '- reviewer: Claude',
    '- branch: wp/AGY-01-enable-flag',
    '- allowed paths: src/**',
    '- status: ready',
    '',
    'Flip enabled to true in src/feature.js.'
  ].join('\n'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Add AGY-01 fixture');
  await enroll(dataDir, 'demoapp', repo);

  const adapters = {
    agents: [
      { id: 'antigravity', label: 'Antigravity CLI', roles: ['build', 'review'], available: true, codeAvailable: true, detail: 'ok' },
      { id: 'claude', label: 'Claude Code', roles: ['build', 'review'], available: true, authStatus: 'logged_in', detail: 'ok' },
      { id: 'grokbot', label: 'Grok Bot', roles: [], available: false, detail: 'dispatcher' }
    ],
    codeModels: async () => ['antigravity', 'antigravity-pro'],
    async runStep({ job, stage }) {
      if (stage === 'build') {
        assert.equal(job.builder, 'antigravity');
        return { text: 'Antigravity 方案草稿：已整理缓存键与失效机制，满足全部约束条件。' };
      }
      assert.equal(job.reviewer, 'claude');
      return { verdict: 'pass', text: 'Claude 复审通过：结构清晰且边界完整。' };
    },
    async codeBuild({ builder, worktree, model, prompt }) {
      assert.equal(builder, 'antigravity');
      assert.equal(model, 'antigravity');
      assert.match(prompt, /Antigravity builder/);
      await writeFile(path.join(worktree, 'src', 'feature.js'), 'export const enabled = true;\n');
      return { text: 'Updated src/feature.js and verified flag.' };
    },
    async codeReview(input, _signal, reviewerId) {
      assert.equal(reviewerId, 'claude');
      assert.match(input.diff, /\+export const enabled = true;/);
      return { verdict: 'pass', text: 'Claude verified diff in src/feature.js.' };
    }
  };

  const code = codeService({ dataDir, adapters, liveEnabled: true });
  engine = createEngine({ dataDir, runStep: code.runStep });

  // Minimal-privilege router matching server.mjs routes without opening a TCP port.
  async function fetchImpl(url, init = {}) {
    const route = new URL(url).pathname;
    const method = init.method || 'GET';
    const reply = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body
    });
    try {
      if (method === 'GET' && route === '/api/agents') return reply(200, { agents: adapters.agents });
      if (method === 'GET' && route === '/api/code/catalog') return reply(200, await code.catalog());
      const cardMatch = /^\/api\/code\/cards\/([\w-]+)\/([\w-]+)$/.exec(route);
      if (method === 'GET' && cardMatch) {
        return reply(200, { card: publicCard(await inspectCard(dataDir, cardMatch[1], cardMatch[2])) });
      }
      const previewMatch = /^\/api\/code\/preview\/([\w-]+)\/([\w-]+)\/([a-z0-9_.-]+)$/.exec(route);
      if (method === 'GET' && previewMatch) {
        const [, project, card, model] = previewMatch;
        const c = publicCard(await inspectCard(dataDir, project, card));
        const catalog = await code.catalog();
        if (!catalog.models.includes(model) || !modelMatchesBuilder(c.builder || 'codex', model)) {
          return reply(400, { error: '模型不匹配。' });
        }
        return reply(200, { preview: true, selection: { project, card, model }, card: c });
      }
      const jobMatch = /^\/api\/jobs\/([a-f0-9-]{36})$/.exec(route);
      if (method === 'GET' && jobMatch) {
        const job = engine.list().find(j => j.id === jobMatch[1]);
        return job ? reply(200, { job }) : reply(404, { error: '未找到任务。' });
      }
      if (method === 'POST' && init.headers?.['X-Relay-Action'] === '1') {
        const body = JSON.parse(init.body);
        if (route === '/api/jobs') return reply(201, { job: engine.create(body) });
        if (route === '/api/code/jobs') return reply(201, { job: await code.submit(engine, body) });
      }
      return reply(404, { error: 'Not found' });
    } catch (error) {
      return reply(error.status || 500, { error: error.message });
    }
  }

  // 1. Discover agents and code catalog
  const discovered = (await runDispatch(['agents'], { fetchImpl })).data;
  assert.equal(discovered.agents.find(a => a.id === 'antigravity').available, true);
  assert.deepEqual(discovered.code, { models: ['antigravity', 'antigravity-pro'], projects: ['demoapp'] });

  // 2. Preview & execute a direct Grok Bot -> Antigravity -> Claude task via stdin
  const previewTask = (await runDispatch(
    ['task', 'antigravity', 'claude', '设计缓存键规范', '给出接口缓存键与失效规则。', 'grokbot'],
    { fetchImpl }
  )).data;
  assert.equal(previewTask.preview, true);
  assert.equal(previewTask.selection.seat, 'grokbot');
  assert.equal(engine.list().length, 0);

  const preview = args => runDispatch(['task','antigravity','claude','审核',...args],{fetchImpl});
  assert.equal((await preview(['- 第一项\n- 第二项'])).data.selection.briefLength,'- 第一项\n- 第二项'.length);
  assert.equal((await preview(['--','--literal brief'])).data.selection.briefLength,'--literal brief'.length);
  await assert.rejects(preview(['brief','--lvie']), /未知的 task 选项 --lvie/);
  const reviewerAgent=adapters.agents.find(a=>a.id==='claude');
  reviewerAgent.authStatus='logged_out';
  await assert.rejects(preview(['brief']), /待登录/);
  reviewerAgent.authStatus='logged_in';

  const liveTask = (await runDispatch(
    ['task', 'antigravity', 'claude', '设计缓存键规范', '-', 'grokbot', '--live'],
    { fetchImpl, stdin: Readable.from(['给出接口缓存键与失效规则。\n']) }
  )).data;
  // Duplicate submission with identical payload deduplicates to the same job ID
  reviewerAgent.available=false;
  const duplicateTask = (await runDispatch(
    ['task', 'antigravity', 'claude', '设计缓存键规范', '给出接口缓存键与失效规则。', 'grokbot', '--live'],
    { fetchImpl }
  )).data;
  reviewerAgent.available=true;
  assert.equal(duplicateTask.job.id, liveTask.job.id);

  const finishedTask = (await runDispatch(['wait', liveTask.job.id, '10'], { fetchImpl })).data.job;
  assert.equal(finishedTask.status, 'completed');
  assert.equal(finishedTask.seat, 'grokbot');
  assert.equal(finishedTask.events[0].from, 'grokbot');
  assert.equal(finishedTask.events[0].to, 'antigravity');
  assert.ok(finishedTask.events.some(e => e.type === 'review_passed' && e.from === 'claude'));

  // 3. Preview & execute an Antigravity Git worktree code card (defaulting model to 'antigravity')
  const cardPreview = (await runDispatch(['submit', 'demoapp', 'AGY-01'], { fetchImpl })).data;
  assert.equal(cardPreview.preview, true);
  assert.equal(cardPreview.selection.model, 'antigravity');
  assert.equal(cardPreview.card.builder, 'antigravity');

  const submittedCard = (await runDispatch(['submit', 'demoapp', 'AGY-01', 'antigravity', 'grok-helper', '--live'], { fetchImpl })).data;
  const finishedCard = (await runDispatch(['wait', submittedCard.job.id, '15'], { fetchImpl })).data.job;
  assert.equal(finishedCard.status, 'completed');
  assert.equal(finishedCard.builder, 'antigravity');
  assert.equal(finishedCard.reviewer, 'claude');
  assert.equal(finishedCard.work.seat, 'grok-helper');
  assert.equal(await readFile(path.join(finishedCard.work.worktree, 'src', 'feature.js'), 'utf8'), 'export const enabled = true;\n');
  assert.equal(await readFile(path.join(repo, 'src', 'feature.js'), 'utf8'), 'export const enabled = false;\n');
});
