const roleLabels = {dispatch: '派工', build: '编写', review: '复审'};

function element(tag, className, text) {
  const result = document.createElement(tag);
  result.className = className;
  if (text) result.textContent = text;
  return result;
}

function createSeat() {
  const slot = element('div', 'am-seat');
  const button = element('button', 'am-person');
  button.type = 'button';
  const avatar = element('span', 'am-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  const name = element('strong', 'am-name');
  const role = element('span', 'am-role');
  const status = element('span', 'am-status');
  button.append(avatar, name, role, status);
  const forward = element('span', 'am-forward');
  const backward = element('span', 'am-backward');
  forward.append(element('span', 'am-edge-label'));
  backward.append(element('span', 'am-edge-label'));
  slot.append(button, forward, backward);
  return {slot, button, avatar, name, role, status, forward, backward};
}

function labelEdge(edge, caption, from, to) {
  edge.hidden = !caption;
  if (!caption) return;
  edge.firstElementChild.textContent = caption;
  edge.setAttribute('role', 'img');
  edge.setAttribute('aria-label', from + ' → ' + to + '，' + caption);
}

export function createAgentMap(root, {agentName, paintAvatar, stageProgress, onSelect}) {
  root.classList.add('agent-map');
  const board = element('div', 'am-board');
  const tools = element('div', 'am-tools');
  const filterStatus = element('span', 'am-filter-status');
  const reset = element('button', 'am-reset', '全部记录');
  reset.type = 'button';
  reset.onclick = () => onSelect('');
  tools.append(filterStatus, reset);
  const scene = element('div', 'am-scene');
  scene.setAttribute('role', 'group');
  scene.setAttribute('aria-label', '协作代理与交接方向');
  board.append(tools, scene);
  root.replaceChildren(board);
  const seats = new Map();

  function update(job, selectedAgent = '') {
    root.hidden = !job;
    if (!job) return;
    const events = job.events || [];
    const eventTypes = new Set(events.map(event => event.type));
    const dispatch = job.work?.seat || job.seat;
    const ids = [job.builder, job.reviewer].filter(Boolean);
    if (dispatch && !ids.includes(dispatch)) ids.unshift(dispatch);
    const order = [...new Set(ids)];
    const filter = order.includes(selectedAgent) ? selectedAgent : '';
    const requests = events.filter(event => event.type === 'review_revise' &&
      (!event.from || event.from === job.reviewer) && (!event.to || event.to === job.builder)).length;
    const sent = events.some(event => event.type === 'build_result' && event.to === job.reviewer) ||
      eventTypes.has('handoff_approved') || eventTypes.has('review_started') || eventTypes.has('review_passed');
    const dispatchBack = dispatch && dispatch === job.reviewer && dispatch !== job.builder;
    const reverse = [dispatchBack && '派工', requests && ('退修 ' + requests + ' 次')].filter(Boolean).join(' · ');
    filterStatus.textContent = filter ? agentName(filter) + ' 的记录' : order.length + ' 位参与者';
    reset.setAttribute('aria-pressed', String(!filter));
    scene.classList.toggle('am-has-return', !!reverse);
    for (const [id, seat] of seats) {
      if (!order.includes(id)) {
        seat.slot.remove();
        seats.delete(id);
      }
    }
    order.forEach((id, index) => {
      let seat = seats.get(id);
      if (!seat) {
        seat = createSeat();
        seat.button.onclick = () => onSelect(seat.button.getAttribute('aria-pressed') === 'true' ? '' : id);
        seats.set(id, seat);
      }
      if (scene.children[index] !== seat.slot) scene.insertBefore(seat.slot, scene.children[index] || null);
      const roles = [];
      if (id === dispatch) roles.push('dispatch');
      if (id === job.builder) roles.push('build');
      if (id === job.reviewer) roles.push('review');
      const primary = roles.at(-1);
      const name = agentName(id);
      const [phase, status] = primary === 'dispatch' ? ['done', '已派工'] : stageProgress(job, primary, eventTypes);
      seat.button.dataset.role = primary;
      seat.button.dataset.phase = phase;
      seat.button.setAttribute('aria-pressed', String(id === filter));
      seat.name.textContent = name;
      seat.role.textContent = roles.map(role => roleLabels[role]).join(' · ');
      seat.status.textContent = status;
      seat.button.setAttribute('aria-label', name + '，' + seat.role.textContent + '，' + status + '，筛选交接记录');
      const fallback = id === 'demo-builder' ? '✎' : id === 'demo-reviewer' || id === 'local-check' ? '✓' : [...name][0];
      paintAvatar(seat.avatar, id, fallback);

      const nextId = order[index + 1];
      const reviewEdge = id === job.builder && nextId === job.reviewer;
      const caption = reviewEdge ? (sent ? '已交接' : '待交接') : id === dispatch && nextId === job.builder ? '派工' : '';
      seat.forward.classList.toggle('am-pending', reviewEdge && !sent);
      labelEdge(seat.forward, caption, name, nextId && agentName(nextId));
      labelEdge(seat.backward, reviewEdge && reverse, nextId && agentName(nextId), name);
    });
  }
  return {update};
}
