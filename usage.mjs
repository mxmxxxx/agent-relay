import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const run = promisify(execFile);
const apps = ['ChatGPT', 'Claude Code', 'Grok Bot', 'Antigravity', 'Cue', 'Muse'];
const day = 86400000;
const week = 7 * day;

function summarize(events, since, label, unit) {
  const bins = Array(7).fill(0);
  for (const { at, count } of events) {
    const age = at - since;
    if (age >= 0 && age <= week) bins[Math.min(6, Math.floor(age / day))] += count;
  }
  const total = bins.reduce((a,b) => a+b, 0);
  return { label, value: total.toLocaleString('zh-CN') + ' ' + unit, bins, unit };
}

// Grok Bot stores its transcript replicas under base32-encoded slice names.
function sliceName(stem) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let name = '', bits = 0, buffer = 0;
  for (const char of stem) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return '';
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      name += String.fromCharCode((buffer >>> bits) & 255);
    }
  }
  return name;
}

function remainingQuota(label, used, at, reset) {
  if (!Number.isFinite(used) || used < 0 || used > 100) return null;
  const remaining = Number((100 - used).toFixed(1));
  return { label, remaining, value: remaining + '%', at: new Date(at).toISOString(),
    reset: reset ? new Date(reset).toISOString() : null };
}

async function claudeQuota(home, now) {
  const file = path.join(home, 'Library/Application Support/Claude/plan-usage-history.json');
  const history = JSON.parse(await readFile(file, 'utf8'));
  if (history.version !== 2 || !Array.isArray(history.samples)) return [];
  const latest = history.samples.filter(s => Number.isFinite(s?.t) && s.t <= now)
    .sort((a,b) => b.t - a.t)[0];
  if (!latest) return [];
  const quotas = [];
  for (const [key, label, duration] of [['fh', '5 小时', 5 * 3600000], ['sd', '7 天', week]]) {
    if (now - latest.t >= duration) continue;
    const quota = remainingQuota('Claude 桌面最近采样账号 · ' + label + '额度剩余', latest.u?.[key], latest.t);
    if (quota) quotas.push(quota);
  }
  return quotas;
}

async function grokQuota(home, now) {
  const dir = path.join(home, 'Library/Application Support/Grok Bot/sand-client-persistence');
  let latest;
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.blob') || !sliceName(file.slice(0,-5)).endsWith('.weekly-usage.cache')) continue;
    let cache;
    try { cache = JSON.parse(await readFile(path.join(dir,file), 'utf8')).value; }
    catch { continue; }
    const reading = cache?.reading;
    if (!Number.isFinite(reading?.readAtMs) || reading.readAtMs > now) continue;
    if (!latest || reading.readAtMs > latest.reading.readAtMs) latest = cache;
  }
  const reading = latest?.reading, usage = reading?.usage;
  if (!usage?.hasNonZeroIncludedLimit || !(usage.nextResetMs > now) || !(latest.expiresAtMs > now)) return [];
  const quota = remainingQuota('Grok Bot 最近采样账号 · 共享周额度剩余', usage.percentUsed, reading.readAtMs, usage.nextResetMs);
  return quota ? [quota] : [];
}

async function grokPrompts(home, since, now) {
  const dir = path.join(home, 'Library/Application Support/Grok Bot/sand-client-persistence');
  const ids = new Map();
  let found = false;
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.blob') || !sliceName(file.slice(0,-5)).includes('.transcript.replicas.')) continue;
    const entries = JSON.parse(await readFile(path.join(dir,file),'utf8')).value?.entries;
    if (!Array.isArray(entries)) continue;
    found = true;
    for (const e of entries) {
      if (e.kind === 'message' && e.role === 'user' && e.id && e.timestampMs >= since && e.timestampMs <= now) ids.set(e.id, { at: e.timestampMs, count: 1 });
    }
  }
  return found ? ids.values() : null;
}

async function antigravityChats(home, since, now) {
  const file = path.join(home, '.gemini/antigravity/conversation_summaries.db');
  const db = pathToFileURL(file);
  db.searchParams.set('mode', 'ro');
  const wal = await stat(file + '-wal').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!wal) db.searchParams.set('immutable', '1');
  const sql = 'SELECT unixepoch(last_user_input_time) FROM conversation_summaries WHERE unixepoch(last_user_input_time) BETWEEN ' +
    Math.ceil(since / 1000) + ' AND ' + Math.floor(now / 1000);
  const { stdout } = await run('sqlite3', ['-readonly', db.href, sql], { timeout: 4000 });
  return stdout.trim().split(/\s+/).filter(Boolean).map(s => ({ at: Number(s) * 1000, count: 1 }));
}

