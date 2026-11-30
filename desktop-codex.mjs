import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validModel = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;
const defaultTurnTimeout = 60 * 60 * 1000;
const worktreeRules = 'Work only in the provided Git worktree. Implement and test the requested changes there. ' +
  'Leave changes for the operator to inspect. Do not push, merge, publish, open pull requests, or change other checkouts.';

function environment() {
  const env = {};
  for (const name of ['HOME','USERPROFILE','HOMEDRIVE','HOMEPATH','LOCALAPPDATA','APPDATA','SystemRoot',
    'WINDIR','ComSpec','PATHEXT','ProgramFiles','ProgramFiles(x86)','PATH','TEMP','TMP','TMPDIR','LANG',
    'LC_ALL','XDG_CONFIG_HOME','XDG_RUNTIME_DIR','CODEX_HOME','CODEX_API_KEY','HTTPS_PROXY','HTTP_PROXY','NO_PROXY']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function openProcess(executable, args) {
  const child = spawn(executable, args, {
    shell: false, windowsHide: true, cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], env: environment(),
  });
  const pending = new Map();
  const events = new EventEmitter();
  let serial = 0;
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    const error = new Error('Codex 本机连接已断开。若已开始任务，请先在原会话核实进度。');
    for (const task of pending.values()) { clearTimeout(task.timer); task.reject(error); }
    pending.clear();
    events.emit('disconnected', error);
    child.stdin.destroy();
    child.kill();
  }
  const write = message => {
    if (closed || !child.stdin.writable) throw new Error('Codex 本机连接不可用。');
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  child.stderr.resume(); // Vendor diagnostics may contain personal account or local environment details.
  child.on('error', stop);
  child.once('close', stop);
  child.stdin.on('error', stop);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (closed || !line) return;
    let msg;
    try { msg = JSON.parse(line); }
    catch { stop(); return; }
    if (msg.method && msg.id !== undefined) {
      // This local runner has no interactive approval or external tools of its own.
      // Reject server requests instead of accepting escalations on the operator's behalf.
      try { write({ id: msg.id, error: {code: -32601, message: 'Unsupported client request.'} }); }
      catch { stop(); }
      return;
    }
    if (msg.method) { events.emit('notice', msg.method, msg.params); return; }
    const task = pending.get(msg.id);
    if (!task) return;
    pending.delete(msg.id);
    clearTimeout(task.timer);
    if (msg.error) task.reject(new Error(`Codex 拒绝了 ${task.method}（${Number(msg.error.code) || 'RPC'}）。`));
    else task.resolve(msg.result);
  });
  return {
    events, notify(method) { write({ method }); }, close: stop,
    request(method, params, timeout = 30000) {
      if (closed) return Promise.reject(new Error('Codex 本机连接不可用。'));
      return new Promise((resolve, reject) => {
        const id = ++serial;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`等待 Codex ${method} 超时，请在原会话核实进度。`));
        }, timeout);
        pending.set(id, { method, timer, resolve, reject });
        try { write({ id, method, params }); } catch { stop(); }
      });
    },
  };
}

async function connectNative(executable, signal) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new Error('需要已核实的 Codex 原生程序绝对路径。');
  for (const transport of ['proxy', '--stdio']) {
    signal?.throwIfAborted();
    const rpc = openProcess(executable, ['app-server', transport]);
    const abort = () => rpc.close();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'agent_relay', title: 'Agent Relay', version: '1.0' },
        capabilities: {},
      }, transport === 'proxy' ? 3500 : 15000);
      rpc.notify('initialized');
      return rpc;
    } catch (error) {
      rpc.close();
      signal?.throwIfAborted();
      if (transport === '--stdio') throw error;
      // Only the read-only handshake may fall back. Never replay thread or turn mutations.
    } finally { signal?.removeEventListener('abort', abort); }
  }
}

