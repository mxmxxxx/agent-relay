#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const usage = `合符 HEFU · 本机协作与代码派工
  node dispatch.mjs agents
  node dispatch.mjs task <builder> <reviewer> <title> <brief|-> [seat] [--approval none|handoff|finish] [--revisions 0|1|2] [--live]
  node dispatch.mjs review claude <title> <draft|-> --model <完整模型ID> [--live]
  node dispatch.mjs models
  node dispatch.mjs inspect <project> <card>
  node dispatch.mjs submit <project> <card> [model] [seat] [--live]
  node dispatch.mjs status <jobId>
  node dispatch.mjs wait <jobId> [seconds]

task、review 和 submit 默认预览，追加 --live 才启动执行。
task 的 brief 传 - 时从标准输入读取任务说明。用 -- 结束选项解析，其后参数按原文接收。wait 默认最多等待 600 秒。
端口默认为 4317，可用 RELAY_PORT 指定本机服务端口。`;

const seatPattern = /^[a-z0-9][a-z0-9_.-]{0,47}$/i;

function segment(value) {
  if (!value || ['.', '..'].includes(value) || /[/\\\x00-\x1f]/.test(value)) {
    throw new Error('项目、卡号或任务 ID 格式无效。');
  }
  return encodeURIComponent(value);
}

function requestUuid(namespace, fields) {
  const h = createHash('sha256').update(namespace + JSON.stringify(fields)).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-');
}

async function readStdin(stream = process.stdin, preserve = false) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > 32_000) throw new Error('任务说明应在 8000 个字符以内。');
    chunks.push(buf);
  }
  let text;
  try { text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(Buffer.concat(chunks)); }
  catch { throw new Error('标准输入需要有效的 UTF-8 编码。'); }
  return preserve ? text : text.trim();
}

function parseTaskFlags(tokens, command = 'task') {
  let model;
  let wantsLive = false;
  let approvalMode = 'none';
  let maxRevisions = 1;
  const positional = [];
  for (let i = 0; i < tokens.length; i++) {
    const item = tokens[i];
    if (item === '--') {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    if (item === '--live') {
      if (wantsLive) throw new Error(usage);
      wantsLive = true;
    } else if (command === 'review' && item === '--model') {
      if (model !== undefined) throw new Error('请只指定一个审核模型。');
      model = tokens[++i];
      if (typeof model !== 'string' || model.length > 128 || !/^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(model)) {
        throw new Error('请在 --model 后提供完整的 Claude 模型 ID。');
      }
    } else if (command === 'task' && item === '--approval') {
      const next = tokens[++i];
      if (!['none', 'handoff', 'finish'].includes(next)) throw new Error('审批模式须为 none、handoff 或 finish。');
      approvalMode = next;
    } else if (command === 'task' && item === '--revisions') {
      const next = tokens[++i];
      if (!['0', '1', '2'].includes(next)) throw new Error('返工上限须为 0、1 或 2。');
      maxRevisions = Number(next);
    } else if (item.startsWith('--')) {
      throw new Error('未知的 ' + command + ' 选项 ' + item.split(/\s/, 1)[0].slice(0,64) + '。若这是正文，请在它之前加 --。');
    } else {
      positional.push(item);
    }
  }
  return { wantsLive, approvalMode, maxRevisions, positional, model };
}

export async function runDispatch(args, {
  port = process.env.RELAY_PORT || '4317',
  stdin = process.stdin,
  fetchImpl = fetch
} = {}) {
  if (!args.length || ['--help', '-h', 'help'].includes(args[0])) {
    return { help: usage };
  }
  if (!/^\d+$/.test(String(port)) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('RELAY_PORT 必须是 1 至 65535 之间的本机端口。');
  }
  const base = 'http://127.0.0.1:' + port;
  async function request(route, body) {
    let response;
    try {
      response = await fetchImpl(base + route, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json', 'X-Relay-Action': '1' } : {},
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(30000)
      });
    } catch (error) {
      throw new Error('无法从本机合符服务取得响应（' + base + '）。' + (error.cause?.code || error.message));
    }
    let data;
    try { data = await response.json(); }
    catch { throw new Error('合符服务返回了非 JSON 响应，HTTP ' + response.status + '。'); }
    if (!response.ok) throw new Error('HTTP ' + response.status + ' · ' + (data.error || '合符请求失败。'));
    if (data.job?.id) return {...data, taskUrl:base + '/workbench#collaboration/' + encodeURIComponent(data.job.id)};
    return data;
  }

  const [command, ...rest] = args;

  if (command === 'agents' && !rest.length) {
    const { agents } = await request('/api/agents');
    let code = { models: [], projects: [] };
    try { code = await request('/api/code/catalog'); } catch {}
    return { data: { agents, code } };
  }

  if (command === 'review') {
    const {wantsLive, positional, model} = parseTaskFlags(rest,'review');
    const [reviewer, rawTitle, rawDraft] = positional;
    if (positional.length !== 3 || reviewer !== 'claude' || !model) throw new Error(usage);
    const title = rawTitle.trim();
    const draft = rawDraft === '-' ? await readStdin(stdin,true) : rawDraft;
    if (!title || title.length > 250) throw new Error('审核标题需为 1 至 250 个字符。');
    if (!draft.trim() || draft.length > 8000) throw new Error('待审核原稿需为 1 至 8000 个字符。');
    const seat = 'codex-chat';
    const requestId = requestUuid('relay-direct-review-v1/', [seat,reviewer,model,title,draft]);
    if (!wantsLive) {
      const {agents} = await request('/api/agents');
      const agent = agents.find(a => a.id === reviewer);
      if (!agent?.available || !agent.roles?.includes('review') || agent.authStatus === 'logged_out') {
        throw new Error('Claude 暂不可审阅，请在本机代理核对可用性及登录状态。');
      }
      return {data:{preview:true,selection:{seat,reviewer,model,title,draftLength:draft.length,requestId}}};
    }
    return {data:await request('/api/reviews', {seat,reviewer,model,title,draft,requestId,liveConsent:true})};
  }

  if (command === 'task') {
    const { wantsLive, approvalMode, maxRevisions, positional } = parseTaskFlags(rest);
    if (positional.length < 4 || positional.length > 5) throw new Error(usage);
    const [builder, reviewer, rawTitle, rawBrief, seat = 'grokbot'] = positional;
    if (!seatPattern.test(seat)) throw new Error('无效的派工席位标识。');
    const title = rawTitle.trim();
    const brief = (rawBrief === '-' ? await readStdin(stdin) : rawBrief).trim();
    if (!title || title.length > 250) throw new Error('任务标题需为 1 至 250 个字符。');
    if (!brief || brief.length > 8000) throw new Error('任务说明需为 1 至 8000 个字符。');
    if (builder === reviewer) throw new Error('请选择不同的起草者和审阅者。');

    const demo = builder.startsWith('demo-') && reviewer.startsWith('demo-');
    if (builder.startsWith('demo-') !== reviewer.startsWith('demo-')) {
      throw new Error('演示执行器与真实执行器不能混用。');
    }
    const mode = demo ? 'demo' : 'live';
    const approval = approvalMode !== 'none';
    const approvalAt = approval ? approvalMode : 'finish';
    const requestId = requestUuid('relay-task-v1/', [seat, mode, builder, reviewer, approval, approvalAt, maxRevisions, title, brief]);
    if (!wantsLive) {
      const { agents } = await request('/api/agents');
      for (const [id, role] of [[builder, 'build'], [reviewer, 'review']]) {
        const found = agents.find(a => a.id === id);
        if (!found?.available || (found.roles && !found.roles.includes(role))) {
          throw new Error('执行器不可用或角色不符：' + id + '（' + (found?.detail || '未注册') + '）');
        }
        if (mode === 'live' && found.authStatus === 'logged_out') throw new Error((found.label || id) + ' 待登录。登录后在「本机代理」重新检测。');
      }
      return {
        data: {
          preview: true,
          selection: {
            mode, builder, reviewer, title, briefLength: brief.length,
            seat, approval, ...(approval ? { approvalAt } : {}), maxRevisions, requestId
          }
        }
      };
    }
    const payload = {
      title, brief, mode, builder, reviewer, seat, approval,
      ...(approval ? { approvalAt } : {}), maxRevisions, requestId,
      ...(mode === 'live' ? { liveConsent: true } : {})
    };
    return { data: await request('/api/jobs', payload) };
  }

  const wantsLive = rest.includes('--live');
  if (rest.filter(s => s === '--live').length > 1 || (wantsLive && command !== 'submit') ||
      rest.some(s => s.startsWith('-') && s !== '--live')) {
    throw new Error(usage);
  }
  const values = rest.filter(s => s !== '--live');

  if (command === 'models' && !values.length) {
    return { data: await request('/api/code/catalog') };
  }

  if (command === 'inspect' && values.length === 2) {
    const [project, card] = values;
    return { data: await request('/api/code/cards/' + segment(project) + '/' + segment(card)) };
  }

  if (command === 'submit' && values.length >= 2 && values.length <= 4) {
    const [project, card, explicitModel, seat] = values;
    const inspectPath = '/api/code/cards/' + segment(project) + '/' + segment(card);
    let model = explicitModel;
    let inspected;
    if (!model) {
      inspected = await request(inspectPath);
      if (inspected.card?.builder === 'antigravity') model = 'antigravity';
      else throw new Error('请指定模型 ID（先运行 node dispatch.mjs models）。');
    }
    if (seat !== undefined && !seatPattern.test(seat)) throw new Error('无效的派工席位标识。');
    const payload = { project, card, model, ...(seat !== undefined ? { seat } : {}) };
    if (wantsLive) {
      return { data: await request('/api/code/jobs', { ...payload, liveConsent: true }) };
    }
    const preview = await request('/api/code/preview/' + segment(project) + '/' + segment(card) + '/' + segment(model));
    return { data: { ...preview, selection: payload } };
  }

  if ((command === 'status' && values.length === 1) ||
      (command === 'wait' && values.length >= 1 && values.length <= 2)) {
    const [id, secondsText = '600'] = values;
    if (!/^\d+$/.test(secondsText) || !Number.isSafeInteger(Number(secondsText))) {
      throw new Error('等待时间须为非负整数秒。');
    }
    const jobPath = '/api/jobs/' + segment(id);
    const deadline = Date.now() + Number(secondsText) * 1000;
    while (true) {
      const { job, taskUrl } = await request(jobPath);
      if (!job || String(job.id) !== id) throw new Error('服务返回的任务编号与请求不一致。');
      if (command === 'status' || !['queued', 'building', 'reviewing'].includes(job.status)) {
        return { data: { job, taskUrl } };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { data: { job, taskUrl, timedOut: true }, exitCode: 2 };
      }
      await delay(Math.min(2000, remaining));
    }
  }

  throw new Error(usage);
}

export function runDispatchCli() {
  return runDispatch(process.argv.slice(2)).then(({ help, data, exitCode }) => {
    if (help) console.log(help);
    else process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    if (exitCode) process.exitCode = exitCode;
  }).catch(error => {
    process.stderr.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 1;
  });
}

// A personal skill may be symlinked to a checkout.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
  await runDispatchCli();
}
