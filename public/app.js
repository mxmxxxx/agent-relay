import {createStateOrder} from "./state-sync.mjs";
import {createLocalAgents} from "./local-agents.mjs";
import {loginInstruction} from "./agent-login.mjs";
import {createAgentMap} from "./agent-map.mjs";
import {eventBody, eventLabel, renderHandoffLog} from "./handoff-log.mjs";

const $ = id => document.getElementById(id);
const labels = {
  queued: "排队中", building: "编写中", reviewing: "复审中", awaiting_approval: "待本地验收",
  completed: "已完成", rejected: "已驳回", failed: "执行失败", interrupted: "已中断"
};
const titles = {jobs: "任务工作台", collaboration: "协作视图", approvals: "待审批", mail: "本地信箱", usage: "Agent 用量", agents: "本机代理"};
const demoAgents = [
  {id: "demo-builder", label: "演示编写代理", roles: ["build"]},
  {id: "demo-reviewer", label: "演示复审代理", roles: ["review"]}
];
const running = new Set(["queued", "building", "reviewing"]);
function taskHash(id) {
  return "#collaboration/" + encodeURIComponent(id);
}
function readRoute() {
  const fragment = location.hash.slice(1);
  if (fragment.startsWith("collaboration/")) {
    const id = fragment.slice("collaboration/".length);
    try { return {page:"collaboration", taskId:decodeURIComponent(id) || null}; }
    catch { return {page:"collaboration", taskId:id}; }
  }
  return {page:Object.hasOwn(titles, fragment) ? fragment : "jobs", taskId:null};
}
const initialRoute = readRoute();
let page = initialRoute.page;
let roomId = initialRoute.taskId;
let logAgent = "";
let state = { jobs: [], agents: [], mailbox: {enabled: false, letters: []} };
let ready = false;
let selected = null;
let inspectedApproval = null;
let collaborationFilter = "";
let detailId = null;
let agentSignature = "";
let sending = false;
const pendingCreates = new Map();
let navigationVersion = 0;
let submitting = false;
const stateOrder = createStateOrder();
let streamCount = 0;
let streamHealthy = false;
let pendingReads = 0;
let latestRead = 0;
let noticeTimer;
const decisionPending = new Set();
const form = $("new-form");
const fields = form.elements;
const dialog = $("new-dialog");

