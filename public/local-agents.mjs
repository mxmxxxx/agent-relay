import {loginInstruction} from './agent-login.mjs';

const roleNames = {build:'编写', review:'复审'};
const vendors = new Set(['codex', 'claude', 'antigravity']);
const date = new Intl.DateTimeFormat('zh-CN', {year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function dateText(timestamp) {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? date.format(value) : '';
}

function stateBadge(agent, liveEnabled) {
  if (agent.id === 'grokbot') return ['idle', '派工席位'];
  if (agent.installed === false) return ['idle', '未检测到 CLI'];
  if (agent.compatible === false) return ['warn', 'CLI 不兼容'];
  if (liveEnabled === false && !agent.id.startsWith('demo-')) return ['idle', '真实调用已关闭'];
  if (agent.authStatus === 'logged_out') return ['warn', '待登录'];
  if (vendors.has(agent.id) && agent.available) return ['ok',agent.authStatus === 'logged_in' ? '已登录' : 'CLI 已就绪'];
  return agent.available ? ['ok', '可用'] : ['idle', '不可用'];
}

function agentSummary(agent, badge) {
  const roles = (agent.roles || []).map(role => roleNames[role] || role).join(' / ');
  if (agent.id.startsWith('demo-')) return '演示流程 · ' + roles;
  if (agent.id === 'local-check') return '规则复审 · 检查文本长度和 Markdown 围栏';
  if (agent.installed === false) return roles;
  const auth = agent.authStatus === 'logged_in' ? '已登录' : agent.authStatus === 'logged_out' ? '待登录' : '登录状态未验证';
  return [roles,auth !== badge && auth].filter(Boolean).join(' · ');
}

export function latestGrokDispatch(jobs) {
  let latest = null;
  let latestTime = -Infinity;
  for (const job of jobs) {
    if (job.mode !== 'live' || job.externalReview) continue;
    const seat = job.work?.seat ?? job.seat;
    if (typeof seat !== 'string' || seat.toLowerCase() !== 'grokbot') continue;
    const time = Date.parse(job.createdAt);
    if (time > latestTime) {
      latest = job;
      latestTime = time;
    }
  }
  return latest;
}

// Move existing rows rather than replacing their buttons or open disclosures on every SSE snapshot.
function reconcile(list, items, create, update) {
  const old = new Map([...list.children].map(node => [node.dataset.id, node]));
  items.forEach((item,index) => {
    const id = String(item.id);
    const row = old.get(id) || create(item);
    old.delete(id);
    row.dataset.id = id;
    update(row,item);
    if (list.children[index] !== row) list.insertBefore(row,list.children[index] || null);
  });
  old.forEach(row => row.remove());
}

export function createLocalAgents(root, {refresh, openTask, paintAvatar}) {
  root.classList.add('local-agents');
  const toolbar = el('div','la-toolbar');
  const checked = el('span','la-checked');
  const refreshButton = el('button','btn la-refresh','重新检测');
  refreshButton.type = 'button';
  toolbar.append(checked,refreshButton);
  const feedback = el('p','la-feedback');
  feedback.setAttribute('role','status');
  feedback.hidden = true;
  root.replaceChildren(toolbar,feedback);

  function section(name, className) {
    const box = el('section','panel la-group ' + className);
    const head = el('header','la-heading');
    head.append(el('h2','',name));
    const list = el('ul','la-list');
    const empty = el('p','la-empty');
    box.append(head,list,empty);
    root.append(box);
    return {box,list,empty};
  }
  const current = section('正在执行的任务','la-current');
  const cli = section('CLI 执行器','la-cli');
  const dispatch = section('派工连接','la-dispatch');
  const local = section('本机规则与演示','la-local');

  let busy = false;
  refreshButton.onclick = async () => {
    if (busy) return;
    busy = true;
    refreshButton.disabled = true;
    refreshButton.textContent = '检测中…';
    feedback.hidden = false;
    feedback.dataset.kind = '';
    feedback.textContent = '正在检测本机 CLI 和可读取的登录状态。';
    try {
      await refresh();
      feedback.textContent = '检测完成。';
    } catch (error) {
      feedback.dataset.kind = 'error';
      feedback.textContent = '未能更新检测结果。' + (error?.message || '请检查本机服务后重试。');
    } finally {
      busy = false;
      refreshButton.disabled = false;
      refreshButton.textContent = '重新检测';
    }
  };

  function agentRow(agent) {
    const row = el('li','la-agent');
    const avatar = el('span','la-avatar');
    avatar.setAttribute('aria-hidden','true');
    const info = el('div','la-info');
    info.append(el('strong','la-name'),el('p','la-meta'));
    if (agent.id === 'grokbot') info.append(el('p','la-meta'),el('a','la-meta'));
    const details = el('details','la-details');
    details.append(el('summary','','检测详情'),el('p',''));
    row.append(avatar,info,el('span','la-badge'),details);
    return row;
  }

  function update(state, ready = true) {
    const agents = state?.agents || [];
    const jobs = state?.jobs || [];
    const stamp = dateText(state?.agentsCheckedAt);
    checked.textContent = !ready ? '正在读取本机状态…' : stamp ? '最近检测 ' + stamp : '本机检测结果';
    refreshButton.disabled = busy;
    const tasks = jobs.filter(job => job.status === 'building' || job.status === 'reviewing');
    reconcile(current.list,tasks,() => {
      const row = el('li','la-task');
      const link = el('a','la-job-link');
      link.append(el('strong','la-job-name'),el('span','la-meta'));
      link.onclick = event => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        openTask(row.dataset.id);
      };
      row.append(link);
      return row;
    },(row,job) => {
      const link = row.firstElementChild;
      const building = job.status === 'building';
      const id = building ? job.builder : job.reviewer;
      const actor = agents.find(agent => agent.id === id)?.label || id;
      link.href = '#collaboration/' + encodeURIComponent(job.id);
      link.firstElementChild.textContent = job.title;
      link.lastElementChild.textContent = actor + (building ? ' · 编写中' : ' · 复审中');
    });
    current.empty.hidden = tasks.length > 0;
    current.empty.textContent = ready ? '当前没有正在编写或复审的任务。' : '正在读取任务…';
    const groups = [
      [cli, agents.filter(agent => vendors.has(agent.id)), '暂无 CLI 检测结果。'],
      [dispatch, agents.filter(agent => agent.id === 'grokbot'), '暂无派工连接。'],
      [local, agents.filter(agent => !vendors.has(agent.id) && agent.id !== 'grokbot'), '暂无本机执行器。']
    ];
    for (const [group, items, emptyText] of groups) {
      reconcile(group.list,items,agentRow,(row,agent) => {
        const [avatar,info,badge,details] = row.children;
        const name = agent.label || agent.id;
        const fallback = agent.id === 'demo-builder' ? '✎' : agent.id === 'demo-reviewer' || agent.id === 'local-check' ? '✓' : [...name][0];
        paintAvatar(avatar,agent.id,fallback);
        info.firstElementChild.textContent = name;
        const [kind, label] = stateBadge(agent,state.liveEnabled);
        if (agent.id === 'grokbot') {
          const verified = dateText(agent.contactVerifiedAt);
          info.children[1].textContent = verified ? '连通测试回执 · ' + verified + ' 已确认' : '连通测试回执 · 尚未确认';
          const job = latestGrokDispatch(jobs);
          info.children[2].textContent = job ? '最近一次真实派工 · ' + dateText(job.createdAt) : '最近一次真实派工 · 暂无记录';
          const link = info.children[3];
          link.hidden = !job;
          if (job) {
            link.href = '#collaboration/' + encodeURIComponent(job.id);
            link.textContent = job.title || '查看协作任务';
          } else {
            link.removeAttribute('href');
            link.textContent = '';
          }
        } else {
          info.children[1].textContent = agentSummary(agent,label);
        }
        badge.dataset.kind = kind;
        badge.textContent = label;
        const detail = agent.authStatus === 'logged_out' ? loginInstruction(agent) : agent.detail || '';
        const modelNote = agent.id === 'claude' ? '直接审核支持指定 Claude 模型；任务回执显示实际使用的模型。' :
          vendors.has(agent.id) ? '普通文本任务使用本机 CLI 的默认模型。' : '';
        details.lastElementChild.textContent = [detail, modelNote].filter(Boolean).join(' ');
        details.hidden = !details.lastElementChild.textContent;
      });
      group.empty.hidden = items.length > 0;
      group.empty.textContent = ready ? emptyText : '正在读取…';
    }
  }
  return {update};
}
