const labels = new Map(Object.entries({
  created: "任务简报", build_started: "开始编写", build_result: "编写结果",
  review_started: "开始复审", review_revise: "退回修改", review_passed: "复审通过",
  approval_requested: "请求本地审批", handoff_approved: "已批准交接", codex_thread: "关联 Codex 对话",
  completed: "任务完成", rejected: "本地驳回", failed: "执行失败", interrupted: "执行中断", retried: "重新执行",
  queued: "进入队列", dispatch: "分派", handoff: "交接", draft: "草稿", build: "编写",
  review: "复审", revise: "要求修改", revision: "修订", pass: "复审通过", approval: "本地验收",
  decision: "本地决定", approved: "已批准", error: "错误", retry: "重试"
}));
const kinds = new Map(Object.entries({
  created: "brief", build_result: "draft", draft: "draft", review_revise: "review",
  review_passed: "review", revise: "review", pass: "review"
}));
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
});

export function handoffHistory(job, selectedAgent = null, includeStatus = true) {
  const entries = [];
  const seenIds = new Map();
  let hiddenCount = 0;
  const events = Array.isArray(job?.events) ? job.events : [];
  events.forEach((record, index) => {
    const event = typeof record === "string" ? {text: record} : record;
    if (!event || typeof event !== "object") return;
    const {id, type, from, to, at, text} = event;
    if (!type && !from && !to && at == null && (text == null || text === "")) return;
    let key = "index-" + index;
    if (id != null) {
      const occurrence = seenIds.get(id) || 0;
      seenIds.set(id, occurrence + 1);
      key = JSON.stringify([id, occurrence]);
    }
    if (selectedAgent && from !== selectedAgent && to !== selectedAgent) return;
    const kind = from === "system" ? "status" : kinds.get(type) || "status";
    const body = text == null ? "" : typeof text === "string" ? text : JSON.stringify(text, null, 2);
    if (!includeStatus && (kind === "status" || !body.trim())) {
      hiddenCount++;
      return;
    }
    const timestamp = typeof at === "string" || typeof at === "number" ? new Date(at).getTime() : NaN;
    entries.push({
      key, type, from, to, at, timestamp, kind, label: labels.get(type) || type || "历史记录", text: body
    });
  });
  // Stable sort keeps simultaneous events in their recorded order. Undated legacy records stay together.
  entries.sort((a, b) => (Number.isFinite(a.timestamp) ? a.timestamp : Infinity)
    - (Number.isFinite(b.timestamp) ? b.timestamp : Infinity));
  return {entries, hiddenCount};
}

function actorLabel(id, agentName) {
  if (id === "human") return "本机用户";
  if (id === "system") return "Agent Relay";
  return agentName?.(id) || String(id);
}

function element(doc, tag, className) {
  const node = doc.createElement(tag);
  node.className = className;
  return node;
}
function put(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function eventRow(doc) {
  const row = element(doc, "li", "handoff-entry");
  const header = element(doc, "div", "handoff-meta");
  header.append(element(doc, "strong", "handoff-route"), element(doc, "span", "handoff-label"), element(doc, "time", "handoff-time"));
  row.append(header, element(doc, "div", "handoff-body"));
  return row;
}
function renderBody(body, text) {
  const doc = body.ownerDocument;
  const long = text.length > 480 || text.split(/\r\n|\r|\n/, 9).length > 8;
  body.hidden = !text;
  if (!long) {
    if (body.firstElementChild?.className !== "handoff-text") body.replaceChildren(element(doc, "pre", "handoff-text"));
    put(body.firstElementChild, text);
    return;
  }
  let details = body.lastElementChild;
  if (details?.tagName !== "DETAILS") {
    const preview = element(doc, "pre", "handoff-preview");
    details = element(doc, "details", "handoff-expand");
    const summary = doc.createElement("summary");
    summary.textContent = "展开全文";
    details.append(summary, element(doc, "pre", "handoff-text"));
    details.addEventListener("toggle", () => {
      preview.hidden = details.open;
      put(summary, details.open ? "收起全文" : "展开全文");
    });
    body.replaceChildren(preview, details);
  }
  const preview = text.slice(0, 220).split(/\r\n|\r|\n/, 4).join("\n");
  put(body.firstElementChild, preview + "…");
  put(details.lastElementChild, text);
}

const views = new WeakMap();
export function renderHandoffLog(container, job, agentName, selectedAgent = null, includeStatus = true) {
  const doc = container.ownerDocument;
  const jobKey = job?.id ?? job;
  let view = views.get(container);
  if (!view || view.jobKey !== jobKey || view.list.parentNode !== container) {
    const list = element(doc, "ol", "handoff-log");
    list.setAttribute("aria-label", "按时间排列的交接记录");
    const empty = element(doc, "p", "handoff-empty");
    container.replaceChildren(list, empty);
    view = {jobKey, list, empty};
    views.set(container, view);
  }
  const {entries, hiddenCount} = handoffHistory(job, selectedAgent, includeStatus);
  view.list.hidden = !entries.length;
  view.empty.hidden = Boolean(entries.length);
  if (!entries.length) {
    const message = selectedAgent ? actorLabel(selectedAgent, agentName) + " 尚无已记录的收发事件。" : "尚无交接记录。";
    put(view.empty, hiddenCount ? "尚无带正文的交付或反馈。勾选「显示调度事件」可查看现有记录。" : message);
  }

  const focused = doc.activeElement;
  const hadFocus = view.list.contains(focused);
  const previous = new Map([...view.list.children].map(row => [row.dataset.key, row]));
  entries.forEach((entry, index) => {
    const row = previous.get(entry.key) || eventRow(doc);
    previous.delete(entry.key);
    row.dataset.key = entry.key;
    row.dataset.kind = entry.kind;
    const [header, body] = row.children;
    const [route, label, time] = header.children;
    const from = entry.from && actorLabel(entry.from, agentName);
    const to = entry.to && actorLabel(entry.to, agentName);
    put(route, from && to ? from + " → " + to : from ? "来自 " + from : to ? "发给 " + to : "");
    route.hidden = !route.textContent;
    put(label, entry.label);
    time.title = entry.at == null ? "" : String(entry.at);
    if (Number.isFinite(entry.timestamp)) {
      const date = new Date(entry.timestamp);
      time.dateTime = date.toISOString();
      put(time, dateFormat.format(date));
    } else {
      time.removeAttribute("datetime");
      put(time, "时间未知");
    }
    renderBody(body, entry.text);
    if (view.list.children[index] !== row) view.list.insertBefore(row, view.list.children[index] || null);
  });
  previous.forEach(row => row.remove());
  if (hadFocus && focused.isConnected && doc.activeElement !== focused) focused.focus({preventScroll: true});
  return entries.length;
}
