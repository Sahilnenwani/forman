const SNOOZE_KEY = "foreman_snoozed";
const SCOPE_KEY = "foreman_needs_scope";
const INSIGHTS_EVERY_MS = 60000;
const BOARD_LIMIT = 5;
const MERGED_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const PALETTE_LIMIT = 12;

const ATTENTION_KINDS = {
  question: { label: "Question", tone: "ask" },
  message: { label: "Message", tone: "ask" },
  merge: { label: "Ready to merge", tone: "ok" },
  held: { label: "On hold", tone: "warn" },
  blocked: { label: "Needs you", tone: "warn" },
  failed: { label: "Run failed", tone: "bad" },
  staging: { label: "Staging failed", tone: "bad" },
  lessons: { label: "Lessons", tone: "quiet" },
};

const STOPS_MERGE = ["held", "blocked", "failed"];

const NEXT_STEPS = {
  question: "Answer the question below and the agent carries on.",
  message: "Read the outbound message in the Comms tab, then approve or reject it.",
  merge: "Everything passed. Merge the PR on GitHub.",
  failed: "Read the reason below, then retry the run or resolve it.",
  staging: "The staging check failed. The Staging tab shows what broke.",
};

const BOARD = [
  { id: "queued", label: "Queued" },
  { id: "building", label: "Building" },
  { id: "review", label: "In review" },
  { id: "you", label: "Needs you" },
  { id: "ready", label: "Ready to merge" },
  { id: "merged", label: "Merged, 7 days" },
];

const today = {
  keys: new Map(),
  boardOpen: new Set(),
  showSnoozed: false,
  openKey: null,
  insights: null,
  insightsAt: 0,
  insightsBusy: false,
  retrying: new Set(),
  palette: [],
  paletteIdx: 0,
};

function changed(section, value) {
  const key = JSON.stringify(value);
  if (today.keys.get(section) === key) return false;
  today.keys.set(section, key);
  return true;
}

function minuteNow() {
  return Math.floor(Date.now() / 60000);
}

function button(text, className, onClick) {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function readSnoozed() {
  try {
    const saved = JSON.parse(localStorage.getItem(SNOOZE_KEY) || "{}");
    return Object.fromEntries(Object.entries(saved).filter(([, until]) => Number(until) > Date.now()));
  } catch {
    return {};
  }
}

function writeSnoozed(map) {
  try {
    localStorage.setItem(SNOOZE_KEY, JSON.stringify(map));
  } catch {
    notice("This browser does not allow saving, so nothing was snoozed.");
  }
}

function tomorrowMorning() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(8, 0, 0, 0);
  return d.getTime();
}

function setSnoozed(item, on) {
  const map = readSnoozed();
  if (on) map[item.key] = tomorrowMorning();
  else delete map[item.key];
  writeSnoozed(map);
  today.openKey = null;
  if (on) notice("Snoozed until 08:00 tomorrow in this browser.");
  if (view.state) renderAttentionViews(view.state);
}

function readScope() {
  try {
    return localStorage.getItem(SCOPE_KEY) === "all" ? "all" : "mine";
  } catch {
    return "mine";
  }
}

function setScope(scope) {
  try {
    localStorage.setItem(SCOPE_KEY, scope);
  } catch {
    notice("This browser does not allow saving, so the list did not change.");
  }
  today.openKey = null;
  if (view.state) renderAttentionViews(view.state);
}

function itemsInScope(state, scope) {
  const all = state.attention || [];
  return scope === "all" ? all : all.filter((i) => i.owner !== "other");
}

function splitAttention(state, scope = readScope()) {
  const snoozed = readSnoozed();
  const all = itemsInScope(state, scope);
  return { active: all.filter((i) => !snoozed[i.key]), snoozed: all.filter((i) => snoozed[i.key]) };
}

function urgentCount(state, scope = readScope()) {
  return splitAttention(state, scope).active.filter((i) => i.kind !== "lessons").length;
}