async function* logs(dir, since) {
  for (const file of await readdir(dir, { withFileTypes: true })) {
    const name = path.join(dir, file.name);
    if (file.isDirectory()) yield* logs(name, since);
    if (file.isFile() && file.name.endsWith('.jsonl') && (await stat(name)).mtimeMs >= since) yield name;
  }
}

async function readEvents(dir, since, now, visit) {
  try {
    for await (const file of logs(dir, since)) {
      const lines = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const at = Date.parse(event?.timestamp);
        if (at >= since && at <= now) visit(event);
      }
    }
    return true;
  } catch { return false; }
}

function validCodexWindow(window) {
  return window && Number.isFinite(window.used_percent) && window.used_percent >= 0 && window.used_percent <= 100
    && Number.isFinite(window.window_minutes) && window.window_minutes > 0
    && Number.isFinite(window.resets_at) && Number.isFinite(new Date(window.resets_at * 1000).getTime());
}

export async function usageSnapshot({ home = homedir(), now = Date.now() } = {}) {
  const since = now - week;
  let latest = null;
  const messages = new Map();
  const [claudeLimits, grokLimits, prompts, chats, claudeOK, codexOK] = await Promise.all([
    claudeQuota(home, now).catch(() => []),
    grokQuota(home, now).catch(() => []),
    grokPrompts(home, since, now).catch(() => null),
    antigravityChats(home, since, now).catch(() => null),
    readEvents(path.join(home, '.claude/projects'), since, now, e => {
      const m = e.message;
      if (e.type !== 'assistant' || !m?.id || !m.usage) return;
      const total = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
        .reduce((n, key) => n + (Number(m.usage[key]) || 0), 0);
      if (!messages.has(m.id) || total > messages.get(m.id).count) messages.set(m.id, { at: Date.parse(e.timestamp), count: total });
    }),
    readEvents(path.join(home, '.codex/sessions'), since, now, e => {
      const limits = e.payload?.rate_limits;
      if (!limits || (limits.limit_id && limits.limit_id !== 'codex')) return;
      if (![limits.primary, limits.secondary].some(validCodexWindow)) return;
      if (!latest || Date.parse(e.timestamp) > Date.parse(latest.timestamp)) latest = { timestamp: e.timestamp, limits };
    })
  ]);
  return { updatedAt: new Date(now).toISOString(), apps: apps.map(name => {
    const metrics = [];
    if (name === 'Claude Code') metrics.push(...claudeLimits);
    if (name === 'Grok Bot') metrics.push(...grokLimits);
    if (name === 'Grok Bot' && prompts !== null) metrics.push(summarize(prompts, since, '本机已同步的用户消息', '条'));
    if (name === 'Antigravity' && chats !== null) metrics.push(summarize(chats, since, '本机会话 · 按最近用户输入统计', '个'));
    if (name === 'ChatGPT' && codexOK && latest) {
      for (const w of [latest.limits.primary, latest.limits.secondary]) {
        if (!validCodexWindow(w) || w.resets_at * 1000 <= now) continue;
        const mins = w.window_minutes;
        const period = mins % 1440 === 0 ? mins / 1440 + ' 天' : mins % 60 === 0 ? mins / 60 + ' 小时' : mins + ' 分钟';
        metrics.push({ label: 'Codex · ' + period + '额度已用', percent: w.used_percent, value: w.used_percent + '%', at: latest.timestamp, reset: new Date(w.resets_at * 1000).toISOString() });
      }
    }
    if (name === 'Claude Code' && claudeOK && messages.size) metrics.push(
      summarize(messages.values(), since, '本机 Token 用量（含缓存）', 'tokens'));
    return { name, metrics };
  }) };
}

export function usageReader() {
  let pending, expires = 0;
  return () => {
    if (!pending || Date.now() >= expires) {
      expires = Infinity;
      pending = usageSnapshot().finally(() => { expires = Date.now() + 30000; });
    }
    return pending;
  };
}