function node(tag, className, value) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (value !== undefined) el.textContent = value;
  return el;
}
function put(el, value) {
  const s = String(value ?? "");
  if (el.textContent !== s) el.textContent = s;
}
function display(value) {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
function agentName(id) {
  if (id === "workbench") return "本机工作台";
  if (id === "system") return "合符 HEFU";
  if (id === "human") return "本机用户";
  if (id === "codex-chat") return "Codex 对话";
  if (id === "cli") return "本机命令行";
  const agent = [...state.agents, ...demoAgents].find(a => a.id === id);
  return id === "local-check" ? "本机规则复核" : agent?.label || id || "—";
}
function tone(status) {
  if (status === "completed") return "green";
  if (status === "changes_requested") return "amber";
  if (status === "awaiting_approval") return "amber";
  if (["failed","rejected","interrupted"].includes(status)) return "red";
  return running.has(status) ? "blue" : "neutral";
}
function modeLabel(job) {
  if (job.externalReview) return "外部审核回执";
  if (job.directReview) return "直接审核";
  return job.mode === "live" ? "真实调用" : "本地演示";
}
function reviewModel(job) {
  if (job.externalReview) return "回执模型 " + job.externalReview.model;
  if (job.directReview) return job.directReview.actualModel ? "实际 " + job.directReview.actualModel : "指定 " + job.directReview.model;
  return "";
}
function routeEnds(job) {
  if (job.externalReview) return [job.reviewer, job.seat];
  return [job.directReview ? job.seat : job.builder, job.reviewer];
}
function statusLabel(job) {
  if (job.status === "recorded") return "已登记";
  if (job.status === "changes_requested") return "建议修改";
  if (job.failureReason === "revision_limit") return "复审未通过";
  if (job.status === "awaiting_approval" && job.approvalAt === "handoff") return "待交接审批";
  return labels[job.status] || job.status;
}
function badge(el, text, type) {
  el.className = "pill " + type;
  put(el, text);
}
function timeText(value) {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
}
function keyed(parent, rows, getKey, create, update) {
  const previous = new Map([...parent.children].map(el => [el.dataset.key, el]));
  rows.forEach((row, index) => {
    const key = String(getKey(row, index));
    const el = previous.get(key) || create(row);
    previous.delete(key);
    el.dataset.key = key;
    update(el, row);
    if (parent.children[index] !== el) parent.insertBefore(el, parent.children[index] || null);
  });
  previous.forEach(el => el.remove());
}
function notify(message, bad = false) {
  clearTimeout(noticeTimer);
  const notice = $("notice");
  notice.hidden = !message;
  notice.classList.toggle("bad", bad);
  put(notice, message);
  if (!bad) noticeTimer = setTimeout(() => { notice.hidden = true; }, 6000);
}
function connection(text, kind) {
  const el = $("connection");
  if (el.dataset.kind === kind && el.textContent === text) return;
  el.dataset.kind = kind;
  el.replaceChildren(node("i"), document.createTextNode(text));
}
function viewedJobs() {
  const filter = page === "approvals" ? "pending" : $("filter").value;
  return state.jobs.filter(job => {
    if (filter === "recorded") return job.status === "recorded";
    if (filter === "changes_requested") return job.status === "changes_requested";
    if (filter === "pending") return job.status === "awaiting_approval";
    if (filter === "running") return running.has(job.status);
    if (filter === "done") return job.status === "completed";
    if (filter === "other") return ["failed","rejected","interrupted"].includes(job.status);
    return true;
  });
}
function focusJobDetail() {
  $("detail-title").focus();
  if (window.matchMedia("(max-width:760px)").matches) $("detail").scrollIntoView({block:"start"});
}
function jobButton() {
  const button = node("button", "job");
  button.type = "button";
  button.setAttribute("aria-controls", "job-detail");
  button.append(node("strong", "job-title"), node("span", "job-meta"), node("span", "job-route"));
  button.children[1].append(node("span", "pill"), node("span", "mode-label"));
  button.addEventListener("click", () => {
    navigationVersion++;
    selected = button.dataset.key;
    renderJobs();
    focusJobDetail();
  });
  return button;
}
function updateJobButton(el, job) {
  el.setAttribute("aria-pressed", String(String(job.id) === selected));
  put(el.children[0], job.title);
  badge(el.children[1].children[0], statusLabel(job), tone(job.status));
  put(el.children[1].children[1], modeLabel(job));
  put(el.children[2], routeEnds(job).map(agentName).join(" → "));
}
const participantIcons = {"codex-chat": "chatgpt", codex: "chatgpt", claude: "claude", antigravity: "antigravity", grokbot: "grok"};
function participantNode(role) {
  const seat = node("span", "collab-seat");
  seat.dataset.role = role;
  const avatar = node("span", "collab-avatar");
  avatar.setAttribute("aria-hidden", "true");
  const person = node("span", "collab-person");
  person.append(node("small", "collab-role"), node("strong", "collab-agent"));
  seat.append(avatar, person);
  return seat;
}
function paintAvatar(avatar, id, fallback) {
  if (avatar.dataset.agent === id) return;
  avatar.dataset.agent = id;
  if (Object.hasOwn(participantIcons, id)) {
    const logo = node("img");
    logo.src = "/icons/" + participantIcons[id] + ".png";
    logo.alt = "";
    logo.width = logo.height = 24;
    avatar.replaceChildren(logo);
  } else {
    avatar.textContent = fallback;
  }
}
function updateParticipant(el, job, role, phase, caption) {
  const first = role === "build";
  const id = routeEnds(job)[first ? 0 : 1];
  let title = first ? "编写" : "复审";
  if (job.externalReview) {
    title = first ? "审核方" : "接收方";
    phase = "done";
    caption = first ? "已回传" : "已登记";
  } else if (job.directReview && first) {
    title = "送审方";
    phase = "done";
    caption = "已提交材料";
  }
  const [avatar, person] = el.children;
  paintAvatar(avatar, id, role === "build" ? "✎" : "✓");
  el.dataset.phase = phase;
  put(person.firstElementChild, title + " · " + caption);
  put(person.lastElementChild, agentName(id));
}
function collaborationRow() {
  const row = node("a", "collab-row");
  const task = node("span", "collab-job");
  task.append(node("strong"), node("small"));
  const route = node("span", "collab-route");
  const connector = node("span", "collab-connector", "→");
  connector.setAttribute("aria-hidden", "true");
  route.append(participantNode("build"), connector, participantNode("review"));
  const end = node("span", "collab-end");
  const open = node("span", "collab-open", "›");
  open.setAttribute("aria-hidden", "true");
  end.append(node("span", "pill"), open);
  row.append(task, route, end);
  return row;
}
function stageProgress(job, role, events) {
  const building = role === "build";
  if (!building && job.directReview && job.status === "changes_requested") return ["done", "建议修改"];
  if (!building && job.failureReason === "revision_limit") return ["stopped", "复审未通过"];
  if (job.status === (building ? "building" : "reviewing")) return ["active", "进行中"];
  if (job.nextStage === role) {
    if (job.status === "failed" || job.status === "interrupted") return ["stopped", labels[job.status]];
    if (job.status === "awaiting_approval") return ["waiting", "待批准交接"];
    if (job.status === "queued") return ["waiting", building && job.revision ? "待修订" : "排队中"];
  }
  if (events.has(building ? "build_result" : "review_passed") || job.status === "completed") {
    return ["done", building ? "已交付" : "已通过"];
  }
  if (!building && events.has("review_revise")) return ["waiting", "已退回修改"];
  return ["waiting", "未开始"];
}
function dispatchSeat(job) {
  return job.work?.seat || job.seat;
}
function jobParticipants(job) {
  return [job.builder, job.reviewer, dispatchSeat(job)].filter(Boolean);
}
function updateCollaborationRow(row, job) {
  row.setAttribute("href", taskHash(job.id));
  const [task, route, end] = row.children;
  put(task.firstElementChild, job.title);
  const meta = [modeLabel(job)];
  if (reviewModel(job)) meta.push(reviewModel(job));
  const dispatcher = dispatchSeat(job);
  if (dispatcher && !job.externalReview) meta.push(agentName(dispatcher) + " 派工");
  put(task.lastElementChild, meta.join(" · "));
  const events = new Set((job.events || []).map(event => event.type));
  updateParticipant(route.firstElementChild, job, "build", ...stageProgress(job, "build", events));
  updateParticipant(route.lastElementChild, job, "review", ...stageProgress(job, "review", events));
  badge(end.firstElementChild, statusLabel(job), tone(job.status));
}
function filterButton() {
  const button = node("button", "collab-filter");
  button.type = "button";
  const avatar = node("span", "collab-avatar");
  avatar.setAttribute("aria-hidden", "true");
  button.append(avatar, node("span", "collab-filter-name"), node("span", "collab-filter-count"));
  button.onclick = () => {
    navigationVersion++;
    collaborationFilter = button.dataset.key;
    renderCollaboration();
  };
  return button;
}
function renderCollaboration() {
  const focused = document.activeElement;
  const hadFocus = $("collaboration-workspace").contains(focused);
  const counts = new Map();
  for (const job of state.jobs) {
    for (const id of new Set(jobParticipants(job))) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const ids = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || agentName(a).localeCompare(agentName(b), "zh-CN"));
  if (!counts.has(collaborationFilter)) collaborationFilter = "";
  $("collab-roster").hidden = !ids.length;
  keyed($("collab-roster"), ["", ...ids], id => id, filterButton, (button, id) => {
    const [avatar, name, counter] = button.children;
    const label = id ? agentName(id) : "全部";
    const count = id ? counts.get(id) : state.jobs.length;
    avatar.hidden = !id;
    paintAvatar(avatar, id, id === "demo-builder" ? "✎" : id === "demo-reviewer" || id === "local-check" ? "✓" : label[0]);
    put(name, label);
    put(counter, count);
    button.setAttribute("aria-label", label + "，" + count + " 项任务");
    button.setAttribute("aria-pressed", String(collaborationFilter === id));
  });
  const jobs = collaborationFilter ? state.jobs.filter(job => jobParticipants(job).includes(collaborationFilter)) : state.jobs;
  keyed($("collab-list"), jobs, job => job.id, collaborationRow, updateCollaborationRow);
  $("collab-empty").hidden = jobs.length > 0;
  $("collab-demo").hidden = !ready || jobs.length > 0;
  put($("collab-empty-text"), ready ? "运行一次演示，看看两个代理如何交接同一项任务。" : "正在读取协作记录…");
  if (hadFocus && document.activeElement !== focused) {
    const fallback = jobs.length ? $("collab-roster").firstElementChild : $("collab-demo");
    (focused.isConnected && focused.getClientRects().length ? focused : fallback).focus({preventScroll: true});
  }
}

const agentMap = createAgentMap($("task-agent-map"), {
  agentName, paintAvatar, stageProgress,
  onSelect(id) { logAgent = id || ""; renderRoom(); }
});

function stoppedJob(job) {
  if (!job || !["failed", "interrupted"].includes(job.status)) return null;
  const events = job.events || [];
  if (job.failureReason === "revision_limit") {
    const feedback = events.findLast(event => event.type === "review_revise")?.text;
    return {title: "已达返工上限，请调整简报后新建任务", detail: feedback ? "复审意见：" + feedback : "", retryable: false};
  }
  const stage = job.nextStage === "review" ? "复审" : "编写";
  const actor = state.agents.find(a => a.id === (job.nextStage === "review" ? job.reviewer : job.builder));
  const title = stage + (job.status === "interrupted" ? "已中断" : "失败");
  const reason = events.findLast(event => event.type === job.status)?.text || "";
  const signIn = actor?.authStatus === "logged_out" ? loginInstruction(actor) : "";
  const detail = [reason, signIn].filter(Boolean).join(" ");
  return {title, detail, retryable: true};
}

function renderDecision(job, inRoom) {
  const decision = $("decision");
  const host = $(inRoom ? "room-decision" : "job-decision");
  if (decision.parentElement !== host) host.append(decision);
  const hadFocus = decision.contains(document.activeElement);
  decision.hidden = job.status !== "awaiting_approval";
  if (decision.hidden) {
    if (hadFocus) $(inRoom ? "page-title" : "detail-title").focus();
    return;
  }
  const handoff = job.approvalAt === "handoff";
  put($("decision-title"), handoff ? "等待交接审批" : "等待本地验收");
  let hint = handoff ? "批准后，此次交付材料将发送给复审方。" : "代理复审已通过，请检查交接记录后决定。";
  if (job.work) {
    const reviewer = agentName(job.reviewer);
    hint = handoff ? "请先核对工作分支。批准后，" + reviewer + " 将审阅代码差异。" :
      "请核对 " + reviewer + " 对当前代码差异的审阅结果。批准后完成此次接力，项目合并由 lead 处理。";
  }
  put($("decision-hint"), hint);
  put($("approve"), handoff ? "批准交接" : "批准验收");
  $("approve").disabled = $("reject").disabled = decisionPending.has(String(job.id));
}

function renderRoom() {
  const job = state.jobs.find(item => String(item.id) === roomId);
  const stopped = stoppedJob(job);
  $("room-stopped").hidden = !stopped;
  if (stopped) {
    put($("room-stopped-title"), stopped.title);
    put($("room-stopped-detail"), stopped.detail);
  }
  $("room-decision").hidden = !job;
  $("room-layout").hidden = !job;
  $("room-message").hidden = !!job;
  $("room-meta").hidden = !job;
  $("manage-task").hidden = !job;
  const heading = job?.title || (ready ? "找不到这项任务" : "正在读取任务");
  put($("page-title"), heading);
  document.title = heading + " · 合符 HEFU";
  if (!job) {
    put($("room-message"), ready ? "当前工作区没有这项任务。可返回协作任务列表重新选择。" : "正在读取本机交接记录…");
    return;
  }
  renderDecision(job, true);
  badge($("room-status"), statusLabel(job), tone(job.status));
  put($("room-mode"), [modeLabel(job), reviewModel(job), job.externalReview?.commit?.slice(0, 12)].filter(Boolean).join(" · "));
  put($("manage-task"), stopped?.retryable ? "前往工作台重试" : "在工作台打开");
  if (!jobParticipants(job).includes(logAgent)) logAgent = "";
  agentMap.update(job, logAgent);
  const count = renderHandoffLog($("task-handoffs"), job, agentName, logAgent, $("include-status").checked);
  put($("log-count"), count + " 条");
}
$("include-status").onchange = renderRoom;
$("manage-task").onclick = () => {
  selected = roomId;
  $("filter").value = "all";
  gotoPage("jobs");
  focusJobDetail();
};
function eventNode() {
  const li = node("li", "event");
  const header = node("div", "event-head");
  header.append(node("strong"), node("time"));
  const details = node("details", "event-long");
  details.append(node("summary", null, "展开完整内容"), node("pre"));
  li.append(header, node("div", "event-route"), node("pre", "event-text"), details);
  return li;
}
function updateEvent(el, ev) {
  const [head, route, short, long] = el.children;
  put(head.children[0], eventLabel(ev.type));
  put(head.children[1], timeText(ev.at));
  head.children[1].title = ev.at || "";
  const participants = [ev.from, ev.to].filter(Boolean);
  put(route, participants.map(id => id === "human" ? "本机用户" : id === "system" ? "合符 HEFU" : agentName(id)).join(" → "));
  route.title = participants.join(" → ");
  route.hidden = !route.textContent;
  const text = eventBody(ev);
  const lengthy = text.length > 480 || text.split("\n").length > 8;
  short.hidden = !text;
  const preview = text.split("\n").slice(0, 6).join("\n").slice(0, 260);
  put(short, lengthy ? preview + "…" : text);
  long.hidden = !lengthy;
  if (lengthy) put(long.lastElementChild, text);
}
function renderJobs() {
  const jobs = viewedJobs();
  const pendingOnly = page === "approvals" || $("filter").value === "pending";
  // Keep the inspected task on screen when its approval clears, including via SSE from another window.
  const pinned = pendingOnly && selected !== null && selected === inspectedApproval;
  const job = jobs.find(j => String(j.id) === selected) || (pinned ? state.jobs.find(j => String(j.id) === selected) : jobs[0]);
  if (job) selected = String(job.id);
  else if (!pinned) selected = null;
  inspectedApproval = pendingOnly ? selected : null;
  const receipt = pendingOnly && job && job.status !== "awaiting_approval";
  $("queue-filter").hidden = page === "approvals";
  put($("queue-title"), page === "approvals" ? "等待本地决定" : "任务队列");
  put($("queue-count"), jobs.length);
  $("no-jobs").hidden = jobs.length > 0;
  put($("no-jobs"), !ready ? "正在读取任务…" : page === "approvals" ? "目前没有待审批的任务。" : "暂无符合条件的任务。");
  keyed($("jobs-list"), jobs, j => j.id, jobButton, updateJobButton);
  $("job-detail").hidden = !job;
  $("detail-empty").hidden = !!job;
  if (!job) {
    detailId = null;
    $("timeline").replaceChildren();
    const approvals = page === "approvals";
    put($("empty-title"), !ready ? "正在读取任务" : jobs.length ? "选择要查看的任务" : approvals ? "当前没有待审批任务" : "没有匹配此状态的任务");
    put($("empty-hint"), !ready ? "" : jobs.length ? "在队列中选择一项任务，查看代理的交接记录。" : approvals ? "新任务需要你决定时，会出现在这里。" : "清除筛选即可查看其他任务。");
    $("empty-action").hidden = !ready || jobs.length > 0;
    put($("empty-action"), approvals ? "返回工作台" : "清除筛选");
    return;
  }
  if (detailId !== selected) {
    detailId = selected;
    $("timeline").replaceChildren();
  }
  put($("detail-title"), job.title);
  put($("detail-brief"), job.externalReview
    ? "Claude Code 审核回执 · 接收方 " + agentName(job.seat) + " · " + reviewModel(job) + " · 提交 " + job.externalReview.commit.slice(0, 12)
    : job.brief);
  $("detail-review-model").hidden = !job.directReview;
  if (job.directReview) put($("detail-review-model"), "审核模型 · " + reviewModel(job));
  badge($("detail-mode"), modeLabel(job), job.mode === "live" ? "live" : "neutral");
  badge($("detail-status"), statusLabel(job), tone(job.status));
  const [from, to] = routeEnds(job);
  put($("builder-role"), job.externalReview ? "审核方" : job.directReview ? "送审方" : "编写");
  put($("reviewer-role"), job.externalReview ? "接收方" : "复审");
  put($("builder"), agentName(from)); put($("reviewer"), agentName(to));
  $("open-conversation").setAttribute("href", taskHash(job.id));
  const work = job.work;
  const threadId = job.codexThreadId;
  const hasThread = typeof threadId === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(threadId);
  $("work-info").hidden = !work && !hasThread;
  $("work-fields").hidden = !work;
  if (work) {
    for (const key of ["project", "card", "model", "seat", "branch", "worktree"]) put($("work-" + key), work[key] || "—");
    put($("work-id"), job.id);
  }
  const threadLink = $("open-thread");
  threadLink.hidden = !hasThread;
  if (hasThread) threadLink.href = "codex://threads/" + encodeURIComponent(threadId);
  else threadLink.removeAttribute("href");
  renderDecision(job, false);
  $("approval-receipt").hidden = !receipt;
  if (receipt) put($("receipt-hint"), jobs.length ? "在队列中选择下一项任务，查看并处理它的审批。" : "当前待审批队列已清空。");
  const stopped = stoppedJob(job);
  $("recovery").hidden = !stopped;
  $("retry").hidden = !stopped?.retryable;
  if (stopped) {
    put($("recovery-title"), stopped.title);
    put($("recovery-detail"), stopped.detail);
  }
  put($("retry"), job.nextStage === "review" ? "重试审阅" : "重试起草");
  $("retry").disabled = decisionPending.has(selected);
  const events = Array.isArray(job.events) ? job.events : [];
  put($("event-count"), events.length + " 条");
  $("no-events").hidden = !!events.length;
  keyed($("timeline"), events, (ev, i) => ev.id ?? i, eventNode, updateEvent);
}
function mailNode() {
  const el = node("details", "letter");
  const summary = node("summary");
  const fromTo = node("span", "letter-fromto");
  summary.append(node("strong"), fromTo, node("time"));
  el.append(summary, node("p", "letter-meta"), node("pre", "letter-content"));
  return el;
}
function renderMail() {
  const box = state.mailbox || {};
  const letters = Array.isArray(box.letters) ? box.letters : [];
  put($("mail-detail"), box.detail || (box.enabled ? "查看本地信件记录。" : "尚未连接本地信箱。"));
  $("no-letters").hidden = !!letters.length;
  put($("no-letters"), letters.length ? "" : "暂无可查看的信件。");
  keyed($("letters"), letters, (l, i) => l.id ?? i, mailNode, (el, letter) => {
    const [summary, meta, pre] = el.children;
    put(summary.children[0], letter.title || "无标题信件");
    put(summary.children[1], [letter.from, letter.to].filter(Boolean).join(" → "));
    put(summary.children[2], timeText(letter.at));
    const elements = [letter.kind, letter.id ? "编号 " + letter.id : null, letter.replyTo ? "回复 " + letter.replyTo : null].filter(Boolean);
    put(meta, elements.join(" · "));
    put(pre, display(letter.workPackage) || "这封信没有附带工作说明。");
  });
  const grok = box.grok || {};
  const deliveries = Array.isArray(grok.deliveries) ? grok.deliveries : [];
  const deliveryLabels = {accepted:"已受理", replied:"已回报", failed:"失败", sending:"发送中", uncertain:"结果待确认"};
  badge($("grok-config"), grok.configured ? "Webhook 已配置" : "Webhook 待配置", grok.configured ? "green" : "neutral");
  $("no-deliveries").hidden = !!deliveries.length;
  keyed($("deliveries"), deliveries, (d,i) => d.id ?? i, () => {
    const el = node("article", "delivery");
    el.append(node("span"), node("time"), node("p"));
    return el;
  }, (el,d) => {
    badge(el.children[0], deliveryLabels[d.status] || d.status, d.status === "replied" ? "green" : d.status === "failed" ? "red" : "neutral");
    put(el.children[1], timeText(d.at));
    put(el.children[2], display(d.detail) || d.id);
  });
}
const localAgents = createLocalAgents($("agents-workspace"), {
  paintAvatar,
  openTask: id => gotoPage("collaboration", true, String(id)),
  refresh: async () => {
    const detection = await post("/api/agents/refresh", {});
    if (!ready) await readState();
    if (ready && (!state.agentsCheckedAt || detection.agentsCheckedAt >= state.agentsCheckedAt)) {
      state = {...state, ...detection};
      render();
    }
  }
});

function render() {
  const pending = state.jobs.filter(j => j.status === "awaiting_approval").length;
  const counts = {all: state.jobs.length, running: state.jobs.filter(j => running.has(j.status)).length, pending, done: state.jobs.filter(j => j.status === "completed").length};
  document.querySelectorAll("[data-stat]").forEach(el => put(el, ready ? counts[el.dataset.stat] : "—"));
  put($("pending-count"), pending);
  $("pending-count").hidden = pending === 0;
  document.querySelectorAll("nav [data-page]").forEach(el => {
    if (page === el.dataset.page) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
  });
  if (!roomId) {
    put($("page-title"), titles[page]);
    document.title = titles[page] + " · 合符 HEFU";
  }
  const welcome = page === "jobs" && ready && state.jobs.length === 0;
  $("welcome-panel").hidden = !welcome;
  $("stats").hidden = page !== "jobs" || welcome;
  $("job-workspace").hidden = welcome || (page !== "jobs" && page !== "approvals");
  $("collaboration-workspace").hidden = page !== "collaboration" || !!roomId;
  $("collab-task").hidden = !roomId;
  $("back-to-collaboration").hidden = !roomId;
  if (!roomId) {
    $("manage-task").hidden = true;
    $("room-meta").hidden = true;
  }
  $("agents-workspace").hidden = page !== "agents";
  if (page === "agents") localAgents.update(state, ready);
  $("usage-workspace").hidden = page !== "usage";
  $("demo").parentElement.hidden = page === "usage" || page === "agents" || welcome || !!roomId;
  $("demo").hidden = page === "collaboration" && state.jobs.length === 0;
  $("mail-workspace").hidden = page !== "mail";
  if (page === "mail") renderMail();
  if (roomId) renderRoom();
  else if (page === "collaboration") renderCollaboration();
  if (!$("job-workspace").hidden) renderJobs();
  if (dialog.open) updateOptions(false);
}
function gotoPage(next, recordHistory = true, taskId = null) {
  if (!Object.hasOwn(titles, next)) return;
  if (page !== next || roomId !== taskId) {
    navigationVersion++;
    if (dialog.open) dialog.close();
  }
  if (page !== next) inspectedApproval = null;
  const leavingAccount = next !== "usage" && accountDialog.open;
  if (leavingAccount) accountDialog.close();
  const previousRoom = roomId;
  page = next;
  roomId = next === "collaboration" ? taskId : null;
  if (roomId !== previousRoom) {
    logAgent = "";
    $("include-status").checked = false;
  }
  if (page === "usage") loadUsage();
  const hash = roomId ? taskHash(roomId) : "#" + next;
  if (recordHistory && location.hash !== hash) history.pushState(null, "", hash);
  render();
  if (roomId && roomId !== previousRoom) {
    $("page-title").focus();
    window.scrollTo(0, 0);
  } else if (previousRoom && page === "collaboration" && !roomId) {
    const row = Array.from($("collab-list").children).find(el => el.dataset.key === previousRoom);
    (row || $("page-title")).focus();
  } else if (leavingAccount) $("page-title").focus({preventScroll:true});
}
document.querySelectorAll("[data-page]").forEach(el => el.onclick = () => gotoPage(el.dataset.page));
document.querySelector(".skip").onclick = event => {
  event.preventDefault();
  $("workspace").focus();
};
window.addEventListener("hashchange", () => {
  const route = readRoute();
  gotoPage(route.page, false, route.taskId);
});
$("filter").onchange = () => { navigationVersion++; inspectedApproval = null; renderJobs(); };
$("empty-action").onclick = () => {
  $("filter").value = "all";
  gotoPage("jobs");
  ($("filter").getClientRects().length ? $("filter") : $("welcome-panel").querySelector("button")).focus();
};

function updateOptions(force) {
  const direct = fields.taskKind.value === "review";
  $("review-options").hidden = $("review-options").disabled = !direct;
  $("relay-options").hidden = $("relay-options").disabled = direct;
  put($("material-label"), direct ? "待审核原稿（最多 8000 个字符）" : "任务说明");
  fields.brief.placeholder = direct ? "粘贴要审核的原稿，保留换行与缩进" : "写明希望代理交付的内容和验收要求";
  fields.title.maxLength = direct ? 250 : 300;
  put($("submit-job"), direct ? "提交审核" : "创建并运行");
  // Older local servers only expose this switch through the built-in reviewer's availability.
  const liveEnabled = state.liveEnabled ?? state.agents.find(agent => agent.id === "local-check")?.available;
  if (direct) {
    const claude = state.agents.find(agent => agent.id === "claude");
    let issue = "";
    if (!ready) issue = "正在读取本机 Claude Code 状态…";
    else if (liveEnabled === false) issue = "当前实例已关闭真实调用。请启用真实调用后再提交审核。";
    else if (claude?.authStatus === "logged_out") issue = loginInstruction(claude) + "完成后到「本机代理」重新检测。";
    else if (!claude?.available || (claude.roles && !claude.roles.includes("review"))) issue = "请安装支持审核的 Claude Code CLI，再到「本机代理」重新检测。";
    put($("review-hint"), issue || "原稿将直接发送给 Claude Code 审核一次，使用该账户额度。");
    $("submit-job").disabled = Boolean(issue) || submitting;
    return;
  }
  const live = fields.mode.value === "live";
  const agents = live ? state.agents.filter(a => a.available && !String(a.id).startsWith("demo-") && a.id !== "grokbot") : demoAgents;
  const signature = JSON.stringify([live, agents.map(a => [a.id,a.label,a.roles,a.authStatus])]);
  if (signature !== agentSignature || force) {
    agentSignature = signature;
    for (const [name, role] of [["builder","build"],["reviewer","review"]]) {
      const select = fields[name];
      const previous = select.value;
      const options = agents.filter(a => (role !== "build" || a.id !== "local-check") && (!a.roles || a.roles.includes(role)));
      const entries = options.map(agent => {
        const loggedOut = agent.authStatus === "logged_out";
        const option = new Option(agentName(agent.id) + (loggedOut ? " · 待登录" : ""), agent.id);
        option.disabled = loggedOut || (role === "review" && agent.id === fields.builder.value);
        return option;
      });
      select.replaceChildren(...entries);
      if (!force && entries.some(option => option.value === previous)) select.value = previous;
      else select.value = entries.find(option => !option.disabled)?.value || "";
    }
  }
  const reviewer = fields.reviewer;
  const builder = fields.builder.value;
  const loggedOut = agents.filter(agent => agent.authStatus === "logged_out");
  for (const option of reviewer.options) option.disabled = option.value === builder || loggedOut.some(agent => agent.id === option.value);
  if (reviewer.value === builder) reviewer.value = [...reviewer.options].find(o => !o.disabled)?.value || "";
  const unavailable = live && liveEnabled === false;
  const valid = !unavailable && [fields.builder, reviewer].every(select => select.value && !select.selectedOptions[0]?.disabled);
  $("agent-hint").hidden = !live;
  $("connect-help").hidden = !live || unavailable;
  let hint;
  if (unavailable) hint = "当前实例已关闭真实调用。请在服务终端按 Ctrl+C，保留原端口和数据目录，去掉 --demo-only 后重启。若设置了 RELAY_LIVE=0，请先取消该设置。";
  else if (!ready) hint = "正在读取本机代理状态…";
  else if (loggedOut.length) hint = loggedOut.map(loginInstruction).join(" ") + "完成后到「本机代理」点「重新检测」。" + (valid ? "当前组合可以运行。" : "");
  else if (valid) hint = "提交前会请你确认接收任务的代理及账户用量。";
  else hint = "当前没有可用的编写与复审组合。你可以先运行本地演示，或接入本机 CLI。";
  put($("agent-hint"), hint);
  $("submit-job").disabled = !valid || submitting;
}
function formError(message) {
  put($("form-error"), message);
  $("form-error").hidden = !message;
}
function openDialog() {
  if (sending || dialog.open) return;
  form.reset();
  $("approval-at").hidden = true;
  $("connect-help").open = false;
  formError("");
  updateOptions(true);
  dialog.showModal();
  fields.title.focus();
}
document.querySelectorAll('[data-action="create"]').forEach(button => button.onclick = openDialog);
$("cancel").onclick = $("close-dialog").onclick = () => { if (!submitting) dialog.close(); };
dialog.addEventListener("cancel", e => { if (submitting) e.preventDefault(); });
form.addEventListener("input", () => formError(""));
form.addEventListener("change", e => {
  if (e.target.name === "approval") $("approval-at").hidden = !fields.approval.checked;
  if (["taskKind","mode","builder","reviewer"].includes(e.target.name)) updateOptions(["mode","taskKind"].includes(e.target.name));
});
async function post(path, body) {
  const response = await fetch(path, {method: "POST", headers: {"Content-Type":"application/json","X-Relay-Action":"1"}, body: JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "请求未完成。");
  if (data.job) {
    if (stateOrder.mutation(data)) applyJob(data.job);
    else await readState();
  }
  return data;
}
function applyJob(job) {
  if (!job) return;
  const index = state.jobs.findIndex(j => String(j.id) === String(job.id));
  if (index < 0) state.jobs.unshift(job);
  else {
    const old = state.jobs[index];
    if ((old.events?.length || 0) <= (job.events?.length || 0)) state.jobs[index] = job;
  }
}
async function createJob(payload, path = "/api/jobs") {
  if (sending) return;
  sending = true;
  const origin = navigationVersion;
  const buttons = document.querySelectorAll("[data-action]");
  buttons.forEach(button => button.disabled = true);
  try {
    const signature = JSON.stringify([path, payload]);
    if (!pendingCreates.has(signature)) pendingCreates.set(signature, crypto.randomUUID());
    const {job} = await post(path, {...payload, requestId:pendingCreates.get(signature)});
    pendingCreates.delete(signature);
    const background = origin !== navigationVersion;
    if (!background) {
      if (dialog.open) dialog.close();
      selected = String(job.id);
      $("filter").value = "all";
      if (page === "collaboration") gotoPage("collaboration", true, selected);
      else { gotoPage("jobs"); focusJobDetail(); }
    } else render();
    notify(path === "/api/reviews" ? "已提交 Claude 审核。" : payload.mode === "demo" ? "已创建本地演示任务。" : "已创建真实调用任务。");
    if (background) {
      const link = node("a", "", "查看任务");
      link.href = taskHash(job.id);
      $("notice").append(" ", link);
    }
  } finally {
    sending = false;
    buttons.forEach(button => button.disabled = false);
  }
}
function confirmLive(builder, reviewer) {
  const external = reviewer === "local-check" ? [builder] : [builder,reviewer];
  const recipients = external.map(id => agentName(id) + "（" + id + "）").join("、");
  return window.confirm("本次将把任务材料发送给 " + recipients + "，并消耗对应账户的用量。" +
    (reviewer === "local-check" ? "复审使用本机规则。" : "") + "确认运行？");
}
function confirmRetry(job) {
  if (job.directReview) return confirmDraft(job.directReview.model, true);
  if (job.nextStage !== "review") return confirmLive(job.builder, job.reviewer);
  const reviewer = agentName(job.reviewer);
  const first = job.reviewer === "local-check" ? "本次会用本机规则重新检查现有稿件。" :
    "本次会把" + (job.work ? "当前工作树的代码差异" : "已交付的材料") + "重新交给 " + reviewer + "（" + job.reviewer + "）复审，使用该账户额度。";
  const later = (job.revision || 0) < (job.maxRevisions ?? 2) ?
    "如需返工，后续可能再次调用 " + agentName(job.builder) + "。" : "";
  return window.confirm(first + later + "确认重试？");
}

function confirmDraft(model, retry = false) {
  return window.confirm("将把原稿" + (retry ? "再次" : "") + "发送给 Claude Code（" + model + "）审核，消耗该账户额度。确认" + (retry ? "重试" : "提交") + "？");
}
form.onsubmit = async e => {
  e.preventDefault();
  if (sending || $("submit-job").disabled || !form.reportValidity()) return;
  const direct = fields.taskKind.value === "review";
  const title = fields.title.value.trim();
  const material = fields.brief.value;
  if (!title || !material.trim()) { formError("请填写任务名称与" + (direct ? "待审核原稿。" : "任务说明。")); return; }
  if (title.length > fields.title.maxLength) { formError("任务名称最多 " + fields.title.maxLength + " 个字符。"); return; }
  if (material.length > 8000) { formError("内容共 " + material.length + " 个字符，请缩短至 8000 个字符以内。"); return; }
  let payload;
  if (direct) {
    const model = fields.model.value.trim();
    if (!/^claude-[a-z0-9]+(?:-[a-z0-9]+)+$/.test(model)) { formError("请填写完整 Claude 模型 ID，例如 claude-fable-5-2。"); return; }
    if (!confirmDraft(model)) return;
    payload = {title, draft:material, reviewer:"claude", model, seat:"workbench", liveConsent:true};
  } else {
    payload = {title, brief:material.trim(), mode:fields.mode.value, builder:fields.builder.value, reviewer:fields.reviewer.value, approval:fields.approval.checked};
    if (payload.approval) payload.approvalAt = fields.approvalAt.value;
    if (payload.mode === "live" && !confirmLive(payload.builder,payload.reviewer)) return;
    if (payload.mode === "live") payload.liveConsent = true;
  }
  submitting = true;
  formError("");
  updateOptions(false);
  try { await createJob(payload, direct ? "/api/reviews" : "/api/jobs"); }
  catch (error) {
    const message = error.message || "创建失败，请重试。";
    if (dialog.open) formError(message); else notify(message, true);
  }
  finally { submitting = false; updateOptions(false); }
};
async function runDemo() {
  try {
    await createJob({title:"验收清单接力演示",brief:"为登录功能编写三条验收标准，交给复审代理检查，并提交本地验收。",mode:"demo",builder:"demo-builder",reviewer:"demo-reviewer",approval:true});
  } catch (error) { notify(error.message || "演示启动失败。",true); }
}
document.querySelectorAll('[data-action="demo"]').forEach(button => button.onclick = runDemo);
async function decide(action) {
  const id = roomId || selected;
  const job = state.jobs.find(j => String(j.id) === id);
  if (!job || decisionPending.has(id)) return;
  if (action === "reject" && !window.confirm("驳回「" + job.title + "」后，这项任务将终止，无法重试。确认驳回？")) return;
  if (action === "retry" && job.mode === "live" && !confirmRetry(job)) return;
  decisionPending.add(id);
  if ($(action) === document.activeElement) $(roomId ? "page-title" : "detail-title").focus();
  render();
  try {
    const retry = action === "retry";
    const body = retry ? {liveConsent:job.mode === "live"} : {action};
    await post("/api/jobs/" + encodeURIComponent(id) + (retry ? "/retry" : "/decision"), body);
    notify(action === "approve" ? (job.approvalAt === "handoff" ? "已批准发送给复审方。" : "本地验收已批准。") : action === "reject" ? "已驳回此任务。" : "已开始重试。");
  } catch (error) {
    notify(error.message || "未收到操作回执，正在重新读取任务。",true);
    await readState();
  }
  finally { decisionPending.delete(id); render(); }
}
for (const id of ["approve","reject","retry"]) $(id).onclick = () => decide(id);
function accept(data) {
  if (!Array.isArray(data?.jobs) || !Array.isArray(data.agents)) throw new Error("无效的工作台状态。");
  if (!stateOrder.snapshot(data)) return false;
  state = data;
  ready = true;
  render();
  return true;
}
async function readState() {
  const request = ++latestRead;
  const before = streamCount;
  pendingReads++;
  try {
    const response = await fetch("/api/state", {cache:"no-store", signal:AbortSignal.timeout(10000)});
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (request !== latestRead) return;
    if (before !== streamCount && (!data.instanceId || data.instanceId !== state.instanceId)) return;
    accept(data);
    if (!streamHealthy) connection("定时刷新","waiting");
  } catch {
    if (request === latestRead && before === streamCount && !streamHealthy) {
      connection(ready ? "连接中断，显示上次结果" : "连接中断，正在重试","offline");
    }
  } finally { pendingReads--; }
}
render();
readState();
if (window.EventSource) {
  const source = new EventSource("/api/events");
  source.addEventListener("state", event => {
    try {
      if (!accept(JSON.parse(event.data))) return;
      streamCount++;
      streamHealthy = true;
      connection("实时已连接","online");
    } catch {
      streamHealthy = false;
      connection("状态读取异常，正在重试","offline");
    }
  });
  source.onerror = () => {
    if (streamHealthy || !ready) connection("实时连接中断，正在重试","offline");
    streamHealthy = false;
  };
}
setInterval(() => { if (!streamHealthy && !pendingReads) readState(); }, 3000);

function renderDistribution(metric, updatedAt, details) {
  const chart = node("div", "distribution");
  const maximum = Math.max(1, ...metric.bins);

  const end = Date.parse(updatedAt);
  const date = new Intl.DateTimeFormat("zh-CN", {month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit"});
  metric.bins.forEach((amount, index) => {
    const until = end - (6-index) * 86400000;
    const range = date.format(until - 86400000) + " – " + date.format(until);
    const label = amount.toLocaleString() + " " + metric.unit;
    const column = node("div", "usage-column");
    const bar = node("progress");
    bar.max = maximum;
    bar.value = amount;
    bar.setAttribute("aria-label", range + " · " + label);
    column.title = range + " · " + label;
    column.append(bar);
    chart.append(column);
    details.append(node("div", "daily-entry", range + " · " + label));
  });
  const axis = node("div", "chart-axis");
  axis.append(node("span", "", "7 天前"), node("span", "", "最近 24 小时"));
  return [chart, axis];
}

function emptyUsageLabel(name) {
  return name === "Cue" || name === "Muse" ? "尚未接入用量" : "暂无本机用量记录";
}

function usageCard(app, updatedAt, expanded) {
  const card = node("article", "panel usage-card");
  card.dataset.account = app.name;
  const heading = node("h3", "", accountTitle(app));
  heading.id = "account-heading";
  const title = node("div", "account-title");
  title.append(accountLogo(app), heading);
  card.append(title);
  const details = node("details", "usage-breakdown");
  details.open = expanded;
  details.append(node("summary", "", "查看明细"));
  const quotas = app.metrics.filter(m => Number.isFinite(m.remaining) || Number.isFinite(m.percent));
  if (!app.metrics.length) {
    card.classList.add("unmeasured");
    card.append(node("p", "", emptyUsageLabel(app.name)));
    if (app.name === "Cue" || app.name === "Muse") {
      card.append(node("small", "", "合符目前没有 " + app.name + " 的用量数据源。账号登录情况、已用和剩余额度请在该软件中查看。"));
    }
  }
  if (app.metrics.length && !quotas.length && ["Grok Bot","Claude Code"].includes(app.name)) {
    card.append(node("small", "", "当前没有有效额度快照。合符可从 macOS 桌面应用读取最近一次采样。"));
  }
  const format = new Intl.DateTimeFormat("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
  for (const metric of quotas) {
    const remaining = metric.remaining ?? Number((100 - metric.percent).toFixed(2));
    const label = metric.label.split(" · ").at(-1).replace(/额度(已用|剩余)/, "剩余");
    const block = node("div", "quota-block");
    const row = node("div", "metric-row");
    row.append(node("small", "", label), node("strong", "", remaining + "%"));
    const gauge = node("progress", "quota-gauge");
    gauge.max = 100;
    gauge.value = remaining;
    gauge.setAttribute("aria-label", app.name + " " + label);
    block.append(row, gauge);
    card.append(block);
    if (metric.reset) block.append(node("small", "", format.format(new Date(metric.reset)) + " 重置"));
    details.append(node("p", "", metric.label + " · " + format.format(new Date(metric.at)) + " 采样"));
  }
  if (app.name === "Claude Code") {
    if (quotas.some(metric => !metric.reset)) card.append(node("small", "", "本机采样未提供完整的重置时间。"));
    const link = node("a", "", "查看 Claude 官方用量 ↗");
    link.href = "https://claude.ai/settings/usage";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    card.append(link);
  }
  for (const metric of app.metrics.filter(m => m.bins)) {
    const row = node("div", "metric-row");
    const label = {tokens:"7 天 Token", "条":"7 天消息", "个":"7 天会话"}[metric.unit] || metric.label;
    row.append(node("small", "", label), node("strong", "", metric.value));
    card.append(row);
    details.append(node("small", "", metric.label));
    const chart = renderDistribution(metric, updatedAt, details);
    row.after(...chart);
  }
  if (details.childElementCount > 1) card.append(details);
  return card;
}

const accountDialog = $("account-dialog");
let usageData;
let selectedAccount;
let drawnButton;
let flight;
let closingCard = false;

function animateCard(returning, origin = drawnButton.getBoundingClientRect()) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !drawnButton.isConnected || !origin.width) {
    if (returning) accountDialog.close();
    return;
  }
  const sheet = accountDialog.querySelector(".account-sheet");
  const openingSnapshot = usageData;
  const target = sheet.getBoundingClientRect();
  const dx = target.left + target.width/2 - origin.left - origin.width/2;
  const dy = target.top + target.height/2 - origin.top - origin.height/2;
  const liftX = dx * 0.46, liftY = dy * 0.46 - 18;
  const front = drawnButton.cloneNode(true);
  front.classList.remove("is-drawn");
  front.classList.add("flying-card");
  front.tabIndex = -1;
  front.setAttribute("aria-hidden", "true");
  front.inert = true;
  const style = getComputedStyle(drawnButton);
  Object.assign(front.style, {left:origin.left+"px", top:origin.top+"px", width:origin.width+"px",
    height:origin.height+"px", padding:style.padding, background:style.backgroundColor});
  accountDialog.append(front);
  const edge = "perspective(1000px) translate(" + liftX + "px," + liftY + "px) rotateY(89.9deg) rotateZ(-3deg)";
  const backEdge = "perspective(1000px) translate(" + (liftX-dx) + "px," + (liftY-dy) + "px) rotateY(-89.9deg) rotateZ(-3deg) scaleY(" + Math.min(1, origin.height/target.height) + ")";
  const options = {duration:480, direction:returning ? "reverse" : "normal", fill:"both"};
  const animations = [
    front.animate([
      {transform:"none",opacity:1,offset:0,easing:"ease-in"},
      {transform:edge,opacity:1,offset:0.46},
      {transform:edge,opacity:0,offset:0.461},
      {transform:edge,opacity:0}
    ],options),
    sheet.animate([
      {transform:backEdge,opacity:0},
      {transform:backEdge,opacity:0,offset:0.46},
      {transform:backEdge,opacity:1,offset:0.461,easing:"ease-out"},
      {transform:"none",opacity:1}
    ],options)
  ];
  flight = animations;
  Promise.all(animations.map(a => a.finished)).then(() => {
    if (flight === animations && closingCard && accountDialog.open) accountDialog.close();
  }).catch(() => {}).finally(() => {
    front.remove();
    for (const a of animations) a.cancel();
    if (flight === animations) {
      flight = null;
      if (!closingCard && accountDialog.open && usageData !== openingSnapshot) renderSelectedAccount();
    }
  });
}

function returnToDeck(event) {
  event.preventDefault();
  if (closingCard) return;
  closingCard = true;
  if (flight) {
    for (const a of flight) a.reverse();
  } else {
    animateCard(true);
  }
}
accountDialog.querySelector("form").addEventListener("submit", returnToDeck);
accountDialog.addEventListener("cancel", returnToDeck);

// The native backdrop retargets pointer events to the dialog. A drag or a
// text selection may also finish there, so match both ends of a single tap.
let backdropStart = null;
function onBackdrop(event) {
  if (event.target !== accountDialog) return false;
  const box = accountDialog.getBoundingClientRect();
  return event.clientX < box.left || event.clientX >= box.right ||
    event.clientY < box.top || event.clientY >= box.bottom;
}
accountDialog.addEventListener("pointerdown", event => {
  backdropStart = event.isPrimary && event.button === 0 && onBackdrop(event)
    ? {x:event.clientX, y:event.clientY} : null;
});
accountDialog.addEventListener("pointercancel", () => { backdropStart = null; });
accountDialog.addEventListener("click", event => {
  const start = backdropStart;
  backdropStart = null;
  if (start && onBackdrop(event) && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 10) {
    returnToDeck(event);
  }
});
const accountIcons = {"ChatGPT":"chatgpt", "Claude Code":"claude", "Grok Bot":"grok", "Cue":"cue", "Antigravity":"antigravity", "Muse":"muse"};
function accountLogo(app) {
  const image = node("img", "account-logo");
  image.src = "/icons/" + accountIcons[app.name] + ".png";
  image.alt = "";
  image.width = 36;
  image.height = 36;
  return image;
}
function accountTitle(app) {
  return app.name === "ChatGPT" ? "ChatGPT · Codex" : app.name;
}
function renderSelectedAccount() {
  const app = usageData.apps.find(item => item.name === selectedAccount);
  if (!app) { accountDialog.close(); return; }
  const content = $("account-content");
  const open = Boolean(content.querySelector("details[open]"));
  const focused = content.contains(document.activeElement) ? document.activeElement.tagName : null;
  content.replaceChildren(usageCard(app, usageData.updatedAt, open));
  if (focused === "SUMMARY" || focused === "A") content.querySelector(focused)?.focus();
}
accountDialog.addEventListener("close", () => {
  if (accountDialog.open) return;
  backdropStart = null;
  if (flight) {
    for (const animation of flight) animation.cancel();
    flight = null;
  }
  drawnButton?.classList.remove("is-drawn");
  if (drawnButton?.getClientRects().length) drawnButton.focus({preventScroll:true});
  drawnButton = null;
  closingCard = false;
  selectedAccount = null;
  $("account-content").replaceChildren();
});
function updateDeck(data) {
  usageData = data;
  const deck = $("usage-grid");
  const existing = new Map(Array.from(deck.children, el => [el.dataset.account, el]));
  for (const app of data.apps) {
    let button = existing.get(app.name);
    if (!button) {
      button = node("button", "deck-card");
      button.type = "button";
      button.dataset.account = app.name;
      button.setAttribute("aria-haspopup", "dialog");
      button.append(accountLogo(app), node("strong", "", accountTitle(app)), node("small", "deck-preview"), node("span", "deck-arrow", "›"));
      button.lastChild.setAttribute("aria-hidden", "true");
      button.onclick = () => {
        if (selectedAccount) return;
        drawnButton = button;
        const origin = button.getBoundingClientRect();
        selectedAccount = app.name;
        renderSelectedAccount();
        accountDialog.showModal();
        accountDialog.querySelector(".account-sheet").scrollTop = 0;
        button.classList.add("is-drawn");
        animateCard(false, origin);
      };
      deck.append(button);
    }
    existing.delete(app.name);
    const metric = app.metrics[0];
    let preview = emptyUsageLabel(app.name);
    if (metric) {
      const remaining = metric.remaining ?? (Number.isFinite(metric.percent) ? 100 - metric.percent : null);
      const kind = {个:"会话", 条:"消息"}[metric.unit] || "";
      preview = remaining === null ? "近 7 天 · " + metric.value + kind :
        metric.label.split(" · ").at(-1).replace(/额度(已用|剩余)/, "剩余") + " " + Number(remaining.toFixed(2)) + "%";
    }
    put(button.querySelector(".deck-preview"), preview);
  }
  for (const removed of existing.values()) removed.remove();
  if (accountDialog.open && !flight && !closingCard) renderSelectedAccount();
}

async function loadUsage(background = false) {
  const button = $("refresh-usage");
  if (button.disabled) return;
  button.disabled = true;
  if (!background) put($("usage-status"), "正在读取本机记录…");
  try {
    const response = await fetch("/api/usage");
    if (!response.ok) throw Error();
    const data = await response.json();
    updateDeck(data);
    if (!background) put($("usage-status"), "最近读取 " + new Date(data.updatedAt).toLocaleString("zh-CN"));
  } catch {
    const previous = usageData && new Date(usageData.updatedAt).toLocaleString("zh-CN");
    if (!background) put($("usage-status"), previous ? "刷新失败，仍显示 " + previous + " 的数据。" : "读取失败，请刷新重试。");
  }
  finally { button.disabled = false; }
}
$("refresh-usage").onclick = () => loadUsage();
if (page === "usage") loadUsage();
setInterval(() => { if (page === "usage" && !document.hidden) loadUsage(true); }, 60000);