function renderNeedYou(state) {
  const n = urgentCount(state);
  const badge = $("today-badge");
  badge.textContent = n > 0 ? String(n) : "";
  badge.setAttribute("aria-label", n > 0 ? `${n} need you` : "");
  $("need-you").hidden = n === 0;
  $("need-you-text").textContent = n === 1 ? "1 thing needs you" : `${n} things need you`;
  document.title = n > 0 ? `(${n}) Foreman` : "Foreman";
}

function openRunTab(run, tab) {
  openRun(run);
  setRunTab(tab);
}

async function retryFromToday(item) {
  if (!canAct()) return notice("Unlock with the dashboard token to retry runs.");
  today.retrying.add(item.run);
  renderToday(view.state);
  try {
    const res = await post(`/api/runs/${encodeURIComponent(item.run)}/retry`, {});
    notice(res.queued ? `${item.ticket} is queued at #${res.position}.` : `Retrying ${item.ticket}.`);
  } catch (err) {
    notice(`Could not retry ${item.ticket}: ${err.message}`, true);
  }
  today.retrying.delete(item.run);
  await refresh();
}

function prLink(pr, text, className) {
  const href = httpUrl(pr);
  if (!href) return null;
  const a = el("a", className, text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

function retryAction(item) {
  if (!view.state.canStart) return null;
  const busy = today.retrying.has(item.run);
  const b = button(busy ? "Starting..." : "Retry run", "primary small", () => retryFromToday(item));
  b.disabled = busy || !canAct();
  if (!canAct()) b.title = "Unlock with the dashboard token first";
  return b;
}

function messageAction(item) {
  const comm = (view.state.pendingComms || []).find((c) => String(c.id) === item.ref);
  return comm ? button("Read message", "primary small", () => openPendingComm(comm)) : null;
}

const MAIN_ACTION = {
  question: () => null,
  message: messageAction,
  merge: (item) => prLink(item.pr, "Merge on GitHub ↗", "button go small"),
  held: () => button("Open rules", "primary small", () => showPage("rules")),
  blocked: (item) => prLink(item.pr, "Open PR ↗", "button primary small"),
  failed: retryAction,
  staging: (item) => (item.run ? button("See what broke", "primary small", () => openRunTab(item.run, "staging")) : null),
  lessons: () => button("Review lessons", "ghost small", () => openAnalyzer(null)),
};

function snoozeButton(item, snoozed) {
  if (snoozed) return button("Bring back", "ghost small", () => setSnoozed(item, false));
  const b = button("Snooze", "ghost small", () => setSnoozed(item, true));
  b.title = "Hide until 08:00 tomorrow, in this browser only";
  return b;
}

function attentionActions(item, snoozed) {
  const row = el("div", "td-actions");
  const main = MAIN_ACTION[item.kind](item);
  if (main) row.append(main);
  if (item.kind === "blocked" && item.run) row.append(button("Ticket limits", "ghost small", () => openRunTab(item.run, "rules")));
  if (item.run) row.append(button("Open ticket", "ghost small", () => openRun(item.run)));
  row.append(snoozeButton(item, snoozed));
  return row;
}

function isOpenItem(item, active) {
  if (today.openKey === null) return active.length > 0 && active[0].key === item.key;
  return today.openKey === item.key;
}

function toggleItem(item, open) {
  today.openKey = open ? "" : item.key;
  renderToday(view.state);
  const head = [...document.querySelectorAll(".td-item-head")].find((b) => b.dataset.key === item.key);
  if (head) head.focus({ preventScroll: true });
}

function itemSummary(item) {
  const info = item.ticket ? ticketInfoFor(item.ticket) : null;
  return info && info.title ? info.title : item.text;
}

function ownerLabel(item) {
  if (item.owner === "unknown") return "Owner unknown";
  if (readScope() === "mine" || !item.ticket) return "";
  return item.owner === "me" ? "You" : item.ownerName || "Someone else";
}

function attentionHead(item, open) {
  const meta = ATTENTION_KINDS[item.kind];
  const head = button("", "td-item-head", () => toggleItem(item, open));
  head.dataset.key = item.key;
  head.setAttribute("aria-expanded", String(open));
  const age = el("span", "td-age", ago(item.since));
  age.title = `Since ${dateTime(item.since)}`;
  const side = el("span", "td-item-side");
  side.append(el("span", "td-owner", ownerLabel(item)), age);
  head.append(el("span", `td-kind t-${meta.tone}`, meta.label), el("span", "td-ticket", item.ticket || ""), el("span", "td-title", itemSummary(item)), side);
  return head;
}

function attentionBody(item) {
  const question = item.kind === "question" ? (view.state.openQuestions || []).find((q) => q.id === item.ref) : null;
  if (question) return [askCard(question)];
  const nodes = [el("p", "td-text", item.text)];
  if (item.more.length > 0) {
    const list = el("ul", "td-more");
    list.append(...item.more.map((text) => el("li", "", text)));
    nodes.push(list);
  }
  return nodes;
}

function attentionNode(item, snoozed, open) {
  const li = el("li", `td-item${snoozed ? " snoozed" : ""}${open ? " open" : ""}`);
  li.append(attentionHead(item, open));
  if (!open) return li;
  const body = el("div", "td-item-body");
  if (item.pr) body.append(el("span", "td-pr", prShort(item.pr)));
  body.append(...attentionBody(item), attentionActions(item, snoozed));
  li.append(body);
  return li;
}

function isTypingIn(node) {
  const active = document.activeElement;
  return Boolean(active && ["TEXTAREA", "SELECT"].includes(active.tagName) && node.contains(active));
}

function allClear(state) {
  const others = urgentCount(state, "all") - urgentCount(state);
  const li = el("li", "td-clear");
  li.append(el("strong", "", "Nothing needs you"), el("span", "", others > 0 ? `${many(others, "thing")} on other people's tickets. Press Everyone to see them.` : "Foreman will put questions, blocked PRs and failures here."));
  return li;
}

function renderScope(state) {
  const scope = readScope();
  for (const b of $("td-scope").querySelectorAll("button")) {
    const on = b.dataset.scope === scope;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
    b.textContent = `${b.dataset.label} ${urgentCount(state, b.dataset.scope)}`;
  }
}

function renderAttention(state) {
  renderScope(state);
  const list = $("td-attention");
  if (isTypingIn(list)) return;
  const { active, snoozed } = splitAttention(state);
  const titles = active.concat(snoozed).map((i) => (i.ticket && ticketInfoFor(i.ticket) ? ticketInfoFor(i.ticket).title : ""));
  if (!changed("attention", [readScope(), urgentCount(state, "all"), active, snoozed, titles, today.showSnoozed, today.openKey, [...today.retrying], canAct(), state.canStart, canRedirect(), minuteNow()])) return;
  const shown = active.map((item) => attentionNode(item, false, isOpenItem(item, active)));
  if (shown.length === 0) shown.push(allClear(state));
  if (today.showSnoozed) shown.push(...snoozed.map((item) => attentionNode(item, true, isOpenItem(item, active))));
  list.replaceChildren(...shown);
  const toggle = $("td-snoozed");
  toggle.hidden = snoozed.length === 0;
  toggle.textContent = today.showSnoozed ? "Hide snoozed" : `${snoozed.length} snoozed, show`;
  toggle.setAttribute("aria-expanded", String(today.showSnoozed));
}

function headline(state) {
  if (state.control.halted) return "Foreman is stopped";
  if (setupBlocksStart(state)) return "Finish setup to begin";
  const n = urgentCount(state);
  const live = state.runs.filter((r) => r.status === "running").length;
  const needs = n > 0 ? `${many(n, "thing")} need${n === 1 ? "s" : ""} you` : "Nothing needs you";
  return live > 0 ? `${needs}, ${many(live, "run")} in progress` : needs;
}

function subline(state) {
  if (state.control.halted) return `${state.control.reason || "Stopped by hand"}. Press Resume to carry on.`;
  const held = itemsInScope(state, readScope()).filter((i) => i.kind === "held");
  if (held.length > 0) return `${many(held.length, "piece")} of work on hold: ${held[0].text}`;
  if (setupBlocksStart(state)) return "Follow the steps under Get started.";
  return scheduleSummary(state.schedule);
}

function setupBlocksStart(state) {
  return setupUnfinished() && urgentCount(state) === 0 && !state.runs.some((r) => r.status === "running");
}

function scheduleSummary(schedule) {
  if (!schedule) return "The scheduler is not running. Start runs by hand.";
  if (schedule.runningPass || schedule.checkingPrs) return "Checking PRs right now.";
  const at = schedule.nextWatchAt || schedule.nextAt;
  if (!at) return "No check is planned.";
  if (Date.parse(at) <= Date.now()) return `The ${time(at)} PR check has not started yet.`;
  return `Next PR check at ${time(at)}. ${schedule.manual ? "New tickets start by hand." : "New tickets start on their own."}`;
}

function renderTodayHead(state) {
  $("td-headline").textContent = headline(state);
  $("td-sub").textContent = subline(state);
  const check = $("td-check");
  check.disabled = $("sched-run-now").disabled;
  check.title = runNowTitle(state, state.schedule);
}

function liveNode(run) {
  const li = el("li");
  const b = button("", "td-live", () => openRun(run.id));
  const top = el("span", "td-live-top");
  const started = (run.rounds || []).find((r) => r.id === run.liveRound) || run;
  top.append(el("span", "td-dot"), el("span", "td-ticket", run.ticket), el("span", "td-age", duration({ startedAt: started.startedAt, endedAt: null })));
  b.append(top, el("span", "td-live-step", view.nowByRun.get(run.liveRound || run.id) || run.detail || "Working"));
  li.append(b);
  return li;
}

function waitingNode(item) {
  const li = el("li");
  const b = button("", "td-live is-waiting", () => item.parent && openRun(item.parent));
  b.disabled = !item.parent;
  const top = el("span", "td-live-top");
  top.append(el("span", "td-dot"), el("span", "td-ticket", item.ticket), el("span", "td-age", waitedFor(item)));
  b.append(top, el("span", "td-live-step", `${waitName(item)} waiting for a free slot`));
  li.append(b);
  return li;
}

function renderLive(state) {
  const live = state.runs.filter((r) => r.status === "running");
  const waiting = state.waiting || [];
  const { active, limit } = activeSlotInfo(state);
  $("td-slots").textContent = `${active} of ${limit} slots in use`;
  if (!changed("live", [live.map((r) => [r.id, r.liveRound, view.nowByRun.get(r.liveRound || r.id)]), waiting, minuteNow()])) return;
  const nodes = [...live.map(liveNode), ...waiting.map(waitingNode)];
  if (nodes.length === 0) nodes.push(el("li", "calm", "No agent is running."));
  $("td-live").replaceChildren(...nodes);
}

function mergedAt(run) {
  const times = (run.remaining || []).filter((s) => s.state === "merged").map((s) => s.since || s.at).sort();
  return times[times.length - 1] || null;
}

function stageOf(run, item) {
  if (run.status === "running") return "building";
  if (waitingFollowUp(run)) return "queued";
  if (item && item.kind === "merge") return "ready";
  if (item) return "you";
  if (isMergedRun(run)) return Date.now() - Date.parse(mergedAt(run) || run.startedAt) < MERGED_DAYS_MS ? "merged" : null;
  return effectiveStatus(run) === "review" ? "review" : null;
}

function boardCards(state) {
  const columns = Object.fromEntries(BOARD.map((c) => [c.id, []]));
  const byTicket = new Map();
  for (const item of state.attention || []) {
    const known = byTicket.get(item.ticket);
    const outranks = known && known.kind === "merge" && STOPS_MERGE.includes(item.kind);
    if (item.ticket && (!known || outranks)) byTicket.set(item.ticket, item);
  }
  for (const item of state.queue || []) columns.queued.push({ ticket: item.ticket, run: null, note: (item.repos || []).map(repoName).join(", ") });
  for (const run of latestRunByTicket(state.runs.filter((r) => r.kind === "ticket")).values()) {
    const item = byTicket.get(run.ticket);
    const stage = stageOf(run, item);
    if (stage) columns[stage].push({ ticket: run.ticket, run: run.id, note: boardNote(run, stage, item) });
  }
  return columns;
}

function boardNote(run, stage, item) {
  if (stage === "building") return `started ${ago(run.startedAt)}`;
  if (stage === "queued") return `${waitName(waitingFollowUp(run)).toLowerCase()} waiting`;
  if (stage === "merged") return ago(mergedAt(run) || run.startedAt);
  if (item) return ATTENTION_KINDS[item.kind].label;
  const left = blockerCount(run);
  return left > 0 ? `${left} left` : "waiting";
}

function boardCard(card) {
  const li = el("li");
  const info = ticketInfoFor(card.ticket);
  const b = button("", "td-card", () => card.run && openRun(card.run));
  b.disabled = !card.run;
  const top = el("span", "td-card-top");
  top.append(el("span", "td-ticket", card.ticket), el("span", "td-age", card.note));
  b.append(top);
  if (info && info.title) {
    b.append(el("span", "td-card-title", info.title));
    b.title = info.title;
  }
  li.append(b);
  return li;
}

function toggleColumn(id) {
  if (today.boardOpen.has(id)) today.boardOpen.delete(id);
  else today.boardOpen.add(id);
  renderBoard(view.state);
}

function boardColumn(column, cards) {
  const box = el("section", `td-col ${column.id}`);
  const head = el("div", "td-col-head");
  head.append(el("h3", "", column.label), el("span", "td-col-count", cards.length));
  const open = today.boardOpen.has(column.id);
  const list = el("ol", "td-col-list");
  list.append(...cards.slice(0, open ? cards.length : BOARD_LIMIT).map(boardCard));
  box.append(head, list);
  const extra = cards.length - BOARD_LIMIT;
  if (extra > 0) box.append(button(open ? "Show fewer" : `${extra} more`, "ghost small td-col-more", () => toggleColumn(column.id)));
  return box;
}

function renderBoard(state) {
  const columns = boardCards(state);
  const titles = Object.values(columns).flat().map((c) => (ticketInfoFor(c.ticket) || {}).title);
  if (!changed("board", [columns, titles, [...today.boardOpen]])) return;
  $("td-board").replaceChildren(...BOARD.map((c) => boardColumn(c, columns[c.id])));
}

async function loadInsights() {
  if (today.insightsBusy || Date.now() - today.insightsAt < INSIGHTS_EVERY_MS) return;
  today.insightsBusy = true;
  try {
    today.insights = await getJson("/api/insights");
    renderInsights();
  } catch (err) {
    if (!today.insights) $("td-tiles").replaceChildren(el("p", "calm", `Could not load the figures: ${err.message}`));
  }
  today.insightsAt = Date.now();
  today.insightsBusy = false;
}

function percent(value) {
  return `${Math.round(value * 100)}%`;
}

function hoursText(value) {
  return value < 48 ? `${value.toFixed(1)}h` : `${(value / 24).toFixed(1)}d`;
}

const TILES = [
  { key: "mergedTickets", label: "Tickets merged", format: String },
  { key: "costPerTicketUsd", label: "Cost per merged ticket", format: (n) => money(n) },
  { key: "medianHoursToMerge", label: "Typical time to merge", format: hoursText },
  { key: "cleanShare", label: "Merged with no rework", format: percent },
  { key: "reworkShare", label: "Spend on rework", format: percent },
];

function tileBefore(tile, previous) {
  const value = previous ? previous[tile.key] : null;
  return value === null || value === undefined ? "No earlier figure" : `${tile.format(value)} in the 14 days before`;
}

function tileNode(tile, data) {
  const value = data.current[tile.key];
  const box = el("div", "td-tile");
  box.append(el("dt", "", tile.label), el("dd", "", value === null ? "None yet" : tile.format(value)), el("dd", "td-tile-sub", tileBefore(tile, data.previous)));
  return box;
}

function dayName(day) {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}

function showTip(chart, slot, text) {
  const tip = chart.querySelector(".td-tip");
  tip.textContent = text;
  tip.hidden = false;
  const half = tip.offsetWidth / 2;
  const center = slot.offsetLeft + slot.offsetWidth / 2;
  tip.style.left = `${Math.min(chart.clientWidth - half, Math.max(half, center))}px`;
}

function barSlot(chart, point, top, spec) {
  const value = point[spec.key];
  const slot = el("div", "td-slot");
  const bar = el("div", "td-bar");
  bar.style.height = `${top > 0 ? (value / top) * 100 : 0}%`;
  slot.append(bar);
  slot.addEventListener("pointerenter", () => showTip(chart, slot, `${dayName(point.day)}: ${spec.format(value)}`));
  return slot;
}

function barChart(days, spec) {
  const figure = el("figure", `td-chart ${spec.key}`);
  const top = Math.max(...days.map((d) => d[spec.key]));
  const caption = el("figcaption");
  caption.append(el("span", "", spec.title), el("span", "td-chart-max", top > 0 ? `highest day ${spec.format(top)}` : "none yet"));
  const plot = el("div", "td-plot");
  const tip = el("div", "td-tip");
  tip.hidden = true;
  plot.append(...days.map((d) => barSlot(plot, d, top, spec)), tip);
  plot.addEventListener("pointerleave", () => { tip.hidden = true; });
  plot.setAttribute("role", "img");
  plot.setAttribute("aria-label", `${spec.title}, last 14 days. The table below has every value.`);
  const axis = el("div", "td-axis");
  axis.append(el("span", "", dayName(days[0].day)), el("span", "", "Today"));
  figure.append(caption, plot, axis);
  return figure;
}

const CHARTS = [
  { key: "merged", title: "Tickets merged per day", format: (n) => many(n, "ticket") },
  { key: "spentUsd", title: "Spend per day", format: (n) => money(n) },
];

function tableRow(cells, tag) {
  const tr = el("tr");
  tr.append(...cells.map((text) => el(tag, "", text)));
  return tr;
}

function renderInsights() {
  const data = today.insights;
  if (!data || !changed("insights", data)) return;
  $("td-tiles").replaceChildren(...TILES.map((t) => tileNode(t, data)));
  $("td-charts").replaceChildren(...CHARTS.map((c) => barChart(data.days, c)));
  const rows = [...data.days].reverse().map((d) => tableRow([dayName(d.day), d.merged, money(d.spentUsd)], "td"));
  $("td-table").replaceChildren(tableRow(["Day (UTC)", "Merged", "Spend"], "th"), ...rows);
}

function renderToday(state) {
  if (view.page !== "today" || !state) return;
  renderTodayHead(state);
  renderSetupCard(state);
  renderAttention(state);
  renderLive(state);
  renderBoard(state);
  loadInsights();
}

function renderAttentionViews(state) {
  renderNeedYou(state);
  renderToday(state);
}

function latestAttention(run) {
  const items = ((view.state && view.state.attention) || []).filter((i) => i.run === run.id);
  const first = items[0] || null;
  if (!first || first.kind !== "merge") return first;
  return items.find((i) => STOPS_MERGE.includes(i.kind)) || first;
}

function firstLeft(run) {
  return (run.remaining || []).flatMap((s) => s.left || [])[0] || null;
}

function idleStep(run) {
  if (isMergedRun(run)) return { tone: "ok", text: "Merged. Nothing left to do." };
  const left = firstLeft(run);
  if (!left) return null;
  return { tone: "quiet", text: `${left.who === "agent" ? "Foreman will handle" : "Waiting on"}: ${left.text}` };
}

function nextStep(run) {
  if (run.status === "running") return { tone: "live", text: view.nowByRun.get(run.liveRound || run.id) || "The agent is working on it." };
  const waiting = waitingFollowUp(run);
  if (waiting) return { tone: "warn", text: `${waitName(waiting)} is waiting for a free slot and starts by itself.` };
  const item = latestAttention(run);
  if (!item) return idleStep(run);
  return { tone: ATTENTION_KINDS[item.kind].tone, text: NEXT_STEPS[item.kind] || item.text };
}

function renderNextStep(run) {
  const box = $("d-next");
  const step = nextStep(run);
  box.hidden = !step;
  if (!step) return;
  box.className = `rd-next t-${step.tone}`;
  $("d-next-text").textContent = step.text;
}

function paletteTickets() {
  const latest = latestRunByTicket((view.state && view.state.runs) || []);
  return [...latest.values()].map((run) => {
    const info = ticketInfoFor(run.ticket);
    const title = info && info.title ? info.title : repoName(run.repo);
    return { group: "Ticket", name: run.ticket, hint: title, note: statusLabel(effectiveStatus(run)), run: () => openRun(run.id) };
  });
}

function palettePages() {
  return PAGES.map((page) => ({ group: "Page", name: page[0].toUpperCase() + page.slice(1), hint: "", note: "", run: () => showPage(page) }));
}

function paletteActions() {
  const list = [{ group: "Action", name: "Switch light or dark theme", hint: "", note: "", run: () => $("theme-toggle").click() }];
  if (!$("sched-run-now").disabled) list.push({ group: "Action", name: "Check PRs now", hint: "", note: "", run: triggerScheduleRunNow });
  if (!$("open-start").hidden && !$("open-start").disabled) list.push({ group: "Action", name: "Start a run", hint: "", note: "", run: () => $("open-start").click() });
  if (!canAct() && view.state && view.state.controlsEnabled) list.push({ group: "Action", name: "Unlock controls", hint: "", note: "", run: openTokenPop });
  return list;
}

function paletteMatches(query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const all = terms.length > 0 ? [...paletteTickets(), ...palettePages(), ...paletteActions()] : [...paletteActions(), ...palettePages(), ...paletteTickets()];
  return all.filter((item) => terms.every((t) => `${item.group} ${item.name} ${item.hint} ${item.note}`.toLowerCase().includes(t))).slice(0, PALETTE_LIMIT);
}

function runPaletteItem(item) {
  $("palette").close();
  item.run();
}

function paletteOption(item, index) {
  const li = el("li", index === today.paletteIdx ? "on" : "");
  li.id = `palette-${index}`;
  li.setAttribute("role", "option");
  li.setAttribute("aria-selected", String(index === today.paletteIdx));
  li.append(el("span", "pal-group", item.group), el("span", "pal-name", item.name), el("span", "pal-hint", item.hint), el("span", "pal-note", item.note));
  li.addEventListener("click", () => runPaletteItem(item));
  return li;
}

function renderPalette() {
  const list = $("palette-list");
  list.replaceChildren(...today.palette.map(paletteOption));
  $("palette-none").hidden = today.palette.length > 0;
  $("palette-input").setAttribute("aria-activedescendant", today.palette.length > 0 ? `palette-${today.paletteIdx}` : "");
  const on = list.querySelector(".on");
  if (on) on.scrollIntoView({ block: "nearest" });
}

function searchPalette() {
  today.palette = paletteMatches($("palette-input").value);
  today.paletteIdx = 0;
  renderPalette();
}

function openPalette() {
  if (document.querySelector("dialog[open]")) return;
  $("palette-input").value = "";
  searchPalette();
  $("palette").showModal();
  $("palette-input").focus();
}

function movePalette(step) {
  const n = today.palette.length;
  if (n === 0) return;
  today.paletteIdx = (today.paletteIdx + step + n) % n;
  renderPalette();
}

function paletteKeys(event) {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    movePalette(event.key === "ArrowDown" ? 1 : -1);
  }
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    const item = today.palette[today.paletteIdx];
    if (item) runPaletteItem(item);
  }
}

function bindToday() {
  $("need-you").addEventListener("click", () => showPage("today"));
  $("td-check").addEventListener("click", triggerScheduleRunNow);
  $("td-snoozed").addEventListener("click", () => {
    today.showSnoozed = !today.showSnoozed;
    renderToday(view.state);
  });
  for (const b of $("td-scope").querySelectorAll("button")) b.addEventListener("click", () => setScope(b.dataset.scope));
  $("td-jump").addEventListener("click", openPalette);
  $("palette-input").addEventListener("input", searchPalette);
  $("palette-input").addEventListener("keydown", paletteKeys);
  bindDialogBackdrop($("palette"), () => $("palette").close());
  document.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if ($("palette").open) $("palette").close();
    else openPalette();
  });
}
