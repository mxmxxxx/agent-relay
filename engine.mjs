import {normalizeReview} from './external-review.mjs';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

const MAX_ACTIVE = 2;
const MAX_REVISIONS = 2;
const inProgress = new Set(['queued', 'building', 'reviewing']);

function problem(status, message) {
  return Object.assign(new Error(message), { status, statusCode: status });
}

function requiredText(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw problem(400, `${name} must be non-empty text of at most ${max} characters.`);
  }
  return value.trim();
}

function event(type, from, to, text) {
  return { id: randomUUID(), at: new Date().toISOString(), type, from, to, text };
}

// Unique claim files avoid removing a new owner's lock when recovering a stale PID.
// Two simultaneous starters may both back off. They can never both own the directory.
function claimDirectory(dir) {
  const own = `.relay-owner-${process.pid}-${randomUUID()}`;
  writeFileSync(join(dir, own), '', { flag: 'wx', mode: 0o600 });
  const release = () => rmSync(join(dir, own), { force: true });
  try {
    for (const name of readdirSync(dir)) {
      const match = /^\.relay-owner-(\d+)-[0-9a-f-]{36}$/.exec(name);
      if (!match || name === own) continue;
      try {
        process.kill(Number(match[1]), 0);
      } catch (error) {
        if (error.code === 'ESRCH') {
          rmSync(join(dir, name), { force: true });
          continue;
        }
        if (error.code !== 'EPERM') throw error;
      }
      throw problem(409, 'Another HEFU instance already owns this data directory.');
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function snapshot(directory, job) {
  const file = join(directory, job.id + '.json');
  const tmp = join(directory, '.' + randomUUID() + '.tmp');
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(job));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
    if (process.platform !== 'win32') {
      const parent = openSync(directory, 'r');
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

function loadJobs(directory) {
  const all = new Map();
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    const job = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    if (name !== job.id + '.json' || !Array.isArray(job.events) || !Number.isSafeInteger(job.sequence)) {
      throw new Error(`Invalid job snapshot: ${name}`);
    }
    const loaded = job.kind === 'external_review' ? job : { approvalAt: 'finish', handoffApproved: false, maxRevisions: MAX_REVISIONS, ...job };
    // Earlier versions left exhausted text reviews pointing at the rejected draft.
    if (!loaded.work && loaded.status === 'failed' && loaded.nextStage === 'review' &&
        loaded.revision >= loaded.maxRevisions &&
        loaded.events.findLast(e => e.type === 'review_revise' || e.type === 'build_result')?.type === 'review_revise') {
      loaded.nextStage = null;
      loaded.failureReason = 'revision_limit';
    }
    all.set(job.id, loaded);
  }
  return all;
}

export function createEngine({ dataDir, runStep, onChange = () => {}, validateNewJob }) {
  if (typeof runStep !== 'function' || typeof onChange !== 'function') {
    throw new TypeError('runStep and onChange must be functions.');
  }
  const root = resolve(dataDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const release = claimDirectory(root);
  const directory = join(root, 'jobs');
  let jobs;
  let closed = false;
  let scheduled = false;
  let sequence = 0;
  const active = new Map();

  function save(job) {
    job.updatedAt = job.events.at(-1).at;
    snapshot(directory, job);
    jobs.set(job.id, job);
    try { onChange(structuredClone(job)); }
    catch (error) { process.emitWarning(`HEFU notification failed: ${error.message}`); }
    return structuredClone(job);
  }

  function lookup(id) {
    const job = jobs.get(id);
    if (!job) throw problem(404, 'Job not found.');
    return job;
  }

  function change(id, fields, ...events) {
    const previous = lookup(id);
    return save({ ...previous, ...fields, events: [...previous.events, ...events] });
  }

  function interrupt(job) {
    change(job.id, { status: 'interrupted' },
      event('interrupted', 'system', 'human', 'Execution stopped. Check the last stage before retrying.'));
  }

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    jobs = loadJobs(directory);
    for (const job of jobs.values()) {
      sequence = Math.max(sequence, job.sequence);
      if (inProgress.has(job.status)) interrupt(job);
    }
  } catch (error) {
    release();
    throw error;
  }

  function ensureOpen() {
    if (closed) throw problem(503, 'The HEFU instance is closed.');
  }

  async function run(id, controller) {
    const signal = controller.signal;
    try {
      while (!signal.aborted) {
        const current = lookup(id);
        const stage = current.nextStage;
        const building = stage === 'build';
        const agent = building ? current.builder : current.reviewer;
        const started = change(id, { status: building ? 'building' : 'reviewing' },
          event(building ? 'build_started' : 'review_started', 'system', agent,
            building ? 'Build started.' : 'Review started.'));
        if (signal.aborted) return;
        const onThread = threadId => {
          if (signal.aborted || !started.work) throw new Error('This task cannot attach a code thread.');
          if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(threadId)) throw new Error('Invalid Codex thread ID.');
          const old = lookup(id).codexThreadId;
          if (old && old !== threadId) throw new Error('Codex returned a different thread for this task.');
          if (!old) change(id, {codexThreadId:threadId}, event('codex_thread',agent,'human','Codex thread: '+threadId));
        };
        const result = await runStep({ job: started, stage, signal, onThread });
        if (signal.aborted) return;
        const output = requiredText(result?.text, 'Worker output', 250000);
        if ((!building || result.verdict !== undefined) && !['pass', 'revise'].includes(result.verdict)) {
          throw new Error('Worker returned an invalid verdict.');
        }
        if (current.directReview) {
          if (result.actualModel !== current.directReview.model) throw new Error('审阅回执未确认使用所选模型，任务已停止。');
          const passed = result.verdict === 'pass';
          const directReview = {...current.directReview, actualModel:result.actualModel, verdict:result.verdict};
          change(id, {status:passed ? 'completed' : 'changes_requested', nextStage:null, directReview},
            event(passed ? 'review_passed' : 'review_revise', agent, current.seat, output));
          return;
        }
        if (building) {
          if (current.approval && current.approvalAt === 'handoff' && !current.handoffApproved) {
            change(id, { status: 'awaiting_approval', nextStage: 'review' },
              event('build_result', agent, 'human', output),
              event('approval_requested', 'system', 'human', 'Build ready. Approve the handoff before review starts.'));
            return;
          }
          change(id, { status: 'queued', nextStage: 'review' },
            event('build_result', agent, current.reviewer, output));
          continue;
        }
        if (result.verdict === 'revise') {
          const feedback = event('review_revise', agent, current.builder, output);
          if (current.revision >= current.maxRevisions) {
            // Code reviews can be retried after an operator edits the worktree. Text drafts are immutable.
            const stopped = current.work ? {status:'failed'} : {status:'failed', nextStage:null, failureReason:'revision_limit'};
            change(id, stopped, feedback,
              event('failed', 'system', 'human', `Review requested changes. Revision limit reached (${current.maxRevisions}).`));
            return;
          }
          change(id, { status: 'queued', nextStage: 'build', revision: current.revision + 1 }, feedback);
          continue;
        }
        const passed = event('review_passed', agent, 'system', output);
        if (current.approval && current.approvalAt === 'finish') {
          change(id, { status: 'awaiting_approval', nextStage: null }, passed,
            event('approval_requested', 'system', 'human', 'Review passed. Awaiting your decision.'));
        } else {
          change(id, { status: 'completed', nextStage: null }, passed,
            event('completed', 'system', 'human', 'Review passed. Job completed.'));
        }
        return;
      }
    } catch (error) {
      if (!signal.aborted) change(id, { status: 'failed' },
        event('failed', 'system', 'human', String(error?.message || error).slice(0, 4000)));
    } finally {
      active.delete(id);
      schedule();
    }
  }

  function enqueue(input, spec, trustedWork, directReview) {
    if (input.requestId !== undefined) {
      if (typeof input.requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.requestId)) {
        throw problem(400, 'Request ID must be a UUID.');
      }
      spec.requestId = input.requestId.toLowerCase();
      const existing = [...jobs.values()].find(job => job.requestId === spec.requestId);
      if (existing) {
        if (Boolean(existing.work) !== Boolean(trustedWork) ||
            (trustedWork && ['project','card','model','seat'].some(key => existing.work[key] !== trustedWork[key])) ||
            existing.directReview?.model !== directReview?.model || existing.seat !== spec.seat ||
            Object.entries(spec).some(([key,value]) => existing[key] !== value)) {
          throw problem(409, 'Request ID was already used with different job settings.');
        }
        return structuredClone(existing);
      }
    }
    validateNewJob?.(input, trustedWork, directReview);
    const recipient = directReview ? spec.reviewer : spec.builder;
    const created = event('created', trustedWork?.seat || spec.seat || 'human', recipient, spec.brief);
    const saved = save({
      id:randomUUID(), sequence:++sequence, createdAt:created.at, ...spec,
      ...(trustedWork ? {work:trustedWork} : {}), ...(directReview ? {directReview} : {}),
      handoffApproved:false, revision:0, status:'queued', nextStage:directReview ? 'review' : 'build', events:[created],
    });
    schedule();
    return saved;
  }

  function schedule() {
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (closed) return;
      const queued = [...jobs.values()].filter(job => job.status === 'queued' && !active.has(job.id));
      queued.sort((a, b) => a.sequence - b.sequence);
      for (const job of queued) {
        if (closed || active.size >= MAX_ACTIVE) break;
        const controller = new AbortController();
        active.set(job.id, controller);
        run(job.id, controller).catch(error => process.emitWarning(`HEFU storage failure: ${error.message}`));
      }
    });
  }

  return {
    get(id) {
      const job = jobs.get(id);
      return job ? structuredClone(job) : null;
    },
    list() {
      return [...jobs.values()].sort((a, b) => b.sequence - a.sequence).map(job => structuredClone(job));
    },
    importReview(input) {
      ensureOpen();
      const {sourceKey, title, commit, model, report, recipient} = normalizeReview(input);
      // A namespaced receipt digest gives concurrent imports and restarts the same job ID.
      const id = [sourceKey.slice(0,8), sourceKey.slice(8,12), '8' + sourceKey.slice(13,16),
        'a' + sourceKey.slice(17,20), sourceKey.slice(20,32)].join('-');
      const existing = jobs.get(id);
      const seat = recipient ?? 'system';
      if (existing) {
        // Legacy receipts always recorded codex-chat and had no recipient field.
        const legacyReplay = recipient === undefined && existing.externalReview?.recipient === undefined;
        if (existing.kind !== 'external_review' || (!legacyReplay && existing.seat !== seat) ||
            existing.externalReview.sourceKey !== sourceKey ||
            existing.title !== title || existing.externalReview.commit !== commit ||
            existing.externalReview.model !== model || existing.events[0].text !== report) {
          throw problem(409, '该来源回执已登记，内容、提交或接收席位不同。');
        }
        return structuredClone(existing);
      }
      const recorded = event('external_review_recorded', 'claude', seat, report);
      return save({
        id, sequence:++sequence, title, kind:'external_review', mode:'external', status:'recorded',
        seat, reviewer:'claude', externalReview:{sourceKey, commit, model, recipient:seat},
        nextStage:null, createdAt:recorded.at, events:[recorded]
      });
    },
    create(input, trustedWork) {
      ensureOpen();
      const { mode, approval } = input ?? {};
      if (!['live', 'demo'].includes(mode) || typeof approval !== 'boolean') {
        throw problem(400, 'Specify a valid mode and approval setting.');
      }
      const approvalAt = input.approvalAt === undefined ? 'finish' : input.approvalAt;
      if (!['handoff', 'finish'].includes(approvalAt)) throw problem(400, 'Unknown approval stage.');
      const maxRevisions = input.maxRevisions === undefined ? MAX_REVISIONS : input.maxRevisions;
      if (!Number.isInteger(maxRevisions) || maxRevisions < 0 || maxRevisions > MAX_REVISIONS) {
        throw problem(400, 'Revision limit must be an integer from 0 to 2.');
      }
      const title = requiredText(input.title, 'Title', 300);
      const brief = requiredText(input.brief, 'Brief', 50000);
      const builder = requiredText(input.builder, 'Builder', 100);
      const reviewer = requiredText(input.reviewer, 'Reviewer', 100);
      const spec = { title, brief, builder, reviewer, mode, approval, approvalAt, maxRevisions };
      if (input.seat !== undefined) {
        if (typeof input.seat !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,47}$/i.test(input.seat)) {
          throw problem(400, 'Seat must be an alphanumeric identifier of at most 48 characters.');
        }
        spec.seat = input.seat;
      }
      return enqueue(input, spec, trustedWork);
    },
    createReview(input) {
      ensureOpen();
      if (!input || input.reviewer !== 'claude' || (input.seat !== undefined && !['codex-chat','workbench'].includes(input.seat))) {
        throw problem(400, '直接审核由 Codex 对话或本机工作台向 Claude 送审。');
      }
      if (Object.keys(input).some(k => !['reviewer','seat','title','draft','model','requestId','liveConsent'].includes(k))) {
        throw problem(400, '直接审核收到了不支持的参数。');
      }
      const model = input.model;
      if (typeof model !== 'string' || model.length > 128 || !/^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(model)) {
        throw problem(400, '请指定完整 Claude 模型 ID，例如 claude-fable-5-2。');
      }
      const title = requiredText(input.title, 'Title', 250);
      requiredText(input.draft, 'Draft', 8000);
      const spec = {title, brief:input.draft, mode:'live', reviewer:'claude', seat:input.seat ?? 'codex-chat', approval:false, approvalAt:'finish', maxRevisions:0};
      return enqueue(input, spec, undefined, {model,actualModel:null,verdict:null});
    },
    decide(id, input) {
      ensureOpen();
      const action = input?.action;
      if (!['approve', 'reject'].includes(action)) throw problem(400, 'Unknown decision.');
      const job = lookup(id);
      if (job.status !== 'awaiting_approval') throw problem(409, '这项任务已不在待审批状态，请查看最新交接记录。');
      if (action === 'approve' && job.approvalAt === 'handoff') {
        const saved = change(id, { status: 'queued', handoffApproved: true, nextStage: 'review' },
          event('handoff_approved', 'human', job.reviewer, 'Operator approved the handoff to the reviewer.'));
        schedule();
        return saved;
      }
      const status = action === 'approve' ? 'completed' : 'rejected';
      return change(id, { status, nextStage: null },
        event(status, 'human', 'system', action === 'approve' ? 'Approved by operator.' : 'Rejected by operator.'));
    },
    retry(id, validateRetry) {
      ensureOpen();
      const job = lookup(id);
      if (job.failureReason === 'revision_limit') throw problem(409, '已达返工上限，请根据复审意见调整简报并创建新任务。');
      if (!['failed', 'interrupted'].includes(job.status) || active.has(id)) {
        throw problem(409, 'Only a stopped or failed job can be retried.');
      }
      validateRetry?.(job);
      const saved = change(id, { status: 'queued' },
        event('retried', 'human', 'system', `Operator requested retry of the ${job.nextStage} stage.`));
      schedule();
      return saved;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const controller of active.values()) controller.abort();
      try {
        for (const job of jobs.values()) if (inProgress.has(job.status)) interrupt(job);
      } finally {
        release();
      }
    },
  };
}