async function modelNames(rpc) {
  const names = new Set();
  const cursors = new Set();
  let cursor;
  do {
    const result = await rpc.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(result?.data)) throw new Error('Codex 模型目录格式无效。');
    for (const item of result.data) {
      if (item && item.hidden === false && typeof item.model === 'string' && validModel.test(item.model)) names.add(item.model);
    }
    cursor = result.nextCursor;
    if (cursor != null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) throw new Error('Codex 模型分页游标无效。');
    cursors.add(cursor);
  } while (cursor);
  return [...names];
}

export async function listCodexModels({ executable, connect = connectNative }) {
  const rpc = await connect(executable);
  try { return await modelNames(rpc); }
  finally { rpc.close(); }
}

function samePath(left, right) {
  return typeof left === 'string' && path.isAbsolute(left) &&
    path.relative(path.toNamespacedPath(left), path.toNamespacedPath(right)) === '';
}

export async function worktreePath(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('需要独立 Git 工作树的绝对路径。');
  const cwd = await realpath(input);
  const marker = path.join(cwd, '.git');
  const s = await lstat(marker);
  if (!s.isFile() || s.size > 8192) throw new Error('请选择已准备好的独立 Git 工作树。');
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(await readFile(marker, 'utf8'));
  if (!match) throw new Error('Git 工作树标识无效。');
  const admin = await realpath(path.resolve(cwd, match[1]));
  const back = (await readFile(path.join(admin, 'gitdir'), 'utf8')).trimEnd();
  if (!back || !samePath(await realpath(path.resolve(admin, back)), marker)) throw new Error('Git 工作树与所属仓库的记录不匹配。');
  return cwd;
}

function lastAnswer(items) {
  return items?.filter(item => item?.type === 'agentMessage' && item.phase !== 'commentary' &&
    typeof item.text === 'string' && item.text.trim()).at(-1)?.text.trim();
}

async function runTurn(rpc, {threadId, cwd, prompt, model, signal, turnTimeoutMs}) {
  signal?.throwIfAborted();
  // Notifications may arrive before the request reply supplies the new turn ID.
  const observed = new Map();
  let turnId;
  let stopped = false;
  let accept, reject;
  const completion = new Promise((ok, fail) => { accept = ok; reject = fail; });
  completion.catch(() => {}); // A disconnect can arrive before turn/start returns.
  function finishIfReady() {
    const record = observed.get(turnId);
    if (!record?.turn) return;
    if (record.turn.status !== 'completed') { reject(new Error('Codex 本轮已失败或中断，请在原会话查看详情。')); return; }
    const text = lastAnswer(record.turn.items) || record.text;
    if (!text || text.length > 250000) { reject(new Error('Codex 本轮缺少有效的最终答复。')); return; }
    accept({ threadId, text });
  }
  const notice = (method, p) => {
    if (p?.threadId !== threadId || !['item/completed','turn/completed'].includes(method)) return;
    const id = method === 'turn/completed' ? p.turn?.id : p.turnId;
    if (!id || (turnId && turnId !== id)) return;
    const record = observed.get(id) || {};
    if (method === 'turn/completed') record.turn = p.turn;
    else record.text = lastAnswer([p.item]) || record.text;
    observed.set(id, record);
    finishIfReady();
  };
  function abort() {
    if (turnId) rpc.request('turn/interrupt', { threadId, turnId }, 3000).catch(() => {});
    reject(new Error('Codex 任务已取消，请在原会话确认最终状态。'));
  }
  rpc.events.on('notice', notice);
  rpc.events.on('disconnected', reject);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    const error = new Error('等待 Codex 本轮完成已超时，结果未知。请在原会话核实进度后再决定下一步。');
    Object.assign(error, {code:'CODEX_TURN_OUTCOME_UNKNOWN', threadId, turnId});
    reject(error);
  }, turnTimeoutMs);
  try {
    rpc.request('turn/start', {
      threadId, cwd, model, approvalPolicy: 'never',
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    }, 60000).then(started => {
      if (stopped) return;
      const turn = started?.turn;
      turnId = turn?.id;
      if (typeof turnId !== 'string' || !turnId) throw new Error('Codex 未返回本轮标识，请先检查原会话。');
      if (['completed','failed','interrupted'].includes(turn.status)) {
        const record = observed.get(turnId) || {};
        record.turn ??= turn;
        observed.set(turnId, record);
      }
      if (signal?.aborted) abort();
      else finishIfReady();
    }).catch(reject);
    return await completion;
  } finally {
    stopped = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    rpc.events.off('notice', notice);
    rpc.events.off('disconnected', reject);
  }
}

export async function runDesktopCodex({ executable, worktree, model, prompt, threadId, onThread, signal, title,
  turnTimeoutMs = Number(process.env.RELAY_CODEX_TURN_TIMEOUT_MS ?? defaultTurnTimeout), connect = connectNative }) {
  if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs < 1 || turnTimeoutMs > 2147483647) {
    throw new Error('Codex 等待上限必须是有效的正整数毫秒。');
  }
  if (typeof model !== 'string' || !validModel.test(model)) throw new Error('无效的 Codex 模型名。');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 100000) throw new Error('Codex 任务说明为空或过长。');
  if (threadId != null && (typeof threadId !== 'string' || !uuid.test(threadId))) throw new Error('无效的 Codex 会话 ID。');
  if (onThread != null && typeof onThread !== 'function') throw new Error('会话记录回调无效。');
  const cwd = await worktreePath(worktree);
  signal?.throwIfAborted();
  const rpc = await connect(executable, signal);
  try {
    if (!(await modelNames(rpc)).includes(model)) throw new Error('当前本机 Codex 模型目录中没有所选模型。');
    signal?.throwIfAborted();
    const options = {
      cwd, model, sandbox: 'workspace-write', approvalPolicy: 'never',
      developerInstructions: worktreeRules,
      config: { web_search: 'disabled', sandbox_workspace_write: {network_access: false}, features: {apps: false} },
    };
    if (threadId) {
      const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false });
      if (thread?.id !== threadId || !samePath(thread.cwd, cwd)) throw new Error('会话与本任务的工作树不匹配。');
      if (thread.status?.type === 'active') throw new Error('原会话正在工作，请先检查现有运行。');
    }
    signal?.throwIfAborted();
    const opened = threadId
      ? await rpc.request('thread/resume', { threadId, ...options })
      : await rpc.request('thread/start', { ...options, ephemeral: false, serviceName: 'agent_relay' });
    const id = opened?.thread?.id;
    if (typeof id !== 'string' || !uuid.test(id) || (threadId && id !== threadId)) throw new Error('Codex 未确认预期的原生会话 ID。');
    if (onThread) await onThread(id);
    const mismatch = [];
    if (opened.thread.ephemeral !== false) mismatch.push('持久会话');
    if (opened.model !== model) mismatch.push('模型');
    if (!samePath(opened.cwd, cwd)) mismatch.push('工作树');
    if (opened.approvalPolicy !== 'never') mismatch.push('审批权限');
    if (opened.sandbox?.type !== 'workspaceWrite') mismatch.push('工作树写入权限');
    if (opened.sandbox?.networkAccess === true) mismatch.push('网络权限');
    if (mismatch.length) {
      throw new Error('Codex 配置未确认：' + mismatch.join('、') + '。尚未开始模型执行。');
    }
    const answer = await runTurn(rpc, { threadId: id, cwd, model, prompt, signal, turnTimeoutMs });
    if (!threadId && typeof title === 'string' && title.trim()) {
      // Some versions only materialize a persistent thread after its first turn.
      // A cosmetic naming failure cannot invalidate a completed coding task.
      await rpc.request('thread/name/set', { threadId: id, name: title.trim().slice(0, 200) }, 3000).catch(() => {});
    }
    return answer;
  } finally { rpc.close(); }
}
