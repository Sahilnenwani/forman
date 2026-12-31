const TOKEN_KEY = "foreman-token";
const MAX_ROWS = 500;
const HIDDEN_FIELDS = new Set(["at", "event", "run", "id"]);
const NOTICE_MS = 8000;
const SEARCH_DELAY_MS = 250;
const MAX_SEARCH_RESULTS = 200;
const REVIEWING_WINDOW_MS = 10 * 60_000;
const RULES_HINT = "Edit the YAML, press Check to preview changes and errors, then Save. The worker picks up saved rules on its next pass.";
const KIND_LABEL = { understanding: "Understanding", purpose: "Purpose", decision: "Decision", note: "Note", approval: "Approval", question: "Question", answer: "Answer", review: "Review", finding: "Finding", verdict: "Verdict" };
const AGENT_LABEL = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", gemini: "Gemini", agy: "Antigravity" };
const COORD_KINDS = new Set(["review", "finding", "verdict"]);
const SOURCE_LABEL = { agent: "agent", linear: "Linear", github: "GitHub", dashboard: "dashboard", foreman: "Foreman" };
const RELOAD_EVENTS = /^(agent\.journal|question\.|run\.(start|end|waiting_for_slot|wait_cancelled)|control\.|runner\.pr_opened|pr\.opened|supervisor\.|watcher\.review_end|watcher\.pr_merged|watcher\.moved_to_qa|ticket\.status_updated|queue\.|schedule\.|chat\.|staging\.)/;
const SEVERITY_LABEL = { info: "Tip", watch: "Watch", warn: "Warning", stop: "Rule broken" };
const SIGNAL_LABEL = { repeat: "Repeating itself", failing: "Same command failing", cycle: "Going in circles", "no-edits": "No file changes", "blocked-path": "Blocked file edited", "forbidden-command": "Forbidden command", judge: "Judge", tip: "Faster way" };
const VERDICT_LABEL = { good: "Good run", mixed: "Mixed run", poor: "Poor run" };
const CHECK_LABEL = { on_track: "on track", stuck: "stuck", off_track: "off track", rule_broken: "rule broken" };
const MODE_LABEL = { off: "off", watch: "watching", stop: "enforcing" };
const PR_EVENTS = new Set(["runner.pr_opened", "pr.opened"]);
const WAIT_NAME = { chat: "Rework", fix: "Review fix", staging: "Staging check", ticket: "New run" };
const CHAT_NAME = { rework: "Rework", staging: "Staging check", ask: "Answer" };
const CHAT_WORK = { rework: "Reworking the PR", staging: "Testing on staging", ask: "Reading the code to answer you" };
const END_STEP = { running: ["Done", ""], waiting: ["Waiting", ""], review: ["In review", "review"], merged: ["Merged", "merged"], done: ["Done", "finished"], question: ["Needs you", "asked"], failed: ["Failed", "failed"], stopped: ["Stopped", "stopped"] };
const HERO_STATE = { running: "Running", waiting: "Waiting for a slot", review: "In review", merged: "Merged", done: "Done", failed: "Failed", stopped: "Stopped", question: "Needs you" };
const HERO_FALLBACK = { running: "Working on it now.", review: "Pull request open. Marked done once GitHub says it is ready to merge.", merged: "Pull request merged.", done: "Finished.", failed: "Failed with no reason recorded.", stopped: "Stopped.", question: "Waiting for your answer." };
const AZ_STATE_LABEL = { off: "Off", asleep: "Not running", reviewing: "Reviewing", watching: "Watching", queued: "Queued", idle: "Idle" };
const AZ_STEPS = ["watch", "review", "learn", "apply"];
const AZ_STEP_ON = { watching: "watch", reviewing: "review", queued: "review" };
const AZ_READ_LABEL = { done: "Read", pending: "To read", failed: "Tried to read" };
const AZ_SOURCES_SHOWN = 4;
const PROBLEM_LABEL = { info: "Note", warn: "Warning" };
const WHO_LABEL = { agent: "Agent", you: "You", wait: "Waiting" };
const PAGES = ["today", "tickets", "runs", "activity", "analytics", "analyzer", "architecture", "rules", "settings"];
const MODEL_SELECTS = {
  codingModel: { select: "st-coding-model", custom: "st-coding-model-custom", nullable: true },
  fallbackModel: { select: "st-fallback-model", custom: "st-fallback-model-custom", nullable: true },
  orchestratorPlanModel: { select: "st-orch-plan-model", custom: "st-orch-plan-model-custom", nullable: false },
  orchestratorComplexModel: { select: "st-orch-complex-model", custom: "st-orch-complex-model-custom", nullable: false },
  orchestratorExecuteModel: { select: "st-orch-exec-model", custom: "st-orch-exec-model-custom", nullable: false },
  orchestratorTriageModel: { select: "st-orch-triage-model", custom: "st-orch-triage-model-custom", nullable: false },
  mapsModel: { select: "st-maps-model", custom: "st-maps-model-custom", nullable: true },
  judgeModel: { select: "st-judge-model", custom: "st-judge-model-custom", nullable: false },
  reviewModel: { select: "st-review-model", custom: "st-review-model-custom", nullable: false },
  repoPickerModel: { select: "st-picker-model", custom: "st-picker-model-custom", nullable: false },
};

const view = {
  state: null,
  source: null,
  askedToUnlock: false,
  detail: null,
  selectedRun: null,
  filter: "all",
  page: "today",
  rtab: "timeline",
  tlPr: "all",
  stepFilters: new Map(),
  live: false,
  loadFailed: false,
  lessonsKey: "",
  analyzerKey: "",
  azFocus: null,
  azOpen: new Set(),
  runsKey: "",
  asksKey: "",
  findingsKey: "",
  leftKey: "",
  drafts: new Map(),
  nowByRun: new Map(),
  openTickets: new Set(),
  openedFor: null,
  detailTimer: null,
  noticeTimer: null,
  couldAct: false,
  historyNodes: new Map(),
  openSteps: new Map(),
  search: "",
  searchResults: null,
  searchTimer: null,
  searchSeq: 0,
  rulesBase: "",
  rulesSaved: "",
  rulesChecked: null,
  ticketRulesTicket: null,
  ticketRulesOverridden: false,
  ticketRulesBase: "",
  ticketRulesSaved: "",
  ticketRulesChecked: null,
  codingScope: "global",
  codingBase: "",
  codingSaved: "",
  settingsBase: "",
  settingsSaved: "",
  settingsTab: "models",
  vaultData: null,
  mcpData: null,
  skillsData: null,
  archList: null,
  archSelected: null,
  archDetail: null,
  archTab: "overview",
  archSugFilter: "all",
  editingSecret: null,
  editingMcp: null,
  editingSkill: null,
  mcpRemovedSecrets: new Set(),
  openActions: new Set(),
  actionCache: new Map(),
  seen: new Map(),
  linearStatuses: [],
  linearUsers: [],
  linearFetched: new Map(),
  linearCanUpdate: true,
  linearBusy: false,
  retryingRun: null,
  scheduleData: null,
  scheduleBase: "",
  chatMode: "ask",
  chatKey: "",
  stagingKey: "",
};

function $(id) {
  return document.getElementById(id);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function httpUrl(value) {
  try {
    const parsed = new URL(String(value));
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function webLink(className, text, url) {
  const safe = httpUrl(url);
  if (!safe) return el("span", className, text);
  const link = el("a", className, text);
  link.href = safe;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function takeFresh(kind, ids) {
  const seen = view.seen.get(kind);
  if (!seen) {
    view.seen.set(kind, new Set(ids));
    return new Set();
  }
  const fresh = new Set(ids.filter((id) => !seen.has(id)));
  for (const id of fresh) seen.add(id);
  return fresh;
}

function markFresh(node, fresh, id) {
  if (fresh.has(id)) node.classList.add("fresh");
  return node;
}

function readToken() {
  try {
    return sessionStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

function saveToken(value) {
  try {
    sessionStorage.setItem(TOKEN_KEY, value);
  } catch {
    return;
  }
}

function notice(text, keep = false) {
  const box = $("notice");
  if (box.textContent !== text) box.textContent = text;
  clearTimeout(view.noticeTimer);
  if (text && !keep) view.noticeTimer = setTimeout(() => notice(""), NOTICE_MS);
}

function canAct() {
  return Boolean(view.state && view.state.controlsEnabled && readToken());
}

let opening = null;

async function askReadSession() {
  const res = await fetch("/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Dashboard-Token": readToken() },
    body: "{}",
  });
  if (res.status === 401) saveToken("");
  const data = await res.json().catch(() => ({}));
  return res.ok ? "" : data.error || `request failed (${res.status})`;
}

function openReadSession() {
  opening ??= askReadSession().finally(() => (opening = null));
  return opening;
}

async function fetchRead(path, init) {
  const res = await fetch(path, init);
  if (res.status !== 401) return res;
  if (!readToken() || (await openReadSession())) {
    askToUnlock();
    return res;
  }
  return fetch(path, init);
}

function askToUnlock() {
  if (view.askedToUnlock) return;
  view.askedToUnlock = true;
  showLocked();
  openTokenPop();
}

function showLocked() {
  $("duty-text").textContent = "Locked";
  $("td-headline").textContent = "Locked";
  $("td-sub").textContent = "Enter the dashboard token to see anything.";
}

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Dashboard-Token": readToken() },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  if (changesSetup(path)) loadSetup();
  return data;
}

const liveReplies = new Map();

async function getLive(path) {
  const kept = liveReplies.get(path);
  const res = await fetchRead(path, kept ? { headers: { "If-None-Match": kept.etag } } : {});
  if (kept && res.status === 304) return { data: kept.data, changed: false };
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  liveReplies.set(path, { etag: res.headers.get("ETag"), data });
  return { data, changed: true };
}

async function getJson(path) {
  const res = await fetchRead(path);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

function time(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit" });
}

function longTime(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleTimeString([], { hour12: false });
}

function isToday(iso) {
  return new Date(iso).toDateString() === new Date().toDateString();
}

function dateTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time(iso)}`;
}

function when(iso) {
  if (!iso) return "";
  return isToday(iso) ? longTime(iso) : dateTime(iso);
}

function ago(iso) {
  const secs = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function formatSeconds(secs) {
  const safe = Math.max(0, Math.round(secs));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  if (mins < 60) return safe % 60 ? `${mins}m ${safe % 60}s` : `${mins}m`;
  return mins % 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${Math.floor(mins / 60)}h`;
}

function runSeconds(run) {
  const end = run.endedAt ? Date.parse(run.endedAt) : Date.now();
  return Math.max(0, (end - Date.parse(run.startedAt)) / 1000);
}

function duration(run) {
  return formatSeconds(runSeconds(run));
}

function totalGroupSeconds(run) {
  const base = runSeconds(run.self || run);
  const extra = (run.rounds || []).reduce((sum, r) => sum + runSeconds(r), 0);
  return base + extra;
}

function repoList(repo) {
  return String(repo || "").split(",").map((r) => r.trim().split("/").pop()).filter(Boolean);
}

function repoName(repo) {
  return repoList(repo).join(", ");
}

function prUrls(pr) {
  return String(pr || "").split(/\s+/).filter((u) => u.startsWith("https://"));
}

function prShort(url) {
  const match = url.match(/\/([^/]+)\/pull\/(\d+)/);
  return match ? `${match[1]} #${match[2]}` : url;
}

function money(value) {
  return `$${Number(value || 0).toFixed(2)}`;
}

function many(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function statusLabel(status) {
  if (status === "question") return "needs you";
  if (status === "review") return "in review";
  if (status === "merged") return "merged";
  return status;
}

function isMergedRun(run) {
  const urls = prUrls(run.pr);
  const rem = run.remaining || [];
  if (urls.length === 0 || rem.length < urls.length) return false;
  return rem.every((s) => s.state !== "open") && rem.some((s) => s.state === "merged");
}

function hasReadyOpenPr(run) {
  const urls = prUrls(run.pr);
  if (urls.length === 0) return false;
  const rem = run.remaining || [];
  if (rem.length === 0) return false;
  return rem.some((s) => s.state === "open") && rem.every((s) => s.state !== "open" || s.ready);
}

function waitName(item) {
  return WAIT_NAME[item.kind] || "Run";
}

function waitingFollowUp(run, state = view.state) {
  return ((state && state.waiting) || []).find((w) => w.parent === run.id && w.kind !== "staging") || null;
}

function effectiveStatus(run) {
  if (run.status === "running") return "running";
  if (waitingFollowUp(run)) return "waiting";
  if (isMergedRun(run)) return "merged";
  if (run.status === "done" && hasReadyOpenPr(run)) return "review";
  return run.status;
}

function ticketInfoFor(ticket) {
  if (view.detail && view.detail.run && view.detail.run.ticket === ticket && view.detail.ticketInfo) {
    return view.detail.ticketInfo;
  }
  return view.state && view.state.ticketInfo ? view.state.ticketInfo[ticket] || null : null;
}

function statusesConfig(state = view.state) {
  return (state && state.statusesConfig) || {};
}

function isAfterMergeStatus(name) {
  const cfg = statusesConfig();
  const lower = String(name || "").toLowerCase();
  return [cfg.merged, cfg.deployed].some((s) => Boolean(s) && s.toLowerCase() === lower);
}

function linearStatusTone(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.includes("fail") || lower.includes("cancel") || lower.includes("duplicate")) return "linear-warn";
  if (isAfterMergeStatus(lower) || lower.includes("qa") || lower.includes("deploy")) return "linear-qa";
  if (lower === "done" || lower.includes("complete")) return "linear-done";
  if (lower.includes("review") || lower.includes("progress")) return "linear-review";
  return "linear-other";
}

function dayLabel(iso) {
  const d = new Date(iso);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (isToday(iso)) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function agentName(id) {
  return AGENT_LABEL[id] || id;
}

function setHash(hash) {
  try {
    history.replaceState(null, "", hash || location.pathname);
  } catch {
    location.hash = hash;
  }
}

function renderDuty(state) {
  const look = dutyLook(state);
  const duty = $("duty");
  duty.className = `duty ${look.tone}${view.live ? " live" : ""}`;
  const streamNote = view.live || state.control.halted ? "" : " · reconnecting";
  $("duty-text").textContent = `${look.text}${streamNote}`;
  duty.title = look.title || `Worker ${state.owner}`;
}

function dutyLook(state) {
  if (state.control.halted) return { tone: "bad", text: "Halted" };
  if (setupUnfinished()) return { tone: "warn", text: "Setup not finished" };
  if (state.schedule && state.schedule.manual) return { tone: "", text: "Manual", title: "Runs start only when you press Start." };
  return { tone: "ok", text: "On duty" };
}

function setGauge(id, used, cap, text) {
  const gauge = $(id);
  gauge.querySelector(".g-value").textContent = text;
  const fill = gauge.querySelector(".g-fill");
  fill.className = "g-fill";
  if (cap === null || cap === undefined || cap <= 0) {
    fill.style.setProperty("--fill", "0");
    return;
  }
  const ratio = Math.min(1, used / cap);
  fill.style.setProperty("--fill", ratio.toFixed(3));
  if (ratio >= 1) fill.classList.add("bad");
  else if (ratio >= 0.7) fill.classList.add("warn");
}

function ofCap(used, cap, format) {
  if (cap === null || cap === undefined || cap <= 0) return format(used);
  return `${format(used)} / ${format(cap)}`;
}

function renderGauges(state) {
  const g = state.guardrails;
  const u = state.usage;
  setGauge("g-spend", u.spentUsd, g.dailyCostCapUsd, ofCap(u.spentUsd, g.dailyCostCapUsd, money));
  setGauge("g-runs", u.runs, g.maxRunsPerDay, ofCap(u.runs, g.maxRunsPerDay, String));
  setGauge("g-fail", u.failuresInRow, g.haltAfterFailures, ofCap(u.failuresInRow, g.haltAfterFailures, String));
}

function renderBanner(state) {
  const banner = $("banner");
  const halted = state.control.halted;
  banner.hidden = !halted;
  if (!halted) return;
  const who = state.control.by ? ` by ${state.control.by}` : "";
  const at = state.control.at ? ` at ${dateTime(state.control.at)}` : "";
  $("banner-text").textContent = `Foreman is stopped${who}${at}: ${state.control.reason || "no reason given"}. No new runs or PR checks run until you resume.`;
  $("banner-resume").hidden = !canAct();
}

function renderProblem(state) {
  const box = $("problem");
  box.hidden = !state.problem || setupNeedsKeys();
  if (box.hidden) return;
  box.replaceChildren(el("strong", "", `Problem at ${dateTime(state.problem.at)}`), el("p", "", state.problem.text));
}

function closeTokenPop() {
  $("token-pop").hidden = true;
  $("token-toggle").setAttribute("aria-expanded", "false");
}

function openTokenPop() {
  $("token-pop").hidden = false;
  $("token-toggle").setAttribute("aria-expanded", "true");
  $("token").value = readToken();
  $("token").focus();
  $("token").select();
}

function renderToken(state) {
  const saved = Boolean(readToken());
  $("token-wrap").hidden = !state.controlsEnabled;
  $("token-toggle").hidden = saved;
  $("token-change").hidden = !saved;
  const halted = state.control.halted;
  $("halt").hidden = halted;
  $("resume").hidden = !halted;
  $("halt").disabled = !canAct();
  $("resume").disabled = !canAct();
  $("halt").title = canAct() ? "Stop every running agent" : "Unlock with the dashboard token first";
  $("resume").title = canAct() ? "Resume Foreman" : "Unlock with the dashboard token first";
  $("open-start").hidden = !state.canStart;
  $("open-start").disabled = !canAct() || halted;
  if (!canAct()) $("open-start").title = "Unlock with the dashboard token first";
  else if (halted) $("open-start").title = "Resume Foreman before starting a run";
  else $("open-start").title = "Pick a Linear ticket to work on";
}

function slotEffortText(orch, key) {
  const own = orch[key];
  if (own && own !== "auto") return `${own} effort`;
  if (orch.effort && orch.effort !== "auto") return `${orch.effort} effort`;
  return "auto effort";
}

function renderTeam(state) {
  const t = state.team;
  const chip = $("team");
  const orch = t.orchestrator;
  const modelText = orch ? "auto" : (t.writerModel || "default");
  const effortSuffix = !orch && t.effort && t.effort !== "auto" ? ` · ${t.effort}` : "";
  chip.replaceChildren(el("span", "who writer", agentName(t.writer)), el("span", "model-tag", `· ${modelText}${effortSuffix}`));
  chip.className = t.reviewer ? "team-chip paired" : "team-chip";
  if (t.reviewer) chip.append(el("span", "plus", "+"), el("span", "who reviewer", agentName(t.reviewer)));
  chip.title = orch
    ? `Orchestrator active: think with ${orch.planModel} (${slotEffortText(orch, "planEffort")}) / ${orch.complexModel} (${slotEffortText(orch, "complexEffort")}), execute with ${orch.executeModel} (${slotEffortText(orch, "executeEffort")}). Click to configure.`
    : `Model: ${modelText} (effort: ${t.effort || "auto"}). Click to open model settings.`;
}

function countdownText(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "now";
  const secs = Math.ceil(ms / 1000);
  if (secs < 60) return `in ${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return rem > 0 ? `in ${mins}m ${rem}s` : `in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remM = mins % 60;
  return remM > 0 ? `in ${hrs}h ${remM}m` : `in ${hrs}h`;
}

function plannedText(iso) {
  if (!iso) return "not planned";
  if (Date.parse(iso) <= Date.now()) return `${time(iso)}, not started yet`;
  return `${time(iso)} (${countdownText(iso)})`;
}

function renderScheduleFooter(state) {
  const box = $("up-next");
  const schedule = state.schedule;
  box.hidden = !schedule && !state.control.halted;
  if (box.hidden) return;
  const modeEl = $("up-next-mode");
  const textEl = $("up-next-text");
  const watchEl = $("up-next-watch");
  const badge = $("st-sched-badge");
  const runNowBtn = $("sched-run-now");

  if (state.control.halted) {
    modeEl.textContent = "Halted";
    modeEl.className = "foot-mode paused";
    textEl.textContent = "Paused while Foreman is halted";
    watchEl.hidden = true;
    runNowBtn.disabled = true;
    if (badge) badge.textContent = "Off";
    return;
  }

  const isAuto = Boolean(schedule && !schedule.manual);
  if (schedule && schedule.runningPass) {
    modeEl.textContent = "Running";
    modeEl.className = "foot-mode auto";
  } else if (isAuto && schedule.outsideActiveHours) {
    modeEl.textContent = "Quiet hrs";
    modeEl.className = "foot-mode paused";
  } else if (isAuto) {
    modeEl.textContent = "Auto";
    modeEl.className = "foot-mode auto";
  } else {
    modeEl.textContent = "Manual";
    modeEl.className = "foot-mode";
  }
  if (badge) badge.textContent = isAuto ? "Auto" : "Manual";

  if (schedule && schedule.runningPass) {
    textEl.textContent = isAuto ? "Running auto-pick & PR check..." : "Running PR check...";
  } else if (isAuto) {
    const note = schedule.outsideActiveHours ? ` (outside ${schedule.activeHours})` : "";
    textEl.textContent = `Auto run ${plannedText(schedule.nextAt)}${note}`;
  } else {
    textEl.textContent = "Auto-pick off · manual start only";
  }

  const watchAt = schedule ? schedule.nextWatchAt || schedule.nextAt : null;
  watchEl.hidden = !watchAt || Boolean(schedule.runningPass);
  if (!watchEl.hidden) watchEl.textContent = schedule.checkingPrs ? "Checking PRs now" : `PR check ${plannedText(watchAt)}`;

  runNowBtn.disabled = !canAct() || !state.canTriggerSchedule || Boolean(schedule && schedule.runningPass);
  runNowBtn.title = runNowTitle(state, schedule);
  if (view.page === "settings" && view.settingsTab === "schedule" && view.scheduleData) {
    renderScheduleLiveMetrics(schedule);
  }
}

function runNowTitle(state, schedule) {
  if (!canAct()) return "Unlock with the dashboard token first";
  if (!state.canTriggerSchedule) return "The scheduler is not running, so a pass cannot start from here";
  if (schedule && schedule.runningPass) return "A pass is already running";
  return "Run check and auto-pick pass now";
}

function supervisorFooterText(sup) {
  const mode = MODE_LABEL[sup.mode] || sup.mode;
  if (sup.mode === "off") return "Off";
  const checks = sup.status ? sup.status.judgeCalls : 0;
  const reviews = sup.status ? sup.status.reviewCalls || 0 : 0;
  return `${mode} · ${checks}/${sup.maxPerDay} · ${reviews}/${sup.maxReviewsPerDay} rev`;
}

function renderHeader(state) {
  renderDuty(state);
  renderTeam(state);
  renderGauges(state);
  renderToken(state);
  renderBanner(state);
  renderProblem(state);
  renderScheduleFooter(state);
  $("supervisor-line").hidden = !state.supervisor;
  if (state.supervisor) $("supervisor-text").textContent = supervisorFooterText(state.supervisor);
  if (!state.controlsEnabled) notice("View only. Set FOREMAN_DB_KEY or DASHBOARD_TOKEN and restart Foreman to turn on controls.", true);
}

function lessonScopeText(lesson) {
  return lesson.scope === "global" ? "All repos" : repoName(lesson.scope);
}

function lessonSeen(lesson) {
  return lesson.count > 1 ? `seen in ${lesson.count} runs` : "seen in 1 run";
}

function lessonButton(lesson, text, status, done) {
  const b = el("button", status === "approved" ? "go small" : "ghost small", text);
  b.type = "button";
  b.addEventListener("click", (event) => {
    event.stopPropagation();
    b.disabled = true;
    act(`/api/lessons/${lesson.id}`, { status }, done);
  });
  return b;
}

function openPendingComm(comm) {
  const runs = (view.state && view.state.runs) || [];
  const match = comm.ticket ? runs.find((r) => String(r.ticket || "").toUpperCase() === String(comm.ticket).toUpperCase()) : null;
  if (match) {
    showPage("runs");
    view.commsPlat = "pending";
    selectRun(match.id, true);
    setRunTab("comms");
    return;
  }
  showPage("activity");
  $("global-comms-status").value = "pending";
  setActivityTab("comms");
}

function queueCancelButton(label, cancelIt) {
  const cancel = el("button", "ghost queue-cancel", "×");
  cancel.type = "button";
  cancel.title = label;
  cancel.setAttribute("aria-label", label);
  cancel.addEventListener("click", async () => {
    cancel.disabled = true;
    await cancelIt();
    cancel.disabled = false;
  });
  return cancel;
}

function queueRow(place, ticket, what) {
  const li = el("li", "queue-item");
  const info = el("div", "queue-info");
  info.append(el("span", "queue-tid", ticket), el("span", "queue-repos", what));
  li.append(el("span", "queue-pos", place), info);
  return li;
}

async function removeQueued(ticket) {
  try {
    await post(`/api/queue/${encodeURIComponent(ticket)}/cancel`, {});
    notice(`Removed ${ticket} from queue.`);
    refresh();
  } catch (err) {
    notice(`Could not cancel ${ticket}: ${err.message}`);
  }
}

async function cancelWaitingChat(ticket) {
  try {
    const { state } = await post(`/api/tickets/${encodeURIComponent(ticket)}/chat/cancel`, {});
    notice(`Cancelled before it started on ${ticket}. Nothing was changed.`);
    if (view.detail && view.detail.run.ticket === ticket) {
      view.detail.chat = state;
      renderChat(view.detail);
    }
  } catch (err) {
    notice(`Could not cancel ${ticket}: ${err.message}`, true);
  }
  await refresh();
  if (view.selectedRun) loadDetail();
}

function queueItemNode(item, index) {
  const li = queueRow(`#${index + 1}`, item.ticket, (item.repos || []).join(", "));
  if (canAct()) li.append(queueCancelButton(`Remove ${item.ticket} from queue`, () => removeQueued(item.ticket)));
  return li;
}

function waitedFor(item) {
  return formatSeconds((Date.now() - Date.parse(item.since)) / 1000);
}

function waitingItemNode(item) {
  const li = queueRow("next", item.ticket, `${waitName(item)}, waiting ${waitedFor(item)}`);
  li.classList.add("is-waiting");
  if (item.reason) li.title = item.reason;
  if (item.canCancel && canAct()) li.append(queueCancelButton(`Cancel the ${waitName(item).toLowerCase()} on ${item.ticket}`, () => cancelWaitingChat(item.ticket)));
  return li;
}

function activeSlotInfo(state = view.state) {
  const limit = state && state.limits && state.limits.maxConcurrentRuns ? state.limits.maxConcurrentRuns : 2;
  const active = state && typeof state.activeRunCount === "number"
    ? state.activeRunCount
    : (state && state.runs ? state.runs.filter((r) => r.status === "running").length : 0);
  return { active, limit, full: active >= limit };
}

function renderQueue(state) {
  const waiting = state.waiting || [];
  const list = state.queue || [];
  const total = waiting.length + list.length;
  const { active, limit, full } = activeSlotInfo(state);
  const slots = $("queue-slots");
  slots.textContent = `${active}/${limit} slots`;
  slots.className = full ? "queue-slots full" : "queue-slots";
  const count = $("queue-count");
  count.hidden = total === 0;
  if (total > 0) count.textContent = String(total);
  $("queue-list").hidden = total === 0;
  if (total > 0) $("queue-list").replaceChildren(...waiting.map(waitingItemNode), ...list.map(queueItemNode));
  if ($("start-dialog") && $("start-dialog").open) syncStartButtons();
}

function latestRunByTicket(runs) {
  const map = new Map();
  for (const run of runs || []) {
    if (!map.has(run.ticket)) map.set(run.ticket, run);
  }
  return map;
}

function matchesTicketFilter(run, filter, state) {
  if (filter === "all") return true;
  const eff = effectiveStatus(run);
  if (filter === "running") return eff === "running" || eff === "waiting";
  if (filter === "review") return eff === "review";
  if (filter === "merged") return eff === "merged";
  if (filter === "question") return eff === "question";
  if (filter === "failed") return eff === "failed" || eff === "stopped";
  if (filter === "qa") {
    const info = state && state.ticketInfo ? state.ticketInfo[run.ticket] : ticketInfoFor(run.ticket);
    const merged = statusesConfig(state).merged;
    return Boolean(merged && info && info.status && info.status.toLowerCase() === merged.toLowerCase());
  }
  return eff === filter;
}

const FILTER_LABELS = {
  all: "All",
  running: "Live",
  review: "Review",
  merged: "Merged",
  question: "Asked",
  failed: "Failed",
  qa: "After merge",
};

function filterLabel(key, state) {
  if (key === "qa") return statusesConfig(state).merged || FILTER_LABELS.qa;
  return FILTER_LABELS[key];
}

function setRunFilter(filter) {
  view.filter = filter;
  for (const b of $("filters").querySelectorAll("button")) {
    const on = b.dataset.filter === filter;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
  if (view.state) {
    renderRuns(view.state, true);
  }
}

function filterRunsList(runs, filter, state) {
  if (filter === "all") return runs;
  const latest = latestRunByTicket(runs);
  return runs.filter((run) => {
    const top = latest.get(run.ticket);
    return top && top.id === run.id && matchesTicketFilter(run, filter, state);
  });
}

function renderFilterCounts(state) {
  const latestByTicket = latestRunByTicket(state.runs || []);
  const counts = { all: latestByTicket.size, running: 0, review: 0, merged: 0, question: 0, failed: 0, qa: 0 };
  for (const run of latestByTicket.values()) {
    if (matchesTicketFilter(run, "running", state)) counts.running += 1;
    if (matchesTicketFilter(run, "review", state)) counts.review += 1;
    if (matchesTicketFilter(run, "merged", state)) counts.merged += 1;
    if (matchesTicketFilter(run, "question", state)) counts.question += 1;
    if (matchesTicketFilter(run, "failed", state)) counts.failed += 1;
    if (matchesTicketFilter(run, "qa", state)) counts.qa += 1;
  }
  for (const b of $("filters").querySelectorAll("button")) {
    const key = b.dataset.filter || "all";
    const base = filterLabel(key, state) || b.textContent;
    const n = counts[key] ?? 0;
    b.textContent = n > 0 ? `${base} ${n}` : base;
    if (key === "qa") b.hidden = !statusesConfig(state).merged;
    b.classList.toggle("on", view.filter === key);
    b.setAttribute("aria-pressed", String(view.filter === key));
  }
}

function runHealth(run) {
  const health = view.state && view.state.health ? view.state.health[run.id] : null;
  if (!health || health.severity === "info") return null;
  const text = health.stopped ? "Stopped by supervisor" : `Supervisor: ${SEVERITY_LABEL[health.severity].toLowerCase()}`;
  return el("span", `health ${health.severity}`, text);
}

function blockerCount(run) {
  return (run.remaining || []).reduce((sum, pr) => sum + (pr.left || []).length, 0);
}

function runTags(run) {
  const tags = [];
  const info = ticketInfoFor(run.ticket);
  if (info && info.status) {
    tags.push(el("span", `ri-tag ${linearStatusTone(info.status)}`, info.status));
  }
  const rounds = (run.rounds || []).length;
  if (rounds > 0) tags.push(el("span", "ri-tag", many(rounds, "follow-up")));
  const prs = prUrls(run.pr).length;
  const eff = effectiveStatus(run);
  if (prs > 0 && run.status === "review") {
    const open = blockerCount(run);
    if (open > 0) tags.push(el("span", "ri-tag blockers", `${open} left`));
    else if ((run.remaining || []).length > 0) tags.push(el("span", "ri-tag ready", "ready"));
  } else if (prs > 0 && run.status === "done" && eff !== "merged") {
    const hasReady = (run.remaining || []).some((s) => s.state === "open" && s.ready);
    if (hasReady) tags.push(el("span", "ri-tag ready", "ready to merge"));
  }
  return tags;
}

function runItem(run, extra = "") {
  const li = el("li", extra);
  const b = el("button", "run-item");
  const eff = effectiveStatus(run);
  b.type = "button";
  b.dataset.status = eff;
  b.dataset.focusKey = `run:${run.id}`;
  const selected = run.id === view.selectedRun;
  b.classList.toggle("selected", selected);
  b.setAttribute("aria-current", String(selected));

  const top = el("span", "ri-top");
  top.append(el("span", "tid", run.ticket), el("span", "ri-status", statusLabel(eff)), el("span", "ri-time", time(run.startedAt)));

  const sub = el("span", "ri-sub");
  const what = el("span", "ri-what", repoName(run.repo) || run.repo);
  what.title = what.textContent;
  sub.append(what, el("span", "ri-cost", money(run.costUsd)));

  b.append(top, sub);
  const tags = runTags(run);
  if (tags.length > 0) {
    const row = el("span", "ri-tags");
    row.append(...tags);
    b.append(row);
  }
  const now = view.nowByRun.get(run.liveRound || run.id);
  if (run.status === "running" && now) b.append(el("span", "now", now));
  if (eff === "waiting") b.append(el("span", "now", `${waitName(waitingFollowUp(run))} waiting for a slot`));
  const health = runHealth(run);
  if (health) b.append(health);

  b.title = [run.detail, run.reason ? `Started because: ${run.reason}` : ""].filter(Boolean).join("\n") || run.repo;
  b.addEventListener("click", () => {
    selectRun(run.id, true);
  });
  li.append(b);
  return li;
}

function groupByDay(runs) {
  const groups = [];
  for (const run of runs) {
    const label = dayLabel(run.startedAt);
    const last = groups.at(-1);
    if (last && last.label === label) last.runs.push(run);
    else groups.push({ label, runs: [run] });
  }
  return groups;
}

function groupByTicket(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (!groups.has(run.ticket)) groups.set(run.ticket, []);
    groups.get(run.ticket).push(run);
  }
  return [...groups.values()];
}

function earlierOpen(ticket, earlier) {
  const holdsSelected = earlier.some((run) => run.id === view.selectedRun);
  if (holdsSelected && view.openedFor !== view.selectedRun) {
    view.openedFor = view.selectedRun;
    view.openTickets.add(ticket);
  }
  return view.openTickets.has(ticket);
}

function earlierToggle(ticket, count, open) {
  const label = open ? "Hide earlier runs" : `${count} earlier ${count === 1 ? "run" : "runs"}`;
  const b = el("button", "ri-more", label);
  b.type = "button";
  b.dataset.focusKey = `more:${ticket}`;
  b.setAttribute("aria-expanded", String(open));
  b.addEventListener("click", () => {
    if (open) view.openTickets.delete(ticket);
    else view.openTickets.add(ticket);
    renderRuns(view.state);
  });
  return b;
}

function ticketRows(runs, fresh) {
  const [latestRun, ...earlier] = runs;
  const row = markFresh(runItem(latestRun), fresh, latestRun.id);
  if (earlier.length === 0) return [row];
  const open = earlierOpen(latestRun.ticket, earlier);
  row.append(earlierToggle(latestRun.ticket, earlier.length, open));
  if (!open) return [row];
  return [row, ...earlier.map((run) => markFresh(runItem(run, "earlier"), fresh, run.id))];
}

function runGroup(group, fresh) {
  const box = el("div", "group");
  const list = el("ul", "run-list");
  list.append(...groupByTicket(group.runs).flatMap((runs) => ticketRows(runs, fresh)));
  box.append(el("p", "day", group.label), list);
  return box;
}

function runsKey(runs) {
  const minute = Math.floor(Date.now() / 60000);
  const rows = runs.map((r) => {
    const info = ticketInfoFor(r.ticket);
    const prStates = (r.remaining || []).map((p) => `${p.state}:${p.ready}`).join(",");
    return [r.id, effectiveStatus(r), r.costUsd, r.endedAt, r.detail, (r.rounds || []).length, r.liveRound, blockerCount(r), prStates, info ? info.status : "", view.nowByRun.get(r.liveRound || r.id)];
  });
  const health = view.state ? view.state.health : null;
  return JSON.stringify([view.selectedRun, view.filter, view.search, minute, rows, health, [...view.openTickets]]);
}

function shownRuns(state) {
  return view.searchResults || state.runs;
}

function emptyRunsText(state) {
  if (view.searchResults) return `Nothing matches "${view.search}".`;
  if (state.runs.length) return "No runs match this filter.";
  if (state.schedule && state.schedule.manual) return "No runs yet. Press Start run to pick a ticket.";
  return "No runs yet. Foreman picks up tickets on its next pass.";
}

function renderSearchNote(count) {
  const note = $("search-note");
  note.hidden = !view.searchResults || count === 0;
  if (note.hidden) return;
  const limit = count >= MAX_SEARCH_RESULTS ? ", showing newest" : "";
  note.textContent = `${many(count, "run")} found${limit}.`;
}

function captureRunsFocus(container) {
  const active = document.activeElement;
  if (!active || !container.contains(active) || !active.dataset.focusKey) return null;
  const isField = typeof active.selectionStart === "number";
  return {
    key: active.dataset.focusKey,
    start: isField ? active.selectionStart : null,
    end: isField ? active.selectionEnd : null,
  };
}

function restoreRunsFocus(container, saved) {
  if (!saved) return;
  const next = [...container.querySelectorAll("[data-focus-key]")].find((node) => node.dataset.focusKey === saved.key);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (saved.start !== null && typeof next.setSelectionRange === "function") next.setSelectionRange(saved.start, saved.end);
}

function replaceRunsList(runs, fresh) {
  const container = $("runs");
  const saved = captureRunsFocus(container);
  container.replaceChildren(...groupByDay(runs).map((group) => runGroup(group, fresh)));
  restoreRunsFocus(container, saved);
}

function renderRuns(state, autoSelectFirst = false) {
  renderFilterCounts(state);
  const runs = filterRunsList(shownRuns(state), view.filter, state);
  const key = runsKey(runs);
  const fresh = takeFresh("runs", state.runs.map((r) => r.id));
  if (key !== view.runsKey) {
    view.runsKey = key;
    replaceRunsList(runs, fresh);
  }
  renderSearchNote(runs.length);
  $("no-runs").hidden = runs.length > 0;
  $("no-runs").textContent = emptyRunsText(state);
  const selectedVisible = runs.some((r) => r.id === view.selectedRun);
  if ((!view.selectedRun || (autoSelectFirst && !selectedVisible)) && runs[0]) {
    selectRun(runs[0].id, false);
  }
}

function scheduleSearch() {
  clearTimeout(view.searchTimer);
  view.searchTimer = setTimeout(runSearch, SEARCH_DELAY_MS);
}

async function runSearch() {
  const query = $("run-search").value.trim();
  view.search = query;
  const seq = ++view.searchSeq;
  if (!query) return showSearch(seq, null);
  try {
    showSearch(seq, await getJson(`/api/runs?q=${encodeURIComponent(query)}`));
  } catch (err) {
    notice(`Search failed: ${err.message}`);
  }
}

function showSearch(seq, results) {
  if (seq !== view.searchSeq) return;
  view.searchResults = results;
  if (view.state) renderRuns(view.state);
}

function setRunTab(name) {
  view.rtab = name;
  for (const b of document.querySelectorAll("#detail .rd-tabs button")) {
    const on = b.dataset.rtab === name;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  }
  for (const pane of ["timeline", "chat", "staging", "comms", "overview", "supervisor", "rules", "coord"]) {
    $(`rp-${pane}`).hidden = pane !== name;
  }
  if (name === "rules" && view.detail) loadTicketRules(view.detail.run.ticket, false);
}

function prPillInfo(url, remaining) {
  const status = (remaining || []).find((s) => s.pr === url);
  if (!status) return { text: "Open", cls: "" };
  if (status.state === "merged") return { text: "Merged", cls: "merged" };
  if (status.state === "closed") return { text: "Closed", cls: "" };
  if (status.ready) return { text: "Ready to merge", cls: "ok" };
  const n = (status.left || []).length;
  return { text: n ? many(n, "blocker") : "Checking", cls: n ? "review" : "" };
}

function prChipNode(url, remaining) {
  const link = webLink("pr-chip", "", url);
  const info = prPillInfo(url, remaining);
  link.append(el("span", "pr-chip-name", prShort(url)), el("span", `pill ${info.cls}`.trim(), info.text), el("span", "pr-chip-ext", "↗"));
  return link;
}

function linearStatusOptions(currentStatus) {
  const list = [...view.linearStatuses];
  const cfg = view.state && view.state.statusesConfig ? view.state.statusesConfig : null;
  if (list.length === 0 && cfg) {
    for (const s of [cfg.working, cfg.done, cfg.merged]) {
      if (s && !list.includes(s)) list.push(s);
    }
  }
  if (currentStatus && !list.includes(currentStatus)) list.unshift(currentStatus);
  return list;
}

function renderLinearTicketBar(ticket, info) {
  const link = $("d-linear-link");
  const linearUrl = info ? httpUrl(info.url) : null;
  if (linearUrl) link.href = linearUrl;
  link.hidden = !linearUrl;

  const bar = $("d-ticket-bar");
  const hasMeta = Boolean(info && (info.title || info.estimate !== null || info.assignee || (info.labels && info.labels.length > 0)));
  bar.hidden = !hasMeta;
  if (hasMeta) {
    $("d-ticket-title").textContent = info.title || "";
    $("d-ticket-title").hidden = !info.title;
    const pills = [];
    if (info.estimate !== null && info.estimate !== undefined) pills.push(el("span", "rd-meta-pill", `${info.estimate} pts`));
    if (info.assignee) pills.push(el("span", "rd-meta-pill", info.assignee));
    for (const lbl of (info.labels || []).slice(0, 4)) pills.push(el("span", "rd-meta-pill", lbl));
    $("d-ticket-meta").replaceChildren(...pills);
  }

  const select = $("d-linear-status");
  const current = info && info.status ? info.status : "";
  const options = linearStatusOptions(current);
  select.replaceChildren();
  if (options.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Loading...";
    select.append(opt);
  } else {
    if (!current) {
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = "Select status";
      select.append(placeholder);
    }
    for (const name of options) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      select.append(opt);
    }
  }
  select.value = current;
  select.dataset.ticket = ticket;
  select.dataset.current = current;
  const editable = canAct() && view.linearCanUpdate && !view.linearBusy && options.length > 0;
  select.disabled = !editable;
  select.title = linearControlTitle("Update Linear ticket status", "Unlock dashboard controls to change Linear status");

  const assigneeSel = $("d-linear-assignee");
  if (assigneeSel) {
    const currentName = info && info.assignee ? info.assignee : "";
    const users = view.linearUsers || [];
    const matched = currentName
      ? users.find((u) => u.name.toLowerCase() === currentName.toLowerCase())
      : null;
    assigneeSel.replaceChildren();
    const unOpt = document.createElement("option");
    unOpt.value = "";
    unOpt.textContent = "Unassigned";
    assigneeSel.append(unOpt);
    if (currentName && !matched) {
      const curOpt = document.createElement("option");
      curOpt.value = `__name__:${currentName}`;
      curOpt.textContent = currentName;
      assigneeSel.append(curOpt);
    }
    for (const u of users) {
      const opt = document.createElement("option");
      opt.value = u.id;
      opt.textContent = u.name;
      assigneeSel.append(opt);
    }
    const currentVal = matched ? matched.id : (currentName ? `__name__:${currentName}` : "");
    assigneeSel.value = currentVal;
    assigneeSel.dataset.ticket = ticket;
    assigneeSel.dataset.current = currentVal;
    const canAssign = canAct() && view.linearCanUpdate && !view.linearBusy && users.length > 0;
    assigneeSel.disabled = !canAssign;
    assigneeSel.title = linearControlTitle("Assign Linear ticket to a teammate", "Unlock dashboard controls to change assignee");
  }

  $("d-linear-refresh").disabled = view.linearBusy;
}

function linearControlTitle(ready, locked) {
  if (!canAct()) return locked;
  if (!view.linearCanUpdate) return "Linear is not connected, so this can only be changed in Linear";
  return ready;
}

async function loadLinearStatus(ticket, force = false) {
  if (!ticket) return;
  const last = view.linearFetched.get(ticket) || 0;
  if (!force && Date.now() - last < 30_000 && view.linearStatuses.length > 0 && view.linearUsers.length > 0 && ticketInfoFor(ticket)) return;
  view.linearFetched.set(ticket, Date.now());
  try {
    const res = await getJson(`/api/tickets/${encodeURIComponent(ticket)}/status`);
    if (Array.isArray(res.statuses) && res.statuses.length > 0) view.linearStatuses = res.statuses;
    if (Array.isArray(res.users)) view.linearUsers = res.users;
    view.linearCanUpdate = res.canUpdate !== false;
    if (res.info) {
      if (view.state) {
        view.state.ticketInfo = { ...(view.state.ticketInfo || {}), [ticket]: res.info };
      }
      if (view.detail && view.detail.run && view.detail.run.ticket === ticket) {
        view.detail.ticketInfo = res.info;
      }
    }
    if (view.detail && view.detail.run && view.detail.run.ticket === ticket) {
      renderLinearTicketBar(ticket, ticketInfoFor(ticket));
    }
    if (view.state) renderRuns(view.state);
  } catch (err) {
    if (force) notice(`Could not refresh ${ticket} from Linear: ${err.message}`);
  }
}

async function changeLinearAssignee() {
  const select = $("d-linear-assignee");
  const ticket = select.dataset.ticket;
  const previous = select.dataset.current || "";
  const next = select.value;
  if (!ticket || next === previous || next.startsWith("__name__:")) return;
  if (!canAct()) {
    select.value = previous;
    notice("Unlock with the dashboard token to assign tickets.");
    return;
  }
  view.linearBusy = true;
  select.disabled = true;
  const saving = $("d-linear-saving");
  saving.textContent = "Saving...";
  saving.hidden = false;
  try {
    const res = await post(`/api/tickets/${encodeURIComponent(ticket)}/assignee`, { assigneeId: next || null });
    if (Array.isArray(res.statuses) && res.statuses.length > 0) view.linearStatuses = res.statuses;
    if (Array.isArray(res.users)) view.linearUsers = res.users;
    if (res.info) {
      if (view.state) view.state.ticketInfo = { ...(view.state.ticketInfo || {}), [ticket]: res.info };
      if (view.detail && view.detail.run && view.detail.run.ticket === ticket) view.detail.ticketInfo = res.info;
    }
    const label = res.info && res.info.assignee ? `assigned to ${res.info.assignee}` : "unassigned";
    notice(`${ticket} ${label}.`);
    if (view.state) renderRuns(view.state);
  } catch (err) {
    select.value = previous;
    notice(`Failed to assign ${ticket}: ${err.message}`);
  } finally {
    view.linearBusy = false;
    saving.hidden = true;
    if (view.detail && view.detail.run && view.detail.run.ticket === ticket) {
      renderLinearTicketBar(ticket, ticketInfoFor(ticket));
    }
  }
}

async function changeLinearStatus() {
  const select = $("d-linear-status");
  const ticket = select.dataset.ticket;
  const previous = select.dataset.current || "";
  const next = select.value;
  if (!ticket || !next || next === previous) return;
  if (!canAct()) {
    select.value = previous;
    notice("Unlock with the dashboard token to update Linear status.");
    return;
  }
  view.linearBusy = true;
  select.disabled = true;
  const saving = $("d-linear-saving");
  saving.textContent = "Saving...";
  saving.hidden = false;
  try {
    const res = await post(`/api/tickets/${encodeURIComponent(ticket)}/status`, { status: next });
    if (Array.isArray(res.statuses) && res.statuses.length > 0) view.linearStatuses = res.statuses;
    if (res.info) {
      if (view.state) view.state.ticketInfo = { ...(view.state.ticketInfo || {}), [ticket]: res.info };
      if (view.detail && view.detail.run && view.detail.run.ticket === ticket) view.detail.ticketInfo = res.info;
    }
    notice(`${ticket} moved to ${res.info ? res.info.status : next}.`);
    if (view.state) renderRuns(view.state);
  } catch (err) {
    select.value = previous;
    notice(`Failed to update ${ticket}: ${err.message}`);
  } finally {
    view.linearBusy = false;
    saving.hidden = true;
    if (view.detail && view.detail.run && view.detail.run.ticket === ticket) {
      renderLinearTicketBar(ticket, ticketInfoFor(ticket));
    }
  }
}

function renderRunRepos(run) {
  const names = repoList(run.repo);
  const editable = canAct() && run.status !== "running" && Boolean(view.state && view.state.canStart);
  const busy = view.updatingRunRepos === run.id;
  const nodes = names.map((name) => {
    const tag = el("span", "repo-tag");
    tag.append(document.createTextNode(name));
    if (editable && names.length > 1) {
      const rm = el("button", "repo-tag-x", "×");
      rm.type = "button";
      rm.disabled = busy;
      rm.title = `Remove ${name} from this run`;
      rm.setAttribute("aria-label", `Remove ${name} from ${run.ticket}`);
      rm.addEventListener("click", () => {
        const next = names.filter((n) => n !== name);
        saveRunRepos(run.id, run.ticket, next);
      });
      tag.append(rm);
    }
    return tag;
  });
  if (editable) {
    const add = el("button", "repo-add-btn", busy ? "Saving..." : "+ Add repo");
    add.type = "button";
    add.disabled = busy;
    add.title = "Attach or change repositories for this run";
    add.addEventListener("click", () => openRepoAttachDialog(run));
    nodes.push(add);
  }
  $("d-repos").replaceChildren(...nodes);
}

function renderCaseHead(data) {
  const run = data.run;
  const eff = effectiveStatus(run);
  const rounds = run.rounds || [];
  const totalRuns = 1 + rounds.length;
  $("d-hero").dataset.status = eff;
  $("d-state").textContent = HERO_STATE[eff] || statusLabel(eff);
  $("d-ticket").textContent = run.ticket;
  $("d-kind").textContent = run.kind === "fix" ? "Review fix" : "Ticket";
  renderRunRepos(run);
  renderNextStep(run);
  $("d-outcome").textContent = run.detail || HERO_FALLBACK[eff] || "";
  $("d-reason").hidden = !run.reason;
  if (run.reason) $("d-reason").textContent = `Started because: ${run.reason}`;

  renderLinearTicketBar(run.ticket, data.ticketInfo || ticketInfoFor(run.ticket));
  loadLinearStatus(run.ticket, false);

  $("d-cost").textContent = money(run.costUsd);
  $("d-cost-sub").textContent = rounds.length > 0 ? `${money((run.self || run).costUsd)} initial + ${many(rounds.length, "follow-up")}` : "initial run";

  const totalSecs = totalGroupSeconds(run);
  $("d-took").textContent = formatSeconds(totalSecs);
  $("d-took-sub").textContent = rounds.length > 0 ? `initial ${duration(run.self || run)}` : "single pass";

  $("d-step-count").textContent = String(data.read.steps);
  $("d-step-sub").textContent = rounds.length > 0 ? `across ${totalRuns} runs` : `${data.read.messages} messages`;

  $("d-started").textContent = dateTime(run.startedAt);
  $("d-owner-sub").textContent = `${run.id} · ${run.owner}`;

  $("d-capture").href = `/api/runs/${run.id}/transcript`;
  $("d-capture").setAttribute("aria-label", `Download ${run.ticket} transcript as Markdown`);

  const urls = prUrls(run.pr);
  $("d-prs").hidden = urls.length === 0;
  $("d-prs").replaceChildren(...urls.map((u) => prChipNode(u, run.remaining)));

  const retry = $("d-retry");
  const hasOpenQuestion = (data.questions || []).some((q) => q.status === "open");
  const isAnsweredQuestion = run.status === "question" && !hasOpenQuestion;
  const canRetry = (run.status === "failed" || run.status === "stopped" || isAnsweredQuestion) && Boolean(view.state && view.state.canStart);
  retry.hidden = !canRetry || eff === "waiting";
  const retrying = view.retryingRun === run.id;
  retry.disabled = !canAct() || retrying;
  retry.textContent = retrying ? "Starting..." : (isAnsweredQuestion ? "Resume run" : "Retry run");

  const resolveBtn = $("d-resolve");
  const canResolve = eff === "failed" || eff === "stopped" || eff === "question";
  resolveBtn.hidden = !canResolve;
  resolveBtn.disabled = !canAct() || view.updatingRunStatus === run.id;
  resolveBtn.textContent = view.updatingRunStatus === run.id ? "Saving..." : "✓ Resolve";

  const runStatusWrap = $("d-run-status-wrap");
  const runStatusSel = $("d-run-status");
  const showManualRunStatus = eff !== "running" && eff !== "waiting";
  runStatusWrap.hidden = !showManualRunStatus;
  if (showManualRunStatus) {
    const manualVal = ["done", "review", "stopped", "failed"].includes(run.status) ? run.status : "done";
    runStatusSel.value = manualVal;
    runStatusSel.dataset.runId = run.id;
    runStatusSel.dataset.ticket = run.ticket;
    runStatusSel.dataset.current = run.status;
    runStatusSel.disabled = !canAct() || view.updatingRunStatus === run.id;
    runStatusSel.title = canAct() ? "Manually update Foreman run status" : "Unlock dashboard controls to change run status";
  }
  retry.title = canAct() ? `Retry ${run.ticket} on ${run.repo}` : "Unlock dashboard controls to retry this run";

  renderStopButton(run);
}

function stopButtonText(run, stopping) {
  if (stopping) return "Stopping...";
  if (run.status !== "running") return "Cancel rework";
  return run.liveRound ? "Stop follow-up" : "Stop run";
}

function renderStopButton(run) {
  const waiting = waitingFollowUp(run);
  const stopping = Boolean(view.state && view.state.control.stopRuns.includes(run.liveRound || run.id));
  $("d-stop").hidden = run.status !== "running" && !(waiting && waiting.canCancel);
  $("d-stop").disabled = !canAct() || stopping;
  $("d-stop-text").textContent = stopButtonText(run, stopping);
}

function syncCaseStatus() {
  if (!view.detail || $("d-hero").dataset.status === effectiveStatus(view.detail.run)) return;
  renderCaseHead(view.detail);
  renderSteps(view.detail);
}

function reachedSteps(data) {
  const names = new Set(data.events.map((e) => e.event));
  const understood = data.journal.some((e) => e.kind === "understanding");
  const working = names.has("agent.tool") || (data.actions || []).length > 0 || data.journal.some(isDecision);
  const hasPr = prUrls(data.run.pr).length > 0 || [...PR_EVENTS].some((n) => names.has(n));
  return [true, understood, working || hasPr, hasPr];
}

function stepItem(label, className) {
  const li = el("li", `step ${className}`.trim(), label);
  if (className.includes("current")) li.setAttribute("aria-current", "step");
  return li;
}

function renderSteps(data) {
  const reached = reachedSteps(data);
  const labels = ["Picked up", "Understood", "Working", "Pull request"];
  const status = effectiveStatus(data.run);
  const running = status === "running";
  const current = running ? reached.lastIndexOf(true) : 4;
  const items = labels.map((label, i) => {
    if (running && i === current) return stepItem(label, "current");
    return stepItem(label, reached[i] ? "done" : "");
  });
  const [endLabel, endClass] = END_STEP[status] || [statusLabel(status), ""];
  items.push(stepItem(endLabel, running ? "" : `current ${endClass}`));
  $("d-steps").replaceChildren(...items);
}

function markOptions(wrap, value) {
  for (const b of wrap.children) {
    const on = b.textContent === value;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
}

function optionButtons(q, box) {
  const wrap = el("div", "options");
  if (!view.drafts.has(q.id) && !box.value && q.options.length > 0) {
    box.value = q.options[0];
    view.drafts.set(q.id, q.options[0]);
  }
  for (const option of q.options) {
    const b = el("button", "option small", option);
    b.type = "button";
    b.disabled = !canAct();
    b.addEventListener("click", () => {
      box.value = option;
      view.drafts.set(q.id, option);
      markOptions(wrap, option);
    });
    wrap.append(b);
  }
  box.addEventListener("input", () => markOptions(wrap, box.value));
  markOptions(wrap, box.value);
  return wrap;
}

function answerButton(label, className, q, box, decision) {
  const b = el("button", `${className} small`, label);
  b.type = "button";
  b.disabled = !canAct();
  b.addEventListener("click", () => sendAnswer(q, box.value, decision, b));
  return b;
}

function askActions(q, box) {
  const row = el("div", "ask-actions");
  if (q.kind === "approval") {
    row.append(answerButton("Reply only", "ghost", q, box, null), answerButton("Reject", "reject", q, box, "reject"), answerButton("Approve", "approve", q, box, "approve"));
    return row;
  }
  row.append(answerButton("Send answer", "send", q, box, null));
  return row;
}

function askHint() {
  if (canAct()) return "Your reply goes to the agent and to the Linear ticket.";
  if (view.state && view.state.controlsEnabled) return "Unlock with the dashboard token to answer here, or reply on Linear.";
  return "Answers are off on this dashboard. Reply on Linear.";
}

function answerPanel(q) {
  const panel = el("div", "ask-way");
  const box = el("textarea");
  box.placeholder = q.kind === "approval" ? "Optional note for the agent" : "Your answer";
  box.maxLength = 2000;
  box.value = view.drafts.get(q.id) || "";
  box.disabled = !canAct();
  box.setAttribute("aria-label", "Your reply");
  box.addEventListener("input", () => view.drafts.set(q.id, box.value));
  if (q.options.length) panel.append(optionButtons(q, box));
  const foot = el("div", "ask-foot");
  foot.append(el("span", "calm", askHint()), askActions(q, box));
  panel.append(box, foot);
  return panel;
}

function askCard(q) {
  const card = el("div", `ask ${q.kind}`);
  const label = el("div", "ask-label");
  label.append(el("strong", "", q.kind === "approval" ? "Approval requested" : "Question from agent"), el("span", "", `asked ${ago(q.askedAt)}`));
  card.append(label, el("p", "ask-text", q.text), ...askWayNodes(q));
  return card;
}

function renderAsks(questions) {
  const open = questions.filter((q) => q.status === "open");
  const key = JSON.stringify([open.map((q) => q.id), canAct(), canRedirect()]);
  $("d-asks").hidden = open.length === 0;
  if (key === view.asksKey) return;
  view.asksKey = key;
  $("d-asks").replaceChildren(...open.map(askCard));
}

function continuedNotice(lead, res) {
  if (res && res.resumeError) return `${lead}, but could not auto-resume: ${res.resumeError}`;
  if (res && res.resumed && res.resumed.queued) return `${lead}: queued (#${res.resumed.position}) and starts automatically when a slot opens.`;
  if (res && res.resumed) return `${lead}. Foreman resumed work now.`;
  return `${lead}. Foreman will continue on its next pass.`;
}

async function sendAnswer(q, text, decision, button) {
  const answer = text.trim();
  if (!answer && !decision) {
    notice("Write an answer first.");
    return;
  }
  button.disabled = true;
  try {
    const res = await post(`/api/questions/${encodeURIComponent(q.id)}/answer`, { answer, decision });
    view.drafts.delete(q.id);
    if (decision === "reject") {
      notice(`Rejected for ${q.ticket}. Foreman posted your decision to Linear and will not continue.`);
    } else {
      notice(continuedNotice(`Saved for ${q.ticket}`, res), Boolean(res && res.resumeError));
    }
  } catch (err) {
    notice(err.message, true);
  }
  view.asksKey = "";
  refresh();
  loadDetail();
}

function rememberOpen(key, open) {
  if (open) view.azOpen.add(key);
  else view.azOpen.delete(key);
}

function keptOpen(details, key) {
  details.open = view.azOpen.has(key);
  details.addEventListener("toggle", () => rememberOpen(key, details.open));
  return details;
}

function detailTitle(d) {
  if (!httpUrl(d.url)) return el("b", "", d.title);
  return webLink("", d.title, d.url);
}

function blockerDetailRow(d) {
  const li = el("li", "blocker-detail-item");
  const head = el("div", "blocker-detail-head");
  head.append(detailTitle(d));
  if (d.by) head.append(el("span", "blocker-detail-by", d.by));
  li.append(head);
  if (d.text) li.append(el("p", "blocker-detail-text", d.text));
  return li;
}

function blockerRow(item, key) {
  const details = item.details || [];
  const whoClass = `blocker-who ${item.who || "wait"}`;
  const whoLabel = WHO_LABEL[item.who] || item.who;
  if (details.length === 0) {
    const row = el("div", "blocker-row");
    const summary = el("div", "blocker-summary");
    summary.append(el("span", whoClass, whoLabel), el("span", "blocker-text", item.text));
    row.append(summary);
    return row;
  }
  const box = keptOpen(el("details", "blocker-row"), key);
  const summary = el("summary", "blocker-summary");
  summary.append(el("span", whoClass, whoLabel), el("span", "blocker-text", item.text), el("span", "blocker-more", many(details.length, "item")));
  const list = el("ul", "blocker-details");
  list.append(...details.map(blockerDetailRow));
  box.append(summary, list);
  return box;
}

function nonBlockingRow(details, key) {
  const box = keptOpen(el("details", "blocker-row non-blocking-row"), key);
  const summary = el("summary", "blocker-summary");
  summary.append(
    el("span", "blocker-who note", "Note"),
    el("span", "blocker-text non-blocking-text", `${many(details.length, "non-blocking comment")} (optional)`),
    el("span", "blocker-more", many(details.length, "item")),
  );
  const list = el("ul", "blocker-details");
  list.append(...details.map(blockerDetailRow));
  box.append(summary, list);
  return box;
}

function prStateSummary(s) {
  if (s.state === "merged") return { text: "Merged", cls: "merged" };
  if (s.state === "closed") return { text: "Closed without merging", cls: "" };
  const notes = (s.nonBlocking || []).length;
  const noteSuffix = notes > 0 ? ` · ${many(notes, "note")}` : "";
  if (s.ready) return { text: `Ready to merge${noteSuffix} · checked ${time(s.at)}`, cls: "ready" };
  return { text: `${many(s.left.length, "blocker")}${noteSuffix} · checked ${time(s.at)}`, cls: "" };
}

function leftPrGroup(s) {
  const box = el("div", "pr-group");
  const head = el("div", "pr-group-head");
  const link = webLink("pr-group-link", `${prShort(s.pr)} ↗`, s.pr);
  const st = prStateSummary(s);
  head.append(link, el("span", `pr-group-state ${st.cls}`.trim(), st.text));
  box.append(head);
  const notes = s.nonBlocking || [];
  if (s.left.length > 0 || notes.length > 0) {
    const list = el("div", "blocker-list");
    list.append(...s.left.map((item, i) => blockerRow(item, `left:${s.pr}:${i}:${item.text}`)));
    if (notes.length > 0) list.append(nonBlockingRow(notes, `nonblocking:${s.pr}`));
    box.append(list);
  }
  return box;
}

function renderLeft(run) {
  const remaining = run.remaining || [];
  const show = run.status === "review" || remaining.length > 0;
  $("d-left").hidden = !show;
  if (!show) return;
  const open = blockerCount(run);
  const note = $("d-left-note");
  if (isMergedRun(run)) {
    note.textContent = "Merged";
    note.className = "pill merged";
  } else if (remaining.length > 0 && remaining.every((s) => s.state === "closed")) {
    note.textContent = "Closed";
    note.className = "pill";
  } else if (remaining.length > 0 && open === 0) {
    note.textContent = "Ready to merge";
    note.className = "pill ok";
  } else if (open > 0) {
    note.textContent = `${many(open, "blocker")} across ${many(remaining.length, "PR")}`;
    note.className = "pill review";
  } else {
    note.textContent = "";
    note.className = "pill";
  }
  $("d-left-paused").hidden = !(view.state && view.state.control.halted && run.status === "review");
  $("d-no-left").hidden = remaining.length > 0 || prUrls(run.pr).length === 0;
  const key = JSON.stringify(remaining);
  if (key === view.leftKey) return;
  view.leftKey = key;
  $("d-left-prs").replaceChildren(...remaining.map(leftPrGroup));
}

function roundKindLabel(r, index) {
  if (r.kind === "chat") return "Chat rework";
  if (r.kind === "staging") return "Staging check";
  return `Follow-up ${index + 1}`;
}

function historySteps(run) {
  const first = { ...(run.self || run), label: run.kind === "fix" ? "Review fix" : "Ticket work", n: 0 };
  const rounds = (run.rounds || []).map((r, i) => ({ ...r, label: roundKindLabel(r, i), n: i + 1 }));
  return [first, ...rounds];
}

function byRun(list) {
  const map = new Map();
  for (const item of list) {
    const key = item.run || "";
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

function stepWhy(step) {
  const parts = String(step.reason || "").split(/;\s+/).map((t) => t.trim()).filter(Boolean);
  if (parts.length > 0) return parts;
  if (step.n === 0) return ["Picked up from Linear"];
  if (step.detail && /^review fix round/i.test(step.detail)) return [`Triggered for ${step.detail}`];
  return ["Follow-up triggered by PR review or CI"];
}

function stepResult(step) {
  if (step.detail) return step.detail;
  if (step.status === "running") return "In progress...";
  return "Completed.";
}

function stepLine(step) {
  const why = stepWhy(step);
  if (step.n === 0) return stepResult(step);
  if (why.length === 1) return why[0];
  return `${why[0]} (+${why.length - 1} more)`;
}

function stepWhere(step) {
  const prs = prUrls(step.pr).map(prShort);
  if (prs.length > 0) return prs.join(", ");
  return repoName(step.repo);
}

function actionClass(action) {
  if (action.kind === "say") return "say";
  if (action.isError) return "err";
  if (!action.doneAt) return "pending";
  return "call";
}

function callState(action) {
  if (action.isError) return "Failed";
  if (!action.doneAt) return "Running";
  return "Done";
}

function actionLine(action) {
  const line = el("span", "line");
  if (action.kind === "say") {
    line.append(el("span", "tool-badge", "Agent"), el("span", "sum", action.summary));
    return line;
  }
  line.append(el("span", "tool-badge", action.tool), el("span", "sum", action.summary), el("span", "result", callState(action)));
  return line;
}

function block(title, text) {
  const frag = document.createDocumentFragment();
  frag.append(el("h5", null, title), el("pre", null, text));
  return frag;
}

function outputBlock(full) {
  if (full.output !== null) return block(full.isError ? "Error" : "Output", full.output || "(empty)");
  return el("p", "calm", "Still running, no output yet.");
}

function showAction(body, full) {
  if (full.kind === "say") return body.replaceChildren(block("Message", full.input));
  body.replaceChildren(block("Input", full.input), outputBlock(full));
}

async function fillAction(action, body) {
  const cacheKey = `${action.id}:${action.doneAt || ""}`;
  const cached = view.actionCache.get(cacheKey);
  if (cached) return showAction(body, cached);
  body.replaceChildren(el("p", "calm", "Loading..."));
  try {
    const full = await getJson(`/api/actions/${action.id}`);
    view.actionCache.set(cacheKey, full);
    showAction(body, full);
  } catch (err) {
    body.replaceChildren(el("p", "calm", `Could not load step: ${err.message}`));
  }
}

function onActionToggle(action, details, body) {
  if (!details.open) {
    view.openActions.delete(action.id);
    return;
  }
  view.openActions.add(action.id);
  fillAction(action, body);
}

function actionRow(action) {
  const li = el("li", actionClass(action));
  li.dataset.kind = action.kind;
  li.dataset.err = action.isError ? "1" : "0";
  const details = el("details");
  const summary = el("summary");
  summary.append(el("span", "bullet", "\u25cf"), actionLine(action), el("span", "at", time(action.at)));
  const body = el("div", "act-body");
  details.append(summary, body);
  details.addEventListener("toggle", () => onActionToggle(action, details, body));
  if (view.openActions.has(action.id)) details.open = true;
  li.append(details);
  return li;
}

function matchesStepFilter(li, mode) {
  if (mode === "all") return true;
  if (mode === "tools") return li.dataset.kind !== "say";
  if (mode === "say") return li.dataset.kind === "say";
  if (mode === "err") return li.dataset.err === "1";
  return true;
}

function applyStepFilter(list, mode) {
  for (const li of list.children) li.hidden = !matchesStepFilter(li, mode);
}

function buildStepFilters(stepId, actions, list) {
  const mode = view.stepFilters.get(stepId) || "all";
  const errs = actions.filter((a) => a.isError).length;
  const says = actions.filter((a) => a.kind === "say").length;
  const tools = actions.length - says;
  const defs = [
    ["all", `All (${actions.length})`],
    ["tools", `Tools (${tools})`],
    ["say", `Messages (${says})`],
  ];
  if (errs > 0) defs.push(["err", `Errors (${errs})`]);
  const bar = el("div", "step-filters");
  for (const [id, label] of defs) {
    const b = el("button", id === mode ? "on" : "", label);
    b.type = "button";
    b.addEventListener("click", () => {
      view.stepFilters.set(stepId, id);
      for (const btn of bar.children) btn.classList.toggle("on", btn === b);
      applyStepFilter(list, id);
    });
    bar.append(b);
  }
  applyStepFilter(list, mode);
  return bar;
}

function buildRoundNotes(journal) {
  const notes = journal.filter((e) => !isSignOff(e));
  if (notes.length === 0) return null;
  const box = el("details", "tl-sub-details");
  box.append(el("summary", "", `Agent notes & decisions (${notes.length})`));
  const wrap = el("div", "tl-body");
  const list = el("ol", "decisions");
  list.append(...notes.map(decisionItem));
  wrap.append(list);
  box.append(wrap);
  return box;
}

function buildRoundActions(step, actions, fresh) {
  const sec = el("div", "tl-sec");
  const head = el("div", "tl-sec-head");
  head.append(el("h4", "", `Agent steps (${actions.length})`));
  if (actions.length === 0) {
    sec.append(head, el("p", "calm", "No agent steps recorded for this round."));
    return sec;
  }
  const list = el("ol", "session-log");
  list.append(...actions.map((a) => markFresh(actionRow(a), fresh, a.id)));
  head.append(buildStepFilters(step.id, actions, list));
  sec.append(head, list);
  return sec;
}

function buildRoundEvents(events) {
  if (events.length === 0) return null;
  const box = el("details", "tl-sub-details");
  box.append(el("summary", "", `System events (${events.length})`));
  const list = el("ol", "console");
  list.append(...events.slice().reverse().map(eventRow));
  box.append(list);
  return box;
}

function buildTimelineBody(step, parts, fresh) {
  const body = el("div", "tl-body");
  const grid = el("div", "tl-info-grid");

  const whyBox = el("div", "tl-box");
  whyBox.append(el("h4", "", "Why it started"));
  const whyList = el("ul", "tl-why-list");
  whyList.append(...stepWhy(step).map((t) => el("li", "", t)));
  whyBox.append(whyList);

  const resBox = el("div", "tl-box");
  resBox.append(el("h4", "", "Outcome"), el("p", "tl-result-text", stepResult(step)));

  grid.append(whyBox, resBox);
  body.append(grid);

  const notes = buildRoundNotes(parts.journal);
  if (notes) body.append(notes);
  body.append(buildRoundActions(step, parts.actions, fresh));
  const events = buildRoundEvents(parts.events);
  if (events) body.append(events);
  return body;
}

function stepOpen(step) {
  if (view.openSteps.has(step.id)) return view.openSteps.get(step.id);
  return step.status === "running";
}

function buildTimelineItem(step, parts, fresh) {
  const li = el("li", `tl-item st-${step.status}`);
  li.append(el("span", "tl-dot"));
  const details = el("details", "tl-card");
  details.open = stepOpen(step);
  details.addEventListener("toggle", () => {
    view.openSteps.set(step.id, details.open);
    syncExpandAllLabel();
  });

  const summary = el("summary", "tl-summary");
  const top = el("div", "tl-sum-top");
  top.append(
    el("span", "tl-label", step.label),
    el("span", "tl-state", statusLabel(step.status)),
    el("span", "tl-where", stepWhere(step)),
    el("span", "tl-meta", `${parts.actions.length} steps · ${duration(step)} · ${money(step.costUsd)} · ${time(step.startedAt)}`),
  );
  summary.append(top, el("span", "tl-line", stepLine(step)));
  details.append(summary, buildTimelineBody(step, parts, fresh));
  li.append(details);
  return li;
}

function actionsKey(actions) {
  return actions.map((a) => `${a.id}:${a.doneAt || ""}`).join(",");
}

function stepKey(step, parts) {
  const journal = parts.journal.map((e) => e.id).join(",");
  return [step.status, step.endedAt, step.detail, step.costUsd, actionsKey(parts.actions), journal, parts.events.length].join("|");
}

function stepNode(step, parts, fresh) {
  const key = stepKey(step, parts);
  const cached = view.historyNodes.get(step.id);
  if (cached && cached.key === key) return cached.node;
  const node = buildTimelineItem(step, parts, fresh);
  view.historyNodes.set(step.id, { key, node });
  if (cached && cached.node.isConnected) cached.node.replaceWith(node);
  return node;
}

function sameChildren(list, nodes) {
  return list.children.length === nodes.length && nodes.every((n, i) => list.children[i] === n);
}

function syncExpandAllLabel() {
  const cards = [...$("d-history-list").querySelectorAll("details.tl-card")];
  const allOpen = cards.length > 0 && cards.every((d) => d.open);
  $("tl-toggle-all").textContent = allOpen ? "Collapse all" : "Expand all";
}

function renderTimelinePrFilters(run, steps) {
  const prs = prUrls(run.pr);
  const box = $("tl-pr-filters");
  if (prs.length <= 1) {
    box.hidden = true;
    view.tlPr = "all";
    return;
  }
  box.hidden = false;
  const buttons = [
    { id: "all", label: `All (${steps.length})` },
    ...prs.map((url) => ({
      id: url,
      label: `${prShort(url)} (${steps.filter((s) => s.n === 0 || prUrls(s.pr).includes(url)).length})`,
    })),
  ];
  box.replaceChildren(...buttons.map((b) => {
    const btn = el("button", `pill-btn${view.tlPr === b.id ? " on" : ""}`, b.label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      view.tlPr = b.id;
      if (view.detail) renderHistory(view.detail);
    });
    return btn;
  }));
}

function renderHistory(data) {
  const run = data.run;
  const steps = historySteps(run);
  $("rt-timeline-n").textContent = String(steps.length);
  renderTimelinePrFilters(run, steps);
  const visible = view.tlPr === "all" ? steps : steps.filter((s) => s.n === 0 || prUrls(s.pr).includes(view.tlPr));

  const actions = byRun(data.actions || []);
  const journal = byRun(data.journal || []);
  const events = byRun(data.events || []);
  const fresh = takeFresh("actions", (data.actions || []).map((a) => a.id));

  const total = visible.reduce((sum, s) => sum + s.costUsd, 0);
  $("d-history-note").textContent = `${many(visible.length, "round")} · ${money(total)}`;

  const nodes = visible.map((step) => stepNode(step, {
    actions: actions.get(step.id) || [],
    journal: journal.get(step.id) || [],
    events: events.get(step.id) || [],
  }, fresh));
  const list = $("d-history-list");
  if (!sameChildren(list, nodes)) list.replaceChildren(...nodes);
  syncExpandAllLabel();
}

function entryClass(entry) {
  if (entry.kind === "approval" && /^rejected/i.test(entry.text)) return "rejected";
  return entry.kind;
}

function entryWho(entry) {
  const parts = [KIND_LABEL[entry.kind] || entry.kind];
  if (entry.by) parts.push(entry.by);
  parts.push(`via ${SOURCE_LABEL[entry.source] || entry.source}`);
  parts.push(when(entry.at));
  return parts.join(" · ");
}

function isDecision(entry) {
  return entry.kind === "decision" || (entry.kind === "note" && entry.source === "agent");
}

function isSignOff(entry) {
  return ["approval", "question", "answer"].includes(entry.kind) || (entry.kind === "note" && entry.source !== "agent");
}

function decisionItem(entry) {
  const li = el("li");
  li.append(el("p", "d-text", entry.text));
  if (entry.why) li.append(el("p", "d-why", `Why: ${entry.why}`));
  li.append(el("p", "d-meta", entryWho(entry)));
  return li;
}

function initials(entry) {
  const name = entry.by || SOURCE_LABEL[entry.source] || entry.kind;
  return String(name).trim().slice(0, 2).toUpperCase();
}

function signOffItem(entry) {
  const li = el("li");
  const body = el("div");
  body.append(el("p", "s-text", entry.text), el("p", "s-meta", entryWho(entry)));
  li.append(el("span", `avatar ${entryClass(entry)}`, initials(entry)), body);
  return li;
}

function firstEntry(journal, runId, kind) {
  const fromParent = journal.filter((e) => e.run === runId && e.kind === kind);
  if (fromParent.length > 0) return fromParent.at(-1);
  return journal.find((e) => e.kind === kind) || null;
}

function latestEntry(journal, kind) {
  return journal.filter((e) => e.kind === kind).at(-1) || null;
}

function quote(id, entry, empty) {
  const box = $(id);
  box.textContent = entry ? entry.text : empty;
  box.className = entry ? "" : "none";
}

function roundLabelMap(run) {
  const map = new Map();
  map.set(run.id, `Ticket work · ${repoName(run.repo)}`);
  (run.rounds || []).forEach((r, i) => {
    map.set(r.id, `Follow-up ${i + 1} · ${stepWhere(r)}`);
  });
  return map;
}

const AUDIT_REQUIREMENT = {
  met: { label: "Met", tone: "ok" },
  not_met: { label: "Not met", tone: "bad" },
  untested: { label: "Not tested", tone: "warn" },
};
const AUDIT_RISK_TONE = { low: "ok", medium: "warn", high: "bad" };

function auditOutcome(audit) {
  if (audit.status === "skipped") return { label: "Skipped", tone: "warn" };
  if (audit.status === "failed") return { label: "Did not finish", tone: "warn" };
  const blocked = audit.openIssues.some((i) => i.severity === "high") || audit.requirements.some((r) => r.status === "not_met");
  if (blocked) return { label: "Needs you", tone: "bad" };
  if (audit.changedAfter) return { label: "Changed after review", tone: "warn" };
  if (audit.openIssues.length > 0) return { label: "Small points open", tone: "warn" };
  return { label: "Passed", tone: "ok" };
}

function auditList(title, rows) {
  if (rows.length === 0) return [];
  const list = el("ul", "audit-list");
  list.append(...rows);
  return [el("h4", "audit-sub", title), list];
}

function auditRow(label, tone, text, detail) {
  const row = el("li", "audit-row");
  const words = el("div", "audit-words");
  words.append(el("span", "", text));
  if (detail) words.append(el("small", "soft", detail));
  row.append(el("span", `tag ${tone}`, label), words);
  return row;
}

function auditRequirementRow(r) {
  const shown = AUDIT_REQUIREMENT[r.status] || AUDIT_REQUIREMENT.untested;
  return auditRow(shown.label, shown.tone, r.text, r.evidence);
}

function auditIssueRow(issue) {
  const where = issue.line ? `${issue.file}:${issue.line}` : issue.file;
  return auditRow(issue.severity, issue.severity === "high" ? "bad" : "warn", issue.problem, `${where}. ${issue.fix}`);
}

function auditNotes(audit) {
  if (audit.status !== "done") return [el("p", "calm", `No final review for this change: ${audit.reason || "no reason recorded"}. Read it by hand.`)];
  const notes = [];
  if (audit.summary) notes.push(el("p", "", audit.summary));
  if (audit.riskReason) notes.push(el("p", "calm", `Risk: ${audit.riskReason}`));
  if (audit.changedAfter) notes.push(el("p", "calm", "Code changed after this review, so the last edits were not covered by it."));
  return notes;
}

function renderAudit(audit) {
  $("d-audit").hidden = !audit;
  if (!audit) return;
  const outcome = auditOutcome(audit);
  $("d-audit-verdict").textContent = outcome.label;
  $("d-audit-verdict").className = `tag ${outcome.tone}`;
  $("d-audit-risk").hidden = !audit.risk;
  $("d-audit-risk").textContent = audit.risk ? `${audit.risk} risk` : "";
  $("d-audit-risk").className = `tag ${AUDIT_RISK_TONE[audit.risk] || ""}`;
  $("d-audit-body").replaceChildren(
    ...auditNotes(audit),
    ...auditList("What the ticket asked for", audit.requirements.map(auditRequirementRow)),
    ...auditList("Still open", audit.openIssues.map(auditIssueRow)),
    ...auditList("Files the review did not read", audit.unread.map((file) => auditRow("Unread", "warn", file, ""))),
  );
}

function renderModelPhases(phases) {
  const list = phases || [];
  const count = $("d-models-count");
  count.textContent = list.length ? String(list.length) : "";
  count.hidden = list.length === 0;
  $("d-no-model-phases").hidden = list.length > 0;
  const rows = list.map((p) => {
    const row = el("div", "model-phase-row");
    const left = el("div", "model-phase-left");
    const phaseLabel = String(p.phase || "").replace(/-/g, " ");
    left.append(el("span", "model-phase-name", phaseLabel));
    const modelText = p.effort ? `${p.model} · ${p.effort}` : p.model;
    left.append(el("span", "pill model-phase-chip", modelText || "unknown"));
    if (p.repo) left.append(el("code", "comm-target", p.repo));
    if (p.summary) {
      const summary = el("span", "model-phase-summary", p.summary);
      summary.title = p.summary;
      left.append(summary);
    }
    const right = el("div", "model-phase-right");
    if (typeof p.costUsd === "number" && p.costUsd > 0) right.append(el("span", "soft", `$${p.costUsd.toFixed(2)}`));
    right.append(el("span", "soft", when(p.at)));
    row.append(left, right);
    return row;
  });
  $("d-model-phases").replaceChildren(...rows);
}

function renderOverview(data) {
  const journal = data.journal || [];
  const initialU = firstEntry(journal, data.run.id, "understanding");
  const initialP = firstEntry(journal, data.run.id, "purpose");
  quote("d-understanding", initialU, "Not recorded yet. The agent writes this before editing code.");
  quote("d-purpose", initialP, "Not recorded yet.");

  const latestU = latestEntry(journal, "understanding");
  const showFocus = Boolean(latestU && initialU && latestU.id !== initialU.id);
  $("d-latest-focus").hidden = !showFocus;
  if (showFocus) $("d-latest-focus-text").textContent = latestU.text;

  renderAudit(data.finalAudit || null);
  renderModelPhases(data.modelPhases || []);

  const decisions = journal.filter(isDecision);
  $("d-decision-count").textContent = decisions.length ? String(decisions.length) : "";
  $("rt-overview-n").textContent = decisions.length ? String(decisions.length) : "";
  $("d-no-decisions").hidden = decisions.length > 0;

  const labels = roundLabelMap(data.run);
  const grouped = new Map();
  for (const d of decisions) {
    const key = d.run || data.run.id;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(d);
  }
  const sections = [];
  for (const [runId, list] of grouped.entries()) {
    const box = el("div", "dec-group");
    box.append(el("h4", "", labels.get(runId) || `Run ${runId}`));
    const ol = el("ol", "decisions");
    ol.append(...list.map(decisionItem));
    box.append(ol);
    sections.push(box);
  }
  $("d-decisions").replaceChildren(...sections);

  const signOff = journal.filter(isSignOff);
  $("d-signoff").replaceChildren(...signOff.map(signOffItem));
  $("d-no-signoff").hidden = signOff.length > 0;
}

function coordEntries(journal) {
  const first = journal.findIndex((e) => COORD_KINDS.has(e.kind));
  if (first === -1) return [];
  return journal.slice(first).filter((e) => COORD_KINDS.has(e.kind) || isDecision(e));
}

function severityOf(text) {
  const match = /^\((high|medium)\)\s*/.exec(text);
  if (!match) return ["", text];
  return [match[1], text.slice(match[0].length)];
}

function coordItem(entry) {
  if (entry.kind === "review") {
    const li = el("li", "c-round");
    li.append(el("strong", "", agentName(entry.by || "reviewer")), document.createTextNode(` · ${entry.text} · ${when(entry.at)}`));
    return li;
  }
  if (entry.kind === "verdict") {
    const good = /^No open problems/.test(entry.text);
    const li = el("li", `c-verdict ${good ? "good" : "bad"}`);
    li.textContent = entry.text;
    return li;
  }
  if (entry.kind === "finding") {
    const [severity, text] = severityOf(entry.text);
    const li = el("li", "c-msg");
    li.append(el("span", "c-avatar reviewer", agentName(entry.by || "R").slice(0, 1)));
    const body = el("div", "c-body");
    const head = el("div", "c-head");
    head.append(el("strong", "", `${agentName(entry.by || "reviewer")} found`));
    if (severity) head.append(el("span", `sev ${severity}`, severity));
    body.append(head, el("p", "c-text", text));
    if (entry.why) body.append(el("p", "c-fix", entry.why));
    li.append(body);
    return li;
  }
  const writer = agentName(view.state ? view.state.team.writer : "agent");
  const li = el("li", "c-msg");
  li.append(el("span", "c-avatar writer", writer.slice(0, 1)));
  const body = el("div", "c-body");
  body.append(el("strong", "", `${writer} replied`), el("p", "c-text", entry.text));
  if (entry.why) body.append(el("p", "c-fix", entry.why));
  li.append(body);
  return li;
}

function teamMember(name, role, className) {
  const span = el("span", "member");
  span.append(el("span", `c-avatar ${className}`, name.slice(0, 1)), el("b", "", name), el("span", "calm", role));
  return span;
}

function renderCoordination(data) {
  const entries = coordEntries(data.journal || []);
  const team = view.state ? view.state.team : null;
  const on = Boolean(team && team.reviewer);
  const show = entries.length > 0 || (on && data.run.status === "running");
  $("rt-coord").hidden = !show;
  if (!show && view.rtab === "coord") setRunTab("timeline");
  const rounds = entries.filter((e) => e.kind === "review").length;
  $("rt-coord-n").textContent = rounds ? String(rounds) : "";
  $("d-coord-count").textContent = rounds ? many(rounds, "round") : "";
  if (!show) return;
  const writer = agentName(team ? team.writer : "agent");
  const said = entries.find((e) => COORD_KINDS.has(e.kind) && e.by);
  const reviewerName = agentName(said ? said.by : (team && team.reviewer) || "reviewer");
  $("d-coord-team").replaceChildren(teamMember(writer, "writes", "writer"), teamMember(reviewerName, "reviews read-only", "reviewer"));
  $("d-coord-feed").replaceChildren(...entries.map(coordItem));
  $("d-no-coord").hidden = entries.length > 0;
}

function stepRange(f) {
  if (f.firstAction === f.lastAction) return `step #${f.firstAction}`;
  return `steps #${f.firstAction} to #${f.lastAction}`;
}

function labelButton(f, text, label) {
  const b = el("button", "ghost small", text);
  b.type = "button";
  b.addEventListener("click", () => {
    b.disabled = true;
    act(`/api/findings/${f.id}/label`, { label }, "Saved. Helps tune the supervisor.");
  });
  return b;
}

function flagCard(f) {
  const card = el("article", `rn-flag ${f.severity}`);
  const head = el("div", "rn-flag-head");
  head.append(el("strong", "", SIGNAL_LABEL[f.signal] || f.signal), el("span", `sev ${f.severity}`, SEVERITY_LABEL[f.severity]));
  const foot = el("div", "finding-foot");
  const taken = f.taken === "stopped" ? "Stopped run" : "Flagged";
  foot.append(el("span", "calm", `${taken} · ${stepRange(f)} · ${time(f.updatedAt)}`));
  const actions = el("div", "ask-actions");
  if (f.label) actions.append(el("span", `finding-label ${f.label}`, f.label === "valid" ? "Marked valid" : "Marked false alarm"));
  else if (canAct()) actions.append(labelButton(f, "Valid", "valid"), labelButton(f, "False alarm", "false_alarm"));
  foot.append(actions);
  card.append(head, el("p", "rn-flag-text", f.reason), foot);
  return card;
}

function modelChecks(events) {
  return events.filter((e) => e.event === "supervisor.verdict");
}

function activeReviewingFor(reviews, events) {
  const cutoff = Date.now() - REVIEWING_WINDOW_MS;
  for (const rev of reviews) {
    if (rev.status !== "pending") continue;
    const started = events.filter((e) => e.event === "supervisor.review_start" && e.run === rev.run && Date.parse(e.at) >= Date.parse(rev.at) && Date.parse(e.at) >= cutoff).at(-1);
    if (started) return { run: rev.run, since: started.at };
  }
  return null;
}

function reviewBadge(review, reviewing) {
  if (review.status === "done") return el("span", `sev ${review.verdict}`, VERDICT_LABEL[review.verdict] || review.verdict);
  if (review.status === "failed") return el("span", "sev stop", "Review failed");
  const active = reviewing && reviewing.run === review.run;
  return el("span", "sev info", active ? "Reviewing now" : "Queued");
}

function problemRow(problem) {
  const li = el("li", "az-problem");
  li.append(el("span", `sev ${problem.severity}`, PROBLEM_LABEL[problem.severity] || problem.severity), el("span", null, problem.text));
  return li;
}

function problemList(list) {
  const ul = el("ul", "az-problem-list");
  ul.append(...list.map(problemRow));
  return ul;
}

function reviewBody(review, reviewing) {
  if (review.status === "failed") return [el("p", "az-summary bad", `Review failed: ${review.problem || "no reason given"}.`)];
  if (review.status === "pending") {
    const active = reviewing && reviewing.run === review.run;
    return [el("p", "az-summary", active ? "Reading the run now." : "Queued for review.")];
  }
  const agent = (review.problems || []).filter((p) => p.for === "agent");
  const setup = (review.problems || []).filter((p) => p.for === "setup");
  const parts = [el("p", "az-summary", review.summary)];
  if (agent.length) {
    const box = el("div", "az-found");
    box.append(el("h4", null, `Agent issues (${agent.length})`), problemList(agent));
    parts.push(box);
  }
  if (setup.length) {
    const details = keptOpen(el("details", "az-found"), `setup:${review.run}`);
    details.append(el("summary", null, `${many(setup.length, "setup issue")} (environment, not agent)`), problemList(setup));
    parts.push(details);
  }
  return parts;
}

function rnLessonCard(lesson) {
  const source = el("div", "az-sources");
  source.append(el("span", null, lesson.count > 1 ? `Seen in ${lesson.count} runs` : "From this run"));
  return lessonCardWith(lesson, source);
}

function renderFindings(data) {
  const findings = data.findings || [];
  const reviews = data.reviews && data.reviews.length ? data.reviews : data.review ? [data.review] : [];
  const lessons = data.lessons || [];
  const reviewing = activeReviewingFor(reviews, data.events || []);

  const badgeParts = [];
  if (reviews[0] && reviews[0].verdict) badgeParts.push(reviews[0].verdict);
  if (findings.length > 0) badgeParts.push(`${findings.length}`);
  $("rt-supervisor-n").textContent = badgeParts.join(" · ");

  const key = JSON.stringify([findings, reviews, lessons, data.read, data.run.status, modelChecks(data.events || []).length, canAct(), reviewing]);
  if (key === view.findingsKey) return;
  view.findingsKey = key;

  const labels = roundLabelMap(data.run);
  const parts = [];

  const revCard = el("section", "panel");
  const revHead = el("div", "panel-head");
  const titleWrap = el("div", "panel-title-wrap");
  titleWrap.append(el("h3", "", "Post-run reviews"));
  if (data.run.status === "running") titleWrap.append(el("span", "sev info", "Watching"));
  else if (reviews[0]) titleWrap.append(reviewBadge(reviews[0], reviewing));
  else titleWrap.append(el("span", "sev", "Not reviewed"));
  revHead.append(titleWrap);
  if (reviews.length > 0) revHead.append(el("span", "calm", many(reviews.length, "review")));
  revCard.append(revHead);

  if (data.run.status === "running") {
    const checks = modelChecks(data.events || []);
    const last = checks.at(-1);
    const msg = last ? `Watching live. ${many(checks.length, "model check")} so far; latest says ${CHECK_LABEL[last.status] || last.status}.` : "Watching live with automated signal checks.";
    revCard.append(el("p", "calm", msg));
  }
  if (reviews.length === 0 && data.run.status !== "running") {
    const disabled = view.state && view.state.supervisor && !view.state.supervisor.review;
    revCard.append(el("p", "calm", disabled ? "Supervisor post-run reviews are turned off in Rules → Rule book." : "No review recorded for this run."));
  }
  for (const rev of reviews) {
    const box = el("div", "az-review");
    const head = el("div", "az-review-head");
    const whenText = rev.doneAt ? `${ago(rev.doneAt)} · ${money(rev.costUsd)}` : `queued ${ago(rev.at)}`;
    head.append(el("strong", "", labels.get(rev.run) || `Run ${rev.run}`), reviewBadge(rev, reviewing), el("span", "az-when", whenText));
    box.append(head, ...reviewBody(rev, reviewing));
    revCard.append(box);
  }
  parts.push(revCard);

  if (lessons.length > 0) {
    const lesCard = el("section", "panel");
    const h = el("div", "panel-head");
    h.append(el("h3", "", `Lessons learned (${lessons.length})`));
    const grid = el("div", "az-lesson-grid");
    grid.append(...lessons.map(rnLessonCard));
    lesCard.append(h, grid);
    parts.push(lesCard);
  }

  if (findings.length > 0) {
    const flagPanel = el("section", "panel");
    const h = el("div", "panel-head");
    h.append(el("h3", "", `Live flags (${findings.length})`));
    flagPanel.append(h, ...findings.map(flagCard));
    parts.push(flagPanel);
  }

  $("d-findings").replaceChildren(...parts);
}

const CHAT_MODE_INFO = {
  ask: {
    hint: "Ask questions about the diff, root cause, or design decisions. Read-only, does not edit files.",
    placeholder: "Ask a question about this ticket's changes... (Cmd+Enter to send)",
    button: "Ask",
  },
  rework: {
    hint: "Edits the open PR branch, or creates a fresh follow-up branch & PR for merged or failed tickets.",
    placeholder: "Describe what to change or rework... (Cmd+Enter to send)",
    button: "Rework & push",
  },
  staging: {
    hint: "Runs Playwright against the preview URL (or a local dev server) before merge, or your configured staging URL after merge.",
    placeholder: "Optional: specific screen, state, or flow to verify on staging... (leave blank for full ticket check)",
    button: "Run staging check",
  },
};

function setChatMode(mode) {
  view.chatMode = CHAT_MODE_INFO[mode] ? mode : "ask";
  const composer = $("chat-composer");
  if (composer) composer.className = `chat-composer mode-${view.chatMode}`;
  for (const btn of document.querySelectorAll(".chat-mode-btn")) {
    const on = btn.dataset.cmode === view.chatMode;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  const info = CHAT_MODE_INFO[view.chatMode];
  $("chat-mode-hint").textContent = info.hint;
  $("chat-input").placeholder = info.placeholder;
  $("chat-send").textContent = info.button;
  updateChatControls();
}

function autoResizeChatInput() {
  const input = $("chat-input");
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(220, Math.max(68, input.scrollHeight))}px`;
}

function updateChatControls() {
  const busy = Boolean(view.detail && view.detail.chat && view.detail.chat.busy);
  const editable = canAct();
  $("chat-input").disabled = false;
  $("chat-send").disabled = !editable || busy;
  $("stg-run-now").disabled = !editable || busy;
  const lockInline = $("chat-lock-inline");
  if (lockInline) lockInline.hidden = editable;
  if (!editable) $("chat-send").title = "Unlock with the dashboard token first";
  else if (busy) $("chat-send").title = "Wait for the current chat request to finish";
  else $("chat-send").title = "";
}

function renderShotLightbox() {
  const list = view.lightboxShots || [];
  if (list.length === 0) return;
  const idx = Math.max(0, Math.min(view.lightboxIdx || 0, list.length - 1));
  view.lightboxIdx = idx;
  const item = list[idx];
  $("shot-lb-count").textContent = `${idx + 1} / ${list.length}`;
  $("shot-lb-cap").textContent = item.caption || item.file;
  $("shot-lb-img").src = item.url;
  $("shot-lb-img").alt = item.caption || item.file;
  $("shot-lb-raw").href = item.url;
  $("shot-lb-prev").disabled = idx <= 0;
  $("shot-lb-next").disabled = idx >= list.length - 1;
}

function openShotLightbox(items, idx) {
  view.lightboxShots = items;
  view.lightboxIdx = idx;
  renderShotLightbox();
  const dlg = $("shot-lightbox");
  if (dlg && !dlg.open) dlg.showModal();
}

function chatShotsNode(checkId, shots) {
  if (!checkId || !shots || shots.length === 0) return null;
  const items = shots.map((s) => ({
    file: s.file,
    caption: s.caption || s.file,
    url: `/api/staging/screenshots/${encodeURIComponent(checkId)}/${encodeURIComponent(s.file)}`,
  }));
  const wrap = el("div", "stg-shots");
  items.forEach((item, i) => {
    const btn = el("button", "stg-shot-link");
    btn.type = "button";
    btn.title = "Click to zoom screenshot";
    const frame = el("div", "stg-shot-frame");
    const img = document.createElement("img");
    img.src = item.url;
    img.alt = item.caption;
    img.loading = "lazy";
    frame.append(img);
    if (items.length > 1) frame.append(el("span", "stg-shot-num", `${i + 1}/${items.length}`));
    btn.append(frame, el("span", "stg-shot-cap", item.caption));
    btn.addEventListener("click", () => openShotLightbox(items, i));
    wrap.append(btn);
  });
  return wrap;
}

function chatMessageNode(msg) {
  const item = el("div", `chat-msg ${msg.role}`);
  const head = el("div", "chat-msg-head");
  const modeLabel = msg.mode === "rework" ? "Rework" : msg.mode === "staging" ? "Staging" : "Ask";
  head.append(
    el("span", "chat-who", msg.role === "user" ? "You" : "Foreman"),
    el("span", `pill chat-mode-pill is-${msg.mode}`, modeLabel),
  );
  if (msg.meta && msg.meta.model) head.append(el("span", "soft", msg.meta.effort ? `${msg.meta.model} · ${msg.meta.effort}` : msg.meta.model));
  if (msg.meta && msg.meta.sha) head.append(el("code", "chat-sha", msg.meta.sha));
  if (msg.costUsd > 0) head.append(el("span", "soft", money(msg.costUsd)));
  head.append(el("span", "soft chat-at", when(msg.at)));
  const body = el("div", msg.role === "assistant" ? "chat-msg-body md-view" : "chat-msg-body");
  if (msg.role === "assistant") renderMarkdownInto(body, msg.text);
  else body.textContent = msg.text;
  item.append(head, body);
  if (msg.meta && msg.meta.stagingCheckId && msg.meta.screenshots && msg.meta.screenshots.length > 0) {
    const gallery = chatShotsNode(msg.meta.stagingCheckId, msg.meta.screenshots);
    if (gallery) item.append(gallery);
  }
  return item;
}

function nameList(names) {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function slotWaitText(waiting) {
  const parts = [];
  const { running, ahead } = waiting;
  if (running.length > 0) parts.push(`${nameList(running)} ${running.length === 1 ? "is" : "are"} running now.`);
  if (ahead > 0) parts.push(`${many(ahead, "other run")} ${ahead === 1 ? "goes" : "go"} first.`);
  parts.push("It starts by itself as soon as a slot is free.");
  return parts.join(" ");
}

function chatBusyLines(chat) {
  if (chat.waiting) {
    return [`${CHAT_NAME[chat.activeMode] || "This"} is waiting for a free slot (${waitedFor(chat.waiting)})`, slotWaitText(chat.waiting)];
  }
  const title = CHAT_WORK[chat.activeMode] || "Working";
  const step = chat.runId ? view.nowByRun.get(chat.runId) : "";
  return [chat.since ? `${title} (${waitedFor(chat)})` : title, step || "Getting the code ready."];
}

function renderChatBusy(chat) {
  $("chat-busy").hidden = !chat.busy;
  if (!chat.busy) return;
  const [title, sub] = chatBusyLines(chat);
  $("chat-busy").classList.toggle("is-waiting", Boolean(chat.waiting));
  $("chat-busy-text").textContent = title;
  $("chat-busy-sub").textContent = sub;
  $("chat-follow").hidden = Boolean(chat.waiting) || chat.activeMode === "ask";
  $("chat-cancel").hidden = !chat.waiting;
  $("chat-cancel").disabled = !canAct();
}

function renderChat(data) {
  const chat = data.chat || { busy: false, activeMode: null, messages: [] };
  const msgs = chat.messages || [];
  $("rt-chat-n").textContent = msgs.length > 0 ? String(msgs.length) : "";
  $("chat-empty").hidden = msgs.length > 0;
  renderChatBusy(chat);
  const key = JSON.stringify({ len: msgs.length, last: msgs.at(-1)?.id ?? 0, busy: chat.busy });
  if (key !== view.chatKey) {
    view.chatKey = key;
    const feed = $("chat-feed");
    feed.replaceChildren(...msgs.map(chatMessageNode));
    feed.scrollTop = feed.scrollHeight;
  }
  updateChatControls();
}

function stagingCardNode(check) {
  const card = el("article", `stg-card stg-${check.status}`);
  const head = el("div", "stg-card-head");
  const phaseLabel = check.phase === "before_merge" ? "Before merge" : check.phase === "after_merge" ? "After merge" : "Manual";
  const pillTone = check.status === "passed" ? "ok" : check.status === "failed" ? "bad" : check.status === "running" ? "review" : "";
  head.append(
    el("span", `pill ${pillTone}`, check.status),
    el("strong", null, phaseLabel),
    el("code", "stg-url", check.targetUrl),
    el("span", "soft stg-at", `${when(check.startedAt)}${check.costUsd > 0 ? ` · ${money(check.costUsd)}` : ""}`),
  );
  card.append(head);
  if (check.summary) card.append(el("p", "stg-summary", check.summary));
  const items = (check.details && check.details.checks) || [];
  if (items.length > 0) {
    const ul = el("ul", "stg-checks");
    for (const c of items) {
      const li = el("li", c.status === "passed" ? "ok" : "bad");
      const text = el("span", "stg-text");
      text.append(el("strong", null, c.name), c.detail ? el("span", "calm", `: ${c.detail}`) : "");
      li.append(el("span", "stg-mark", c.status === "passed" ? "✓" : "✗"), text);
      ul.append(li);
    }
    card.append(ul);
  }
  const cErrs = (check.details && check.details.consoleErrors) || [];
  const nErrs = (check.details && check.details.networkErrors) || [];
  if (cErrs.length > 0 || nErrs.length > 0) {
    const meta = [];
    if (cErrs.length > 0) meta.push(`${cErrs.length} console error(s): ${cErrs.slice(0, 2).join("; ")}`);
    if (nErrs.length > 0) meta.push(`${nErrs.length} network error(s): ${nErrs.slice(0, 2).join("; ")}`);
    card.append(el("p", "stg-errs", meta.join(" · ")));
  }
  const gallery = chatShotsNode(check.id, check.screenshots);
  if (gallery) card.append(gallery);
  return card;
}

function renderStaging(data) {
  const checks = data.stagingChecks || [];
  const latest = checks[0] || null;
  const badge = $("rt-staging-n");
  badge.textContent = checks.length > 0 ? String(checks.length) : "";
  const pill = $("stg-badge");
  if (latest) {
    pill.textContent = latest.status;
    pill.className = `pill ${latest.status === "passed" ? "ok" : latest.status === "failed" ? "bad" : latest.status === "running" ? "review" : ""}`;
    pill.hidden = false;
  } else {
    pill.hidden = true;
  }
  $("stg-empty").hidden = checks.length > 0;
  const key = JSON.stringify(checks.map((c) => [c.id, c.status, c.endedAt, c.screenshots.length]));
  if (key !== view.stagingKey) {
    view.stagingKey = key;
    $("stg-list").replaceChildren(...checks.map(stagingCardNode));
  }
  updateChatControls();
}

async function sendChatMessage(overrideMode, overrideText) {
  if (!view.detail) return;
  if (!canAct()) {
    openTokenPop();
    return notice("Unlock with the dashboard token first.");
  }
  const ticket = view.detail.run.ticket;
  const mode = overrideMode || view.chatMode;
  const input = $("chat-input");
  const message = overrideText !== undefined ? overrideText : input.value.trim();
  const errBox = $("chat-err");
  errBox.hidden = true;
  if (!message && mode !== "staging") {
    errBox.textContent = "Enter a message first.";
    errBox.hidden = false;
    return;
  }
  $("chat-send").disabled = true;
  $("stg-run-now").disabled = true;
  try {
    const res = await post(`/api/tickets/${encodeURIComponent(ticket)}/chat`, {
      mode,
      message,
      runId: view.detail.run.id,
    });
    if (overrideText === undefined) {
      input.value = "";
      autoResizeChatInput();
    }
    view.detail.chat = res.state;
    view.detail.stagingChecks = res.state.stagingChecks;
    renderChat(view.detail);
    renderStaging(view.detail);
    refresh();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.hidden = false;
    if (mode === "staging") notice(`Staging check did not start: ${err.message}`, true);
    updateChatControls();
  }
}

const COMM_ACTION_LABEL = {
  pr_opened: "PR opened",
  pr_opened_draft: "Draft PR opened",
  pr_comment: "PR comment",
  review_reply: "Review reply",
  pr_marked_ready: "PR ready",
  linear_comment: "Linear comment",
  linear_status: "Status change",
  linear_assignee: "Assignee changed",
  linear_labels: "Labels updated",
};

function commActionText(action) {
  if (COMM_ACTION_LABEL[action]) return COMM_ACTION_LABEL[action];
  return String(action || "").replace(/^notify_/, "Notify: ").replace(/_/g, " ");
}

function commEditableBody(action) {
  return action !== "linear_status" && action !== "linear_labels";
}

function commCardNode(item, showTicket) {
  const status = item.status || "sent";
  const card = el("article", `comm-card is-${status}`);
  const head = el("div", "comm-head");
  const left = el("div", "comm-head-left");
  const plat = String(item.platform || "other").toLowerCase();
  left.append(
    el("span", `pill comm-plat ${plat}`, plat === "github" ? "GitHub" : plat === "linear" ? "Linear" : plat === "slack" ? "Slack" : plat),
    el("span", "comm-action", commActionText(item.action)),
  );
  if (status === "pending") left.append(el("span", "pill comm-status pending", "Pending approval"));
  if (status === "rejected") left.append(el("span", "pill comm-status rejected", "Rejected"));
  if (showTicket && item.ticket) left.append(el("span", "pill comm-ticket", item.ticket));
  if (item.target && item.target !== item.ticket) left.append(el("code", "comm-target", item.target));
  if (item.url) {
    left.append(webLink("comm-link", "Open ↗", item.url));
  }
  head.append(left, el("span", "soft comm-time", when(item.at)));
  card.append(head);

  let editor = null;
  if (status === "pending" && commEditableBody(item.action)) {
    editor = document.createElement("textarea");
    editor.className = "comm-edit";
    editor.value = item.body || "";
    editor.disabled = !canAct();
    editor.setAttribute("aria-label", `Edit ${commActionText(item.action)} before sending`);
    card.append(editor);
  } else if (item.body) {
    const bodyEl = el("div", "comm-body md-view");
    renderMarkdownInto(bodyEl, item.body, "");
    card.append(bodyEl);
  }

  if (status === "pending") {
    const actions = el("div", "comm-actions");
    if (!canAct()) {
      actions.append(el("span", "soft", "Unlock with dashboard token to approve or reject."));
    } else {
      const rejectBtn = el("button", "ghost small", "Reject");
      rejectBtn.type = "button";
      const approveBtn = el("button", "go small", "Approve & send");
      approveBtn.type = "button";
      approveBtn.addEventListener("click", async () => {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        approveBtn.textContent = "Sending...";
        try {
          const payload = editor ? { body: editor.value } : {};
          await post(`/api/communications/${item.id}/approve`, payload);
          notice(`Sent ${commActionText(item.action)} to ${item.platform}.`);
          refresh();
          if (view.detail) loadDetail();
          if (view.actTab === "comms") loadGlobalComms();
        } catch (err) {
          approveBtn.disabled = false;
          rejectBtn.disabled = false;
          approveBtn.textContent = "Approve & send";
          notice(`Could not send: ${err.message}`);
        }
      });
      rejectBtn.addEventListener("click", async () => {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        try {
          await post(`/api/communications/${item.id}/reject`, {});
          notice(`Rejected ${commActionText(item.action)}.`);
          refresh();
          if (view.detail) loadDetail();
          if (view.actTab === "comms") loadGlobalComms();
        } catch (err) {
          approveBtn.disabled = false;
          rejectBtn.disabled = false;
          notice(`Could not reject: ${err.message}`);
        }
      });
      actions.append(rejectBtn, approveBtn);
    }
    card.append(actions);
  }

  return card;
}

const COMM_PLAT_LABEL = { all: "All", pending: "Pending", github: "GitHub", linear: "Linear", slack: "Slack" };

function renderComms(data) {
  const ticket = data.run?.ticket || "";
  if (view.commsTicket !== ticket) {
    view.commsTicket = ticket;
    if (view.commsPlat !== "pending") view.commsPlat = "all";
  }
  const all = data.communications || [];
  const pendingCount = all.filter((c) => c.status === "pending").length;
  $("rt-comms-n").textContent = pendingCount > 0 ? `${all.length} · ${pendingCount} pending` : (all.length > 0 ? String(all.length) : "");
  const badge = $("comms-badge");
  badge.textContent = pendingCount > 0 ? `${pendingCount} pending` : (all.length > 0 ? `${all.length}` : "");
  badge.className = pendingCount > 0 ? "pill comm-status pending" : "pill";
  badge.hidden = all.length === 0;
  const counts = { all: all.length, pending: pendingCount, github: 0, linear: 0, slack: 0 };
  for (const c of all) {
    if (c.platform in counts) counts[c.platform] += 1;
  }
  const plat = view.commsPlat || "all";
  for (const b of $("comms-filters").querySelectorAll("button")) {
    const key = b.dataset.cplat || "all";
    b.classList.toggle("on", key === plat);
    const n = counts[key] ?? 0;
    b.textContent = n > 0 ? `${COMM_PLAT_LABEL[key] || key} (${n})` : (COMM_PLAT_LABEL[key] || key);
  }
  const filtered = plat === "all"
    ? all
    : plat === "pending"
      ? all.filter((c) => c.status === "pending")
      : all.filter((c) => c.platform === plat);
  const list = $("comms-list");
  if (!document.activeElement || !list.contains(document.activeElement)) {
    list.replaceChildren(...filtered.map((c) => commCardNode(c, false)));
  }
  $("comms-empty").hidden = filtered.length > 0;
  $("comms-empty").textContent = all.length === 0
    ? "No third-party communications recorded for this ticket yet."
    : plat === "pending"
      ? "No messages waiting for approval on this ticket."
      : `No ${COMM_PLAT_LABEL[plat] || plat} communications recorded for this ticket.`;
}

function setActivityTab(tab) {
  view.actTab = tab === "comms" ? "comms" : "events";
  const isComms = view.actTab === "comms";
  $("act-tab-events").classList.toggle("on", !isComms);
  $("act-tab-events").setAttribute("aria-selected", String(!isComms));
  $("act-tab-comms").classList.toggle("on", isComms);
  $("act-tab-comms").setAttribute("aria-selected", String(isComms));
  $("hide-halted-wrap").hidden = isComms;
  $("global-comms-status").hidden = !isComms;
  $("global-comms-plat").hidden = !isComms;
  $("feed").hidden = isComms;
  $("global-comms-wrap").hidden = !isComms;
  if (isComms) {
    loadGlobalComms();
  } else {
    $("global-comms-empty").hidden = true;
  }
}

async function loadGlobalComms() {
  try {
    const params = new URLSearchParams({ limit: "200" });
    const plat = $("global-comms-plat").value;
    const status = $("global-comms-status").value;
    if (plat) params.set("platform", plat);
    if (status) params.set("status", status);
    view.globalComms = await getJson(`/api/communications?${params.toString()}`);
    renderGlobalComms();
  } catch (err) {
    notice(`Could not load communications: ${err.message}`);
  }
}

function renderGlobalComms() {
  const query = ($("log-filter").value || "").trim().toLowerCase();
  const items = (view.globalComms || []).filter((c) => {
    if (!query) return true;
    const hay = `${c.ticket} ${c.platform} ${c.action} ${c.target} ${c.body}`.toLowerCase();
    return hay.includes(query);
  });
  const wrap = $("global-comms-wrap");
  wrap.replaceChildren(...items.map((c) => commCardNode(c, true)));
  $("global-comms-empty").hidden = view.actTab !== "comms" || items.length > 0;
}

function renderDetail(data) {
  view.detail = data;
  $("detail-empty").hidden = true;
  $("detail").hidden = false;
  renderCaseHead(data);
  renderSteps(data);
  renderAsks(data.questions || []);
  renderLeft(data.run);
  renderHistory(data);
  renderChat(data);
  renderStaging(data);
  renderComms(data);
  renderOverview(data);
  renderFindings(data);
  renderCoordination(data);
  renderTicketRulesBadge(data);
}

function renderTicketRulesBadge(data) {
  const pill = $("rt-rules-n");
  const custom = Boolean(data.hasCustomRules);
  pill.textContent = custom ? "Custom" : "";
  pill.className = custom ? "tab-n custom" : "tab-n";
  if (view.rtab === "rules" && view.ticketRulesTicket !== data.run.ticket) {
    loadTicketRules(data.run.ticket, true);
  }
}

function ticketRulesDirty() {
  return $("tr-text").value !== view.ticketRulesSaved;
}

function updateTicketRulesButtons() {
  const editable = canAct();
  const ticket = view.ticketRulesTicket || (view.detail ? view.detail.run.ticket : "ticket");
  $("tr-text").readOnly = !editable;
  $("tr-check").disabled = !editable;
  $("tr-reset").hidden = !view.ticketRulesOverridden;
  $("tr-reset").disabled = !editable;
  const checked = view.ticketRulesChecked === $("tr-text").value;
  $("tr-save").disabled = !editable || !checked || (!ticketRulesDirty() && view.ticketRulesOverridden);
  $("tr-save").textContent = `Save for ${ticket}`;
  $("tr-save").title = rulesSaveTitle($("tr-save").disabled, checked);
  if (!editable) {
    $("tr-hint").textContent = "Unlock with the dashboard token to edit ticket rules. Read-only right now.";
  } else if (view.ticketRulesOverridden) {
    $("tr-hint").textContent = `${ticket} uses its own copy of the rule book. Changes here affect only ${ticket}; global rules stay unchanged.`;
  } else {
    $("tr-hint").textContent = `Inheriting global rules. Edit below, press Check, then Save to create a copy for ${ticket} only. Global rules stay unchanged.`;
  }
}

function renderTicketRulesDiffs(overridden, diffs) {
  const box = $("tr-diffs");
  const show = Boolean(overridden && diffs && diffs.length > 0);
  box.hidden = !show;
  if (!show) return;
  $("tr-diff-list").replaceChildren(...diffs.map(changeLine));
}

function applyTicketRulesData(data) {
  view.ticketRulesTicket = data.ticket;
  view.ticketRulesOverridden = Boolean(data.overridden);
  view.ticketRulesBase = data.hash;
  view.ticketRulesSaved = data.text;
  view.ticketRulesChecked = null;
  $("tr-title").textContent = `Rules for ${data.ticket}`;
  $("tr-badge").textContent = data.overridden ? "Custom copy" : "Global";
  $("tr-badge").className = data.overridden ? "pill review" : "pill";
  $("tr-file").textContent = data.file;
  $("tr-text").value = data.text;
  renderTicketRulesDiffs(data.overridden, data.diffs || []);
  const pill = $("rt-rules-n");
  pill.textContent = data.overridden ? "Custom" : "";
  pill.className = data.overridden ? "tab-n custom" : "tab-n";
  updateTicketRulesButtons();
}

async function loadTicketRules(ticket, force) {
  if (!ticket) return;
  if (!force && view.ticketRulesTicket === ticket && ticketRulesDirty()) return;
  try {
    const data = await getJson(`/api/tickets/${encodeURIComponent(ticket)}/rules`);
    applyTicketRulesData(data);
    showResult("tr-result", null);
  } catch (err) {
    showResult("tr-result", { kind: "bad", title: `Could not load rules for ${ticket}`, lines: [err.message] });
  }
}

async function checkTicketRulebook() {
  const ticket = view.ticketRulesTicket;
  if (!ticket) return;
  const text = $("tr-text").value;
  try {
    const data = await post(`/api/tickets/${encodeURIComponent(ticket)}/rules/check`, { text });
    view.ticketRulesChecked = data.ok ? text : null;
    showResult("tr-result", checkResult(data));
  } catch (err) {
    showResult("tr-result", { kind: "bad", title: "Could not check", lines: [err.message] });
  }
  updateTicketRulesButtons();
}

async function saveTicketRulebook() {
  const ticket = view.ticketRulesTicket;
  if (!ticket) return;
  const text = $("tr-text").value;
  try {
    const data = await post(`/api/tickets/${encodeURIComponent(ticket)}/rules`, { text, base: view.ticketRulesBase });
    if (!data.ok) return showResult("tr-result", checkResult(data));
    applyTicketRulesData({ ticket, overridden: true, text, hash: data.hash, file: data.file, diffs: data.diffsFromGlobal });
    showResult("tr-result", { kind: "good", title: `Saved for ${ticket} only. Applied on the next pass.`, changes: data.changes });
    notice(`Saved custom rules for ${ticket}. Global rules unchanged.`);
    refresh();
    loadDetail();
  } catch (err) {
    showResult("tr-result", { kind: "bad", title: "Not saved", lines: [err.message] });
  } finally {
    updateTicketRulesButtons();
  }
}

async function resetTicketRulebook() {
  const ticket = view.ticketRulesTicket;
  if (!ticket) return;
  const ok = await askConfirm({
    title: `Reset ${ticket} to global rules?`,
    body: `The custom rule copy for ${ticket} will be removed and it will inherit the global rule book again.`,
    confirmLabel: "Reset to global",
    tone: "warn",
  });
  if (!ok) return;
  try {
    const data = await post(`/api/tickets/${encodeURIComponent(ticket)}/rules/reset`, {});
    applyTicketRulesData(data);
    showResult("tr-result", { kind: "good", title: `Reset. ${ticket} now uses global rules.`, lines: [] });
    notice(`${ticket} reset to global rules.`);
    refresh();
    loadDetail();
  } catch (err) {
    showResult("tr-result", { kind: "bad", title: "Could not reset", lines: [err.message] });
  }
}

function forgetRunView() {
  view.detail = null;
  view.tlPr = "all";
  view.asksKey = "";
  view.findingsKey = "";
  view.leftKey = "";
  view.chatKey = "";
  view.stagingKey = "";
  view.ticketRulesTicket = null;
  view.ticketRulesOverridden = false;
  view.ticketRulesBase = "";
  view.ticketRulesSaved = "";
  view.ticketRulesChecked = null;
  view.historyNodes.clear();
  view.openSteps.clear();
  view.stepFilters.clear();
  view.openActions.clear();
  view.actionCache.clear();
  view.seen.delete("actions");
}

async function loadDetail() {
  const id = view.selectedRun;
  if (!id) return;
  try {
    const data = await getJson(`/api/runs/${encodeURIComponent(id)}`);
    if (id !== view.selectedRun) return;
    if (data.run.id !== id) {
      view.selectedRun = data.run.id;
      setHash(`#run=${data.run.id}`);
      if (view.state) {
        renderRuns(view.state);
        renderAttentionViews(view.state);
      }
    }
    renderDetail(data);
  } catch (err) {
    notice(`Could not load run ${id}: ${err.message}`, true);
  }
}

function scheduleDetail() {
  if (view.detailTimer) return;
  view.detailTimer = setTimeout(() => {
    view.detailTimer = null;
    loadDetail();
  }, 400);
}

function selectRun(id, userClicked = false) {
  if (id !== view.selectedRun) {
    forgetRunView();
    setRunTab("timeline");
  }
  view.selectedRun = id;
  if (view.page === "runs") setHash(`#run=${id}`);
  if (userClicked) {
    $("workspace").classList.add("mobile-detail");
    $("main").scrollTop = 0;
    window.scrollTo({ top: 0, behavior: "instant" });
  }
  if (view.state) renderRuns(view.state);
  loadDetail();
}

function openRun(id) {
  showPage("runs");
  selectRun(id, true);
}

function openAnalyzer(lesson) {
  view.azFocus = lesson;
  view.analyzerKey = "";
  showPage("analyzer");
}

function runsHash() {
  return view.selectedRun ? `#run=${view.selectedRun}` : "";
}

function revealNavButton(button) {
  const nav = button.parentElement;
  if (nav.scrollWidth <= nav.clientWidth) return;
  nav.scrollLeft = button.offsetLeft - nav.offsetLeft - (nav.clientWidth - button.offsetWidth) / 2;
}

function showPage(name) {
  const target = PAGES.includes(name) ? name : "today";
  view.page = target;
  $("workspace").classList.toggle("no-side", target !== "runs");
  $("main").scrollTop = 0;
  window.scrollTo({ top: 0, behavior: "instant" });
  for (const p of PAGES) {
    $(`page-${p}`).hidden = p !== target;
    const btn = $(`nav-${p}`);
    btn.classList.toggle("on", p === target);
    if (p === target) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  revealNavButton($(`nav-${target}`));
  setHash(target === "runs" ? runsHash() : `#${target}`);
  if (target === "today") renderToday(view.state);
  if (target === "rules") {
    loadRulebook(false);
    loadCoding(view.codingScope, false);
  }
  if (target === "activity" && view.actTab === "comms") loadGlobalComms();
  if (target === "tickets") loadMyTickets(false);
  if (target === "analytics") loadAnalytics();
  if (target === "analyzer") loadAnalyzer();
  if (target === "architecture") loadArchitectureList();
  if (target === "settings") {
    loadModelSettings(false);
    loadOutboundSettings();
    if (view.settingsTab === "schedule") loadScheduleSettings();
    loadSecrets();
    loadMcpServers();
    loadSkills();
  }
}

function pageFromHash() {
  const name = location.hash.slice(1);
  return PAGES.includes(name) ? name : null;
}

function followHash() {
  const run = runFromHash();
  const page = pageFromHash();
  if (run) openRun(run);
  else if (page) showPage(page);
  return Boolean(run || page);
}

function runFromHash() {
  const match = /^#run=([a-f0-9]{8})$/.exec(location.hash);
  return match ? match[1] : null;
}

function fact(list, name, value) {
  list.append(el("dt", "", name), el("dd", "", value));
}

function facts(id, rows) {
  const list = $(id);
  list.replaceChildren();
  for (const [name, value] of rows) fact(list, name, value);
}

function chips(id, items) {
  $(id).replaceChildren(...items.map((item) => el("code", "", item)));
}

function capText(value, format) {
  if (value === null || value === undefined || value <= 0) return "no cap";
  return format(value);
}

function renderRules(state) {
  const g = state.guardrails;
  const l = state.limits;
  facts("per-run", [["Max parallel", String(l.maxConcurrentRuns || 3)], ["Cost cap", money(l.costCapUsd)], ["Time limit", `${l.engineTimeoutMinutes} min`], ["Silent stall", `${l.stallMinutes} min`], ["Check retries", String(l.verifyRetries)], ["Question rounds", String(l.maxQuestionRounds)]]);
  facts("per-change", [["Files changed", `≤ ${g.maxFilesChanged}`], ["Lines changed", `≤ ${g.maxLinesChanged}`], ["Code gates", g.gates === false ? "Off" : "On"], ["Fix rounds", String(l.fixRounds)], ["Conflict updates", String(l.conflictRounds ?? 5)], ["Tries / ticket", String(l.maxAttempts)]]);
  facts("per-day", [["Spend", capText(g.dailyCostCapUsd, money)], ["Runs", capText(g.maxRunsPerDay, String)], ["Halt after fails", capText(g.haltAfterFailures, String)]]);
  const t = state.team;
  if (!t.reviewer) facts("per-review", [["Status", "Off"], ["Writer", agentName(t.writer)]]);
  else facts("per-review", [["Status", "On"], ["Writer", agentName(t.writer)], ["Reviewer", agentName(t.reviewer)], ["Fix rounds", String(t.fixRounds)], ["Model", t.model || "default"]]);
  chips("blocked", g.blockedPaths);
  chips("protected", g.protectedBranches);
  const overrides = state.ticketOverrides || [];
  $("ticket-overrides-panel").hidden = overrides.length === 0;
  $("ticket-overrides-count").textContent = overrides.length ? String(overrides.length) : "";
  $("ticket-overrides-list").replaceChildren(...overrides.map((ticket) => {
    const b = el("button", "ghost small mono", ticket);
    b.type = "button";
    b.addEventListener("click", () => {
      const match = (view.state ? view.state.runs : []).find((r) => r.ticket === ticket);
      if (!match) return notice(`No recent run found for ${ticket}.`);
      showPage("runs");
      selectRun(match.id, true);
      setRunTab("rules");
    });
    return b;
  }));
}

function removeLessonButton(lesson) {
  const b = el("button", "ghost small", "Remove");
  b.type = "button";
  b.addEventListener("click", () => {
    b.disabled = true;
    act(`/api/lessons/${lesson.id}`, { status: "dismissed" }, "Removed from future runs.");
  });
  return b;
}

function lessonInUse(lesson) {
  const card = el("article", "finding-card");
  const foot = el("div", "finding-foot");
  foot.append(el("span", "calm", `${lessonScopeText(lesson)} · ${lessonSeen(lesson)}`));
  if (canAct()) foot.append(removeLessonButton(lesson));
  card.append(el("p", "finding-text", lesson.text), foot);
  return card;
}

function renderLessonsInUse(state) {
  const used = state.lessons ? state.lessons.approved : [];
  const key = JSON.stringify([used, canAct()]);
  if (key === view.lessonsKey) return;
  view.lessonsKey = key;
  $("lessons-count").textContent = used.length ? String(used.length) : "";
  $("lessons-empty").hidden = used.length > 0;
  $("lessons-list").replaceChildren(...used.map(lessonInUse));
}

function rulesSaveTitle(disabled, checked) {
  if (!disabled) return "";
  if (!canAct()) return "Unlock with the dashboard token first";
  if (!checked) return "Press Check first. Save unlocks once the current text passes Check";
  return "No unsaved changes";
}

function rulesDirty() {
  return $("rules-text").value !== view.rulesSaved;
}

function updateRulesButtons() {
  const editable = canAct();
  $("rules-text").readOnly = !editable;
  $("rules-check").disabled = !editable;
  const checked = view.rulesChecked === $("rules-text").value;
  $("rules-save").disabled = !editable || !checked || !rulesDirty();
  $("rules-save").title = rulesSaveTitle($("rules-save").disabled, checked);
  $("rules-hint").textContent = editable ? RULES_HINT : "Unlock with the dashboard token to edit. Read-only right now.";
}

function jsonList(text) {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value.map(String) : null;
  } catch {
    return null;
  }
}

function listChangeParts(from, to) {
  const added = to.filter((item) => !from.includes(item));
  const removed = from.filter((item) => !to.includes(item));
  const parts = [];
  if (added.length) parts.push(el("span", "to", `added ${added.join(", ")}`));
  if (removed.length) parts.push(el("span", "from", `removed ${removed.join(", ")}`));
  if (!parts.length) parts.push(el("span", "to", "reordered"));
  return parts.flatMap((part, i) => (i === 0 ? [part] : ["; ", part]));
}

function changeLine(change) {
  const li = el("li");
  const from = jsonList(change.from);
  const to = jsonList(change.to);
  if (from && to) {
    li.append(`${change.path}: `, ...listChangeParts(from, to));
    return li;
  }
  li.append(`${change.path}: `, el("span", "from", change.from), " → ", el("span", "to", change.to));
  return li;
}

function showResult(id, result) {
  const box = $(id);
  box.hidden = !result;
  if (!result) return;
  box.className = `rules-result ${result.kind}`;
  const list = el("ol");
  list.append(...(result.changes || []).map(changeLine), ...(result.lines || []).map((line) => el("li", null, line)));
  box.replaceChildren(el("h4", null, result.title), list);
}

function checkResult(data) {
  if (!data.ok) return { kind: "bad", title: "Fix these before saving", lines: data.errors };
  if (!data.changes.length) return { kind: "good", title: "Valid. Nothing changes.", lines: [] };
  return { kind: "good", title: `Valid. ${many(data.changes.length, "setting")} change:`, changes: data.changes };
}

async function loadRulebook(force) {
  if (!force && rulesDirty()) return;
  try {
    const data = await getJson("/api/rules");
    view.rulesBase = data.hash;
    view.rulesSaved = data.text;
    view.rulesChecked = null;
    $("rules-text").value = data.text;
    $("rulebook-file").textContent = data.file;
    showResult("rules-result", null);
  } catch (err) {
    showResult("rules-result", { kind: "bad", title: "Could not load rule book", lines: [err.message] });
  }
  updateRulesButtons();
}

async function checkRulebook() {
  const text = $("rules-text").value;
  try {
    const data = await post("/api/rules/check", { text });
    view.rulesChecked = data.ok ? text : null;
    showResult("rules-result", checkResult(data));
  } catch (err) {
    showResult("rules-result", { kind: "bad", title: "Could not check", lines: [err.message] });
  }
  updateRulesButtons();
}

async function saveRulebook() {
  const text = $("rules-text").value;
  try {
    const data = await post("/api/rules", { text, base: view.rulesBase });
    if (!data.ok) return showResult("rules-result", checkResult(data));
    view.rulesBase = data.hash;
    view.rulesSaved = text;
    view.rulesChecked = null;
    showResult("rules-result", { kind: "good", title: "Saved. Used on next pass.", changes: data.changes });
    notice("Rule book saved.");
    refresh();
  } catch (err) {
    showResult("rules-result", { kind: "bad", title: "Not saved", lines: [err.message] });
  } finally {
    updateRulesButtons();
  }
}

function codingDirty() {
  return $("coding-text").value !== view.codingSaved;
}

function codingHint(scope, editable) {
  if (!editable) return "Unlock with the dashboard token to edit. Read-only right now.";
  if (scope === "global") return "Markdown instructions added to every agent run across all repos.";
  return `Extra markdown instructions appended only for runs in ${scope}.`;
}

function updateCodingButtons() {
  const editable = canAct();
  $("coding-text").readOnly = !editable;
  $("coding-save").disabled = !editable || !codingDirty();
  $("coding-hint").textContent = codingHint(view.codingScope, editable);
}

function fillScopes(scopes, scope) {
  const select = $("coding-scope");
  select.replaceChildren(...scopes.map((s) => {
    const option = el("option", null, s === "global" ? "Global" : s);
    option.value = s;
    return option;
  }));
  select.value = scope;
}

async function loadCoding(scope, force) {
  if (!force && codingDirty()) return;
  try {
    const data = await getJson(`/api/guidelines?scope=${encodeURIComponent(scope)}`);
    view.codingScope = data.scope;
    view.codingBase = data.hash;
    view.codingSaved = data.text;
    $("coding-text").value = data.text;
    $("coding-file").textContent = data.file;
    fillScopes(data.scopes, data.scope);
    showResult("coding-result", null);
  } catch (err) {
    $("coding-scope").value = view.codingScope;
    showResult("coding-result", { kind: "bad", title: "Could not load coding rules", lines: [err.message] });
  }
  updateCodingButtons();
}

function setModelPicker(def, value) {
  const sel = $(def.select);
  const custom = $(def.custom);
  const str = value || "";
  const hasOption = [...sel.options].some((o) => o.value === str && o.value !== "__custom__");
  if (hasOption) {
    sel.value = str;
    custom.value = "";
    custom.hidden = true;
  } else {
    sel.value = "__custom__";
    custom.value = str;
    custom.hidden = false;
  }
}

function readModelPicker(def) {
  const sel = $(def.select);
  const raw = sel.value === "__custom__" ? $(def.custom).value.trim() : sel.value;
  if (!raw) return def.nullable ? null : "";
  return raw;
}

function readSettingsForm() {
  return {
    engine: $("st-engine").value,
    codingModel: readModelPicker(MODEL_SELECTS.codingModel),
    fallbackModel: readModelPicker(MODEL_SELECTS.fallbackModel),
    effort: $("st-effort").value,
    bare: $("st-bare").value,
    orchestratorEnabled: $("st-orch-enabled").checked,
    orchestratorTriageModel: readModelPicker(MODEL_SELECTS.orchestratorTriageModel),
    orchestratorPlanModel: readModelPicker(MODEL_SELECTS.orchestratorPlanModel),
    orchestratorComplexModel: readModelPicker(MODEL_SELECTS.orchestratorComplexModel),
    orchestratorExecuteModel: readModelPicker(MODEL_SELECTS.orchestratorExecuteModel),
    orchestratorEffort: $("st-orch-effort").value,
    orchestratorTriageEffort: $("st-orch-triage-effort").value,
    orchestratorPlanEffort: $("st-orch-plan-effort").value,
    orchestratorComplexEffort: $("st-orch-complex-effort").value,
    orchestratorExecuteEffort: $("st-orch-exec-effort").value,
    orchestratorFinalReview: $("st-orch-final-review").checked,
    orchestratorWebSearch: $("st-orch-web-search").checked,
    mapsEnabled: $("st-maps-enabled").checked,
    mapsModel: readModelPicker(MODEL_SELECTS.mapsModel),
    supervisorMode: $("st-sup-mode").value,
    judgeEnabled: $("st-judge-enabled").checked,
    judgeModel: readModelPicker(MODEL_SELECTS.judgeModel),
    reviewEnabled: $("st-review-enabled").checked,
    reviewModel: readModelPicker(MODEL_SELECTS.reviewModel),
    repoPickerModel: readModelPicker(MODEL_SELECTS.repoPickerModel),
    crossReviewEnabled: $("st-cross-enabled").checked,
    crossReviewer: $("st-cross-reviewer").value,
    crossReviewModel: $("st-cross-model").value.trim() || null,
    crossReviewFixRounds: Number($("st-cross-rounds").value),
    maxConcurrentRuns: Number($("st-max-concurrent").value) || 2,
    stagingEnabled: $("st-stg-enabled").checked,
    stagingBeforeMerge: $("st-stg-before").checked,
    stagingAfterMerge: $("st-stg-after").checked,
    stagingPostMergeCommentLinear: $("st-stg-linear").checked,
    stagingPostMergeDelaySeconds: Number($("st-stg-delay").value),
  };
}

function applySettingsForm(data) {
  view.settingsBase = data.hash;
  $("st-engine").value = data.engine;
  setModelPicker(MODEL_SELECTS.codingModel, data.codingModel);
  setModelPicker(MODEL_SELECTS.fallbackModel, data.fallbackModel);
  $("st-effort").value = data.effort || "auto";
  $("st-bare").value = data.bare;
  $("st-orch-enabled").checked = data.orchestratorEnabled !== false;
  setModelPicker(MODEL_SELECTS.orchestratorTriageModel, data.orchestratorTriageModel || "haiku");
  setModelPicker(MODEL_SELECTS.orchestratorPlanModel, data.orchestratorPlanModel || "opus");
  setModelPicker(MODEL_SELECTS.orchestratorComplexModel, data.orchestratorComplexModel || "fable");
  setModelPicker(MODEL_SELECTS.orchestratorExecuteModel, data.orchestratorExecuteModel || "sonnet");
  $("st-orch-effort").value = data.orchestratorEffort || "auto";
  $("st-orch-triage-effort").value = data.orchestratorTriageEffort || "auto";
  $("st-orch-plan-effort").value = data.orchestratorPlanEffort || "auto";
  $("st-orch-complex-effort").value = data.orchestratorComplexEffort || "auto";
  $("st-orch-exec-effort").value = data.orchestratorExecuteEffort || "auto";
  $("st-orch-final-review").checked = data.orchestratorFinalReview !== false;
  $("st-orch-web-search").checked = data.orchestratorWebSearch !== false;
  $("st-maps-enabled").checked = Boolean(data.mapsEnabled);
  setModelPicker(MODEL_SELECTS.mapsModel, data.mapsModel);
  $("st-sup-mode").value = data.supervisorMode || "stop";
  $("st-judge-enabled").checked = Boolean(data.judgeEnabled);
  setModelPicker(MODEL_SELECTS.judgeModel, data.judgeModel);
  $("st-review-enabled").checked = Boolean(data.reviewEnabled);
  setModelPicker(MODEL_SELECTS.reviewModel, data.reviewModel);
  setModelPicker(MODEL_SELECTS.repoPickerModel, data.repoPickerModel);
  $("st-cross-enabled").checked = Boolean(data.crossReviewEnabled);
  $("st-cross-reviewer").value = data.crossReviewer;
  $("st-cross-model").value = data.crossReviewModel || "";
  $("st-cross-rounds").value = String(data.crossReviewFixRounds);
  $("st-max-concurrent").value = String(data.maxConcurrentRuns || 2);
  $("st-stg-enabled").checked = data.stagingEnabled !== false;
  $("st-stg-before").checked = data.stagingBeforeMerge !== false;
  $("st-stg-after").checked = data.stagingAfterMerge !== false;
  $("st-stg-linear").checked = data.stagingPostMergeCommentLinear !== false;
  $("st-stg-delay").value = String(data.stagingPostMergeDelaySeconds ?? 90);
  view.settingsSaved = JSON.stringify(readSettingsForm());
  updateSettingsButtons();
}

function settingsDirty() {
  return view.settingsSaved !== "" && JSON.stringify(readSettingsForm()) !== view.settingsSaved;
}

function updateSettingsButtons() {
  const editable = canAct();
  for (const node of $("st-pane-models").querySelectorAll("select, input")) node.disabled = !editable;
  $("st-save").disabled = !editable || !settingsDirty();
  $("st-hint").textContent = editable
    ? "Configure models, encrypted vault keys, and MCP servers for Foreman agents."
    : "Unlock with the dashboard token to change settings. Read-only right now.";
  if (view.vaultData) renderSecrets(view.vaultData);
  updateOutboundButtons();
  updateScheduleButtons();
  if (view.mcpData) renderMcpServers(view.mcpData);
  if (view.skillsData) renderSkills(view.skillsData);
  if (view.archList) renderArchitectureRepos();
  if (view.archDetail) renderArchitectureDetail();
}

const OUTBOUND_KEYS = [
  "githubPrComment",
  "githubReviewReply",
  "linearComment",
  "linearQuestion",
  "linearStaging",
  "linearStatus",
  "slackNotify",
];

const NOTIFY_EVENT_KEYS = [
  "opened",
  "ready",
  "question",
  "failed",
  "needsHelp",
  "halted",
];

function readOutboundForm() {
  const out = {};
  for (const k of OUTBOUND_KEYS) {
    const node = $(`ob-${k}`);
    out[k] = node ? node.value : "auto";
  }
  const notifyEvents = {};
  for (const k of NOTIFY_EVENT_KEYS) {
    const node = $(`ob-ev-${k}`);
    notifyEvents[k] = node ? Boolean(node.checked) : true;
  }
  out.notifyEvents = notifyEvents;
  return out;
}

function outboundDirty() {
  return Boolean(view.outboundSaved) && JSON.stringify(readOutboundForm()) !== view.outboundSaved;
}

function updateOutboundButtons() {
  const editable = canAct();
  for (const k of OUTBOUND_KEYS) {
    const node = $(`ob-${k}`);
    if (node) node.disabled = !editable;
  }
  let enabledEvents = 0;
  for (const k of NOTIFY_EVENT_KEYS) {
    const node = $(`ob-ev-${k}`);
    if (node) {
      node.disabled = !editable;
      if (node.checked) enabledEvents += 1;
    }
  }
  const evCount = $("ob-ev-count");
  if (evCount) {
    evCount.textContent = `${enabledEvents}/${NOTIFY_EVENT_KEYS.length} on`;
    evCount.className = enabledEvents === 0 ? "pill" : "pill ok";
  }
  const save = $("ob-save");
  if (save) save.disabled = !editable || !outboundDirty();
  const gated = OUTBOUND_KEYS.filter((k) => {
    const node = $(`ob-${k}`);
    return node && node.value === "approve";
  }).length;
  const muted = NOTIFY_EVENT_KEYS.length - enabledEvents;
  const badge = $("st-outbound-badge");
  if (badge) badge.textContent = gated + muted > 0 ? `${gated + muted}` : "";
}

function applyOutboundForm(data) {
  view.outboundData = data;
  view.outboundBase = data.hash || "";
  for (const k of OUTBOUND_KEYS) {
    const node = $(`ob-${k}`);
    if (node) node.value = data[k] === "approve" ? "approve" : "auto";
  }
  const ev = data.notifyEvents || {};
  for (const k of NOTIFY_EVENT_KEYS) {
    const node = $(`ob-ev-${k}`);
    if (node) node.checked = ev[k] !== false;
  }
  view.outboundSaved = JSON.stringify(readOutboundForm());
  updateOutboundButtons();
}

async function loadOutboundSettings() {
  try {
    const data = await getJson("/api/settings/outbound");
    applyOutboundForm(data);
  } catch (err) {
    notice(`Could not load outbound settings: ${err.message}`);
  }
}

async function saveOutboundSettingsForm() {
  const box = $("ob-result");
  box.hidden = true;
  $("ob-save").disabled = true;
  try {
    const payload = { ...readOutboundForm(), base: view.outboundBase };
    const saved = await post("/api/settings/outbound", payload);
    applyOutboundForm(saved);
    box.className = "rules-result ok";
    box.textContent = saved.changes && saved.changes.length > 0
      ? `Saved ${saved.changes.length} outbound change${saved.changes.length === 1 ? "" : "s"}.`
      : "Outbound settings saved (no changes).";
    box.hidden = false;
    notice("Outbound approval settings saved.");
  } catch (err) {
    box.className = "rules-result bad";
    box.textContent = err.message;
    box.hidden = false;
    updateOutboundButtons();
  }
}

function setSettingsTab(tab) {
  view.settingsTab = tab;
  for (const btn of document.querySelectorAll(".st-tabs button")) {
    const active = btn.dataset.stab === tab;
    btn.classList.toggle("on", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const name of ["models", "outbound", "schedule", "keys", "mcp", "skills"]) {
    $(`st-pane-${name}`).hidden = name !== tab;
  }
  $("st-models-actions").hidden = tab !== "models";
  if (tab === "outbound") loadOutboundSettings();
  if (tab === "schedule") loadScheduleSettings();
  if (tab === "keys" && !view.vaultData) loadSecrets();
  if (tab === "mcp" && !view.mcpData) loadMcpServers();
  if (tab === "skills" && !view.skillsData) loadSkills();
}

function renderScheduleLiveMetrics(schedule) {
  const pill = $("sc-mode-pill");
  const halted = Boolean(view.state && view.state.control && view.state.control.halted);
  if (halted) {
    pill.textContent = "Halted";
    pill.className = "pill";
  } else if (schedule && !schedule.manual) {
    pill.textContent = schedule.outsideActiveHours ? "Quiet hours" : "Auto-pick ON";
    pill.className = schedule.outsideActiveHours ? "pill review" : "pill ok";
  } else {
    pill.textContent = "Manual mode";
    pill.className = "pill";
  }

  if (!schedule) {
    $("sc-next-run").textContent = "None yet";
    $("sc-next-run-sub").textContent = "";
    $("sc-next-watch").textContent = "None yet";
    $("sc-next-watch-sub").textContent = "";
    $("sc-last-pass").textContent = "None yet";
    $("sc-last-pass-sub").textContent = "";
    return;
  }

  if (schedule.runningPass) {
    $("sc-next-run").textContent = "Running now";
    $("sc-next-run-sub").textContent = "";
  } else if (schedule.manual) {
    $("sc-next-run").textContent = "Off";
    $("sc-next-run-sub").textContent = "toggle Auto-pick below";
  } else {
    $("sc-next-run").textContent = time(schedule.nextAt);
    $("sc-next-run-sub").textContent = countdownText(schedule.nextAt);
  }

  const watchAt = schedule.nextWatchAt || schedule.nextAt;
  if (schedule.runningPass || schedule.checkingPrs) {
    $("sc-next-watch").textContent = "Running now";
    $("sc-next-watch-sub").textContent = "";
  } else {
    $("sc-next-watch").textContent = watchAt ? time(watchAt) : "None yet";
    $("sc-next-watch-sub").textContent = watchAt ? countdownText(watchAt) : "";
  }

  $("sc-last-pass").textContent = schedule.lastPassAt ? time(schedule.lastPassAt) : "None yet";
  $("sc-last-pass-sub").textContent = schedule.lastPassAt ? ago(schedule.lastPassAt) : "";

  $("sc-window-val").textContent = schedule.activeHours || "24/7";
  $("sc-window-sub").textContent = schedule.outsideActiveHours ? "paused until window" : "active now";

  const canRun = canAct() && Boolean(view.state && view.state.canTriggerSchedule) && !halted && !schedule.runningPass;
  $("sc-run-now").disabled = !canRun;
  $("sc-run-now").title = halted ? "Foreman is halted. Resume to run a pass" : runNowTitle(view.state || {}, schedule);
}

function applyScheduleForm(data) {
  view.scheduleData = data;
  view.scheduleBase = data.hash || "";
  $("sc-auto-pick").checked = Boolean(data.autoPick);

  const intSel = $("sc-interval");
  const intCustom = $("sc-interval-custom");
  const intStr = String(data.intervalMinutes || 10);
  const hasOpt = [...intSel.options].some((o) => o.value === intStr);
  if (hasOpt) {
    intSel.value = intStr;
    intCustom.hidden = true;
    intCustom.value = "";
  } else {
    intSel.value = "__custom__";
    intCustom.hidden = false;
    intCustom.value = intStr;
  }

  const pollSel = $("sc-watch-poll");
  const pollStr = String(data.watchPollSeconds || 120);
  if (![...pollSel.options].some((o) => o.value === pollStr)) {
    const opt = document.createElement("option");
    opt.value = pollStr;
    opt.textContent = `Every ${pollStr}s`;
    pollSel.append(opt);
  }
  pollSel.value = pollStr;

  const maxSel = $("sc-max-tickets");
  const maxStr = String(data.maxTicketsPerRun || 1);
  if (![...maxSel.options].some((o) => o.value === maxStr)) {
    const opt = document.createElement("option");
    opt.value = maxStr;
    opt.textContent = many(Number(maxStr), "ticket");
    maxSel.append(opt);
  }
  maxSel.value = maxStr;

  const daySel = $("sc-max-runs-day");
  const dayStr = data.maxRunsPerDay === null || data.maxRunsPerDay === undefined ? "" : String(data.maxRunsPerDay);
  if (dayStr && ![...daySel.options].some((o) => o.value === dayStr)) {
    const opt = document.createElement("option");
    opt.value = dayStr;
    opt.textContent = `${dayStr} runs / day`;
    daySel.append(opt);
  }
  daySel.value = dayStr;

  if (data.activeHours) {
    const [start = "09:00", end = "21:00"] = data.activeHours.split("-");
    $("sc-hours-mode").value = "window";
    $("sc-hours-range").hidden = false;
    $("sc-hours-start").value = start;
    $("sc-hours-end").value = end;
  } else {
    $("sc-hours-mode").value = "always";
    $("sc-hours-range").hidden = true;
  }

  updateScheduleButtons();
  renderScheduleLiveMetrics(data.schedule || (view.state ? view.state.schedule : null));
}

function updateScheduleButtons() {
  const editable = canAct();
  for (const id of ["sc-auto-pick", "sc-interval", "sc-interval-custom", "sc-watch-poll", "sc-max-tickets", "sc-max-runs-day", "sc-hours-mode", "sc-hours-start", "sc-hours-end", "sc-save"]) {
    const node = $(id);
    if (node) node.disabled = !editable;
  }
}

async function loadScheduleSettings() {
  try {
    const data = await getJson("/api/settings/schedule");
    applyScheduleForm(data);
  } catch (err) {
    notice(`Could not load schedule settings: ${err.message}`);
  }
}

function readScheduleForm() {
  const intervalVal = $("sc-interval").value === "__custom__" ? Number($("sc-interval-custom").value) : Number($("sc-interval").value);
  const maxDayRaw = $("sc-max-runs-day").value;
  const activeHours = $("sc-hours-mode").value === "window" ? `${$("sc-hours-start").value || "09:00"}-${$("sc-hours-end").value || "21:00"}` : null;
  return {
    base: view.scheduleBase,
    autoPick: $("sc-auto-pick").checked,
    intervalMinutes: Number.isFinite(intervalVal) && intervalVal >= 1 ? Math.round(intervalVal) : 10,
    watchPollSeconds: Number($("sc-watch-poll").value) || 120,
    maxTicketsPerRun: Number($("sc-max-tickets").value) || 1,
    maxRunsPerDay: maxDayRaw ? Number(maxDayRaw) : null,
    activeHours,
  };
}

async function saveScheduleForm() {
  if (!canAct()) return notice("Unlock with the dashboard token to change schedule settings.");
  const box = $("sc-result");
  box.hidden = true;
  $("sc-save").disabled = true;
  try {
    const saved = await post("/api/settings/schedule", readScheduleForm());
    applyScheduleForm(saved);
    box.className = "rules-result ok";
    box.textContent = saved.autoPick
      ? `Saved. Auto-pick is ON every ${saved.intervalMinutes} min (PR checks every ${Math.round(saved.watchPollSeconds / 60)} min).`
      : `Saved. Manual mode active (PR checks every ${Math.round(saved.watchPollSeconds / 60)} min).`;
    box.hidden = false;
    refresh();
  } catch (err) {
    box.className = "rules-result bad";
    box.textContent = err.message;
    box.hidden = false;
  } finally {
    $("sc-save").disabled = !canAct();
  }
}

async function triggerScheduleRunNow() {
  if (!canAct()) return notice("Unlock with the dashboard token to run a pass now.");
  try {
    const res = await post("/api/schedule/run-now", {});
    notice(res.running ? "A scheduled pass is already running." : "Triggered scheduled pass now.");
    refresh();
    if (view.page === "settings" && view.settingsTab === "schedule") loadScheduleSettings();
  } catch (err) {
    notice(`Could not run pass: ${err.message}`);
  }
}

const VAULT_GROUP_META = [
  { id: "integrations", title: "Integrations", desc: "Linear ticket access and GitHub PR / git operations." },
  { id: "models", title: "Model Providers", desc: "Injected only into the specific CLI that uses each key." },
  { id: "staging", title: "Staging & E2E Testing", desc: "Generic staging URL, .env file, and primary test account credentials used by Playwright." },
  { id: "custom", title: "Custom Environment Variables", desc: "Add any project-specific E2E accounts, org credentials, or staging variables here. They are encrypted and injected automatically.", alwaysShow: true },
  { id: "notifications", title: "Notifications", desc: "Slack webhooks and SMTP settings for Foreman alerts." },
  { id: "dashboard", title: "Dashboard Access", desc: "Optional separate token to unlock dashboard controls." },
];

function secretSourceBadge(item) {
  if (item.locked) return el("span", "vault-src locked", "Locked");
  if (item.source === "vault") return el("span", "vault-src vault", "Vault");
  if (item.source === "env") return el("span", "vault-src env", ".env only");
  return el("span", "vault-src none", "Not set");
}

function buildSecretRow(item, editable, vaultReady) {
  const row = el("div", "vault-row");
  const info = el("div", "vault-info");
  const titleLine = el("div", "vault-title-line");
  titleLine.append(el("span", "vault-label", item.label), el("code", "vault-key-id", item.key));
  info.append(titleLine, el("span", "vault-desc", item.description));

  const meta = el("div", "vault-meta");
  if (item.hint) meta.append(el("span", "vault-hint", item.hint));
  meta.append(secretSourceBadge(item));

  const actions = el("div", "vault-actions");
  const setBtn = el("button", item.source === "vault" ? "ghost small" : "primary small", item.source === "vault" ? "Update" : "Set");
  setBtn.type = "button";
  setBtn.disabled = !editable || !vaultReady;
  setBtn.addEventListener("click", () => openSecretDialog(item));
  actions.append(setBtn);

  if (item.source === "vault" || item.locked) {
    const rmBtn = el("button", "ghost small", "Remove");
    rmBtn.type = "button";
    rmBtn.disabled = !editable;
    rmBtn.addEventListener("click", () => removeSecret(item));
    actions.append(rmBtn);
  }

  meta.append(actions);
  row.append(info, meta);
  return row;
}

function renderVaultHeader(data, editable) {
  const banner = document.querySelector(".vault-banner");
  const pill = $("vault-status-pill");
  const note = $("vault-status-note");
  if (!data.vault.ready) {
    if (banner) banner.className = "panel vault-banner disabled";
    pill.textContent = "Disabled";
    pill.className = "pill bad";
    note.textContent = "Add FOREMAN_DB_KEY to .env and restart Foreman to enable the AES-256-GCM vault.";
  } else if (data.vault.keySource === "FOREMAN_DB_KEY") {
    if (banner) banner.className = "panel vault-banner ready-primary";
    pill.textContent = "AES-256-GCM · FOREMAN_DB_KEY";
    pill.className = "pill ok";
    note.textContent = "Saved keys are encrypted with FOREMAN_DB_KEY.";
  } else {
    if (banner) banner.className = "panel vault-banner ready-fallback";
    pill.textContent = "AES-256-GCM · DASHBOARD_TOKEN fallback";
    pill.className = "pill review";
    note.textContent = "Set FOREMAN_DB_KEY in .env so the database key is separate from your dashboard token.";
  }
  const addBtn = $("vault-add-custom");
  if (addBtn) addBtn.disabled = !editable || !data.vault.ready;
  const importable = data.keys.filter((k) => k.envPresent && k.source !== "vault");
  const importBtn = $("vault-import-env");
  importBtn.hidden = !data.vault.ready || importable.length === 0;
  importBtn.disabled = !editable;
  importBtn.textContent = `Import ${importable.length} ${importable.length === 1 ? "key" : "keys"} from .env`;
}

function renderSecrets(data) {
  view.vaultData = data;
  const editable = canAct();
  const configured = data.keys.filter((k) => k.set).length;
  $("st-keys-count").textContent = `${configured}/${data.keys.length}`;
  renderVaultHeader(data, editable);

  const panels = [];
  for (const group of VAULT_GROUP_META) {
    const items = data.keys.filter((k) => k.group === group.id);
    if (!items.length && !group.alwaysShow) continue;
    const panel = el("section", "panel");
    const head = el("div", "panel-head");
    const left = el("div");
    left.append(el("h3", null, group.title), el("p", "calm", group.desc));
    head.append(left);
    if (group.id === "custom") {
      const addCustom = el("button", "ghost small", "+ Add variable");
      addCustom.type = "button";
      addCustom.disabled = !editable || !data.vault.ready;
      addCustom.addEventListener("click", () => openSecretDialog(null));
      head.append(addCustom);
    }
    if (items.length) {
      const list = el("div", "vault-list");
      list.append(...items.map((item) => buildSecretRow(item, editable, data.vault.ready)));
      panel.append(head, list);
    } else {
      panel.append(head, el("p", "calm empty-state", "No custom variables saved yet. Click + Add variable to store any project-specific key (e.g. extra E2E accounts or service URLs)."));
    }
    panels.push(panel);
  }
  $("vault-groups").replaceChildren(...panels);
}

async function loadSecrets() {
  try {
    const data = await getJson("/api/settings/secrets");
    renderSecrets(data);
  } catch (err) {
    showResult("vault-result", { kind: "bad", title: "Could not load vault keys", lines: [err.message] });
  }
}

function showKeyPage(secret) {
  const line = $("secret-dialog-page");
  line.hidden = !secret.page;
  line.replaceChildren(...(secret.page ? [webLink("", `Make a ${secret.label} (opens a new tab)`, secret.page)] : []));
}

function openSecretDialog(item) {
  const isNewCustom = !item;
  view.editingSecret = item || { key: "", label: "custom variable", description: "Stored encrypted in SQLite and injected automatically into staging verification runs.", secret: true, custom: true };
  $("secret-dialog-title").textContent = isNewCustom
    ? "Add custom variable"
    : (item.source === "vault" ? `Update ${item.label}` : `Set ${item.label}`);
  $("secret-dialog-desc").textContent = view.editingSecret.description;
  showKeyPage(view.editingSecret);
  const keyWrap = $("secret-key-wrap");
  const keyInput = $("secret-key-input");
  const keyCode = $("secret-dialog-key");
  keyWrap.hidden = !isNewCustom;
  keyInput.required = isNewCustom;
  keyInput.value = "";
  keyCode.textContent = isNewCustom ? "custom variable" : item.key;
  const input = $("secret-input");
  const area = $("secret-textarea");
  const multi = Boolean(view.editingSecret.multiline);
  $("secret-single-wrap").hidden = multi;
  area.hidden = !multi;
  input.required = !multi;
  area.required = multi;
  input.value = "";
  area.value = "";
  if (multi) {
    area.placeholder = "APP_ENV=staging\nAPI_URL=https://staging.example.com\nE2E_EXTRA_EMAIL=...";
  } else {
    input.type = view.editingSecret.secret ? "password" : "text";
    input.placeholder = !isNewCustom && item.hint ? `Current: ${item.hint}` : (isNewCustom ? "Enter value" : `Enter ${item.key}`);
    $("secret-toggle-vis").hidden = !view.editingSecret.secret;
    $("secret-toggle-vis").textContent = "Show";
  }
  $("secret-dialog-err").hidden = true;
  $("secret-dialog").showModal();
  (isNewCustom ? keyInput : (multi ? area : input)).focus();
}

async function submitSecretForm(event) {
  event.preventDefault();
  const item = view.editingSecret;
  if (!item) return;
  const key = (item.key || $("secret-key-input").value.trim().toUpperCase());
  const value = (item.multiline ? $("secret-textarea").value : $("secret-input").value).trim();
  if (!key || !value) return;
  $("secret-save").disabled = true;
  $("secret-dialog-err").hidden = true;
  try {
    const data = await post("/api/settings/secrets", { key, value });
    $("secret-dialog").close();
    renderSecrets(data);
    showResult("vault-result", { kind: "good", title: `${key} encrypted and saved to vault. Active immediately.`, lines: [] });
    notice(`${key} saved to vault.`);
  } catch (err) {
    $("secret-dialog-err").textContent = err.message;
    $("secret-dialog-err").hidden = false;
  } finally {
    $("secret-save").disabled = false;
  }
}

async function removeSecret(item) {
  const ok = await askConfirm({
    title: `Remove ${item.key} from vault?`,
    body: item.envPresent
      ? "The encrypted copy in SQLite will be deleted. Foreman will fall back to the .env value if still present."
      : "The encrypted copy in SQLite will be deleted immediately.",
    confirmLabel: "Remove key",
    tone: "kill",
  });
  if (!ok) return;
  try {
    const data = await post("/api/settings/secrets", { key: item.key, clear: true });
    renderSecrets(data);
    showResult("vault-result", { kind: "good", title: `${item.key} removed from vault.`, lines: [] });
    notice(`${item.key} removed from vault.`);
  } catch (err) {
    showResult("vault-result", { kind: "bad", title: "Could not remove key", lines: [err.message] });
  }
}

async function importEnvSecretsClick() {
  const ok = await askConfirm({
    title: "Import .env keys into the encrypted vault?",
    body: "All keys currently loaded from .env will be encrypted with AES-256-GCM and saved to SQLite. After importing, you can remove those keys from .env and keep only FOREMAN_DB_KEY.",
    confirmLabel: "Import to vault",
    tone: "go",
  });
  if (!ok) return;
  try {
    const data = await post("/api/settings/secrets/import-env", { overwrite: false });
    renderSecrets(data);
    const count = data.imported ? data.imported.length : 0;
    const title = count > 0
      ? `Imported ${many(count, "key")} into the encrypted vault. You can now remove them from .env and keep only FOREMAN_DB_KEY.`
      : "All .env keys are already stored in the vault.";
    showResult("vault-result", { kind: "good", title, lines: data.imported || [] });
    notice(count > 0 ? `Imported ${many(count, "key")} to vault.` : "Vault already up to date.");
  } catch (err) {
    showResult("vault-result", { kind: "bad", title: "Import failed", lines: [err.message] });
  }
}

function mcpTargetText(server) {
  if (server.transport === "stdio") return [server.command, ...(server.args || [])].filter(Boolean).join(" ");
  return server.url || "";
}

function buildMcpCard(server, editable) {
  const card = el("div", `mcp-card${server.enabled ? "" : " disabled"}`);
  const head = el("div", "mcp-card-head");
  const title = el("div", "mcp-card-title");
  title.append(el("span", "mcp-name", server.name), el("span", "mcp-transport", server.transport));

  const actions = el("div", "mcp-card-actions");
  const toggleLabel = el("label", "switch");
  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = server.enabled;
  cb.disabled = !editable;
  cb.addEventListener("change", () => toggleMcp(server, cb.checked));
  toggleLabel.append(cb, el("span", null, server.enabled ? "Enabled" : "Off"));

  const editBtn = el("button", "ghost small", "Edit");
  editBtn.type = "button";
  editBtn.disabled = !editable;
  editBtn.addEventListener("click", () => openMcpDialog(server));

  const delBtn = el("button", "ghost small", "Delete");
  delBtn.type = "button";
  delBtn.disabled = !editable;
  delBtn.addEventListener("click", () => removeMcp(server));

  actions.append(toggleLabel, editBtn, delBtn);
  head.append(title, actions);
  card.append(head, el("div", "mcp-target", mcpTargetText(server)));

  if (server.secretKeys && server.secretKeys.length > 0) {
    const chips = el("div", "mcp-secrets-chips");
    for (const s of server.secretKeys) {
      chips.append(el("span", "mcp-sec-chip", `${s.key} ${s.hint}`));
    }
    card.append(chips);
  }
  return card;
}

function renderMcpServers(data) {
  view.mcpData = data;
  const editable = canAct();
  const servers = data.servers || [];
  const enabledCount = servers.filter((s) => s.enabled).length;
  $("st-mcp-count").textContent = servers.length ? `${enabledCount}/${servers.length}` : "";
  $("mcp-add").disabled = !editable;
  $("mcp-empty").hidden = servers.length > 0;
  $("mcp-list").replaceChildren(...servers.map((s) => buildMcpCard(s, editable)));
}

async function loadMcpServers() {
  try {
    renderMcpServers(await getJson("/api/settings/mcp"));
  } catch (err) {
    showResult("mcp-result", { kind: "bad", title: "Could not load MCP servers", lines: [err.message] });
  }
}

function syncMcpTransportFields() {
  const isStdio = $("mcp-transport").value === "stdio";
  $("mcp-stdio-fields").hidden = !isStdio;
  $("mcp-url-fields").hidden = isStdio;
  $("mcp-secrets-label").textContent = isStdio ? "Encrypted environment variables" : "Encrypted HTTP headers";
}

function addMcpSecretRow(key = "", value = "") {
  const row = el("div", "mcp-kv-row");
  const k = el("input");
  k.type = "text";
  k.placeholder = $("mcp-transport").value === "stdio" ? "ENV_VAR_NAME" : "Authorization";
  k.value = key;
  k.spellcheck = false;
  const v = el("input");
  v.type = "password";
  v.placeholder = "Secret value";
  v.value = value;
  v.autocomplete = "new-password";
  v.spellcheck = false;
  const rm = el("button", "ghost small", "×");
  rm.type = "button";
  rm.ariaLabel = "Remove secret row";
  rm.addEventListener("click", () => row.remove());
  row.append(k, v, rm);
  $("mcp-new-secrets").append(row);
}

function renderMcpExistingSecrets(server) {
  const wrap = $("mcp-existing-secrets");
  wrap.replaceChildren();
  if (!server || !server.secretKeys || !server.secretKeys.length) return;
  for (const s of server.secretKeys) {
    if (view.mcpRemovedSecrets.has(s.key)) continue;
    const chip = el("span", "mcp-sec-chip");
    const rm = el("button", null, "×");
    rm.type = "button";
    rm.title = `Remove ${s.key}`;
    rm.addEventListener("click", () => {
      view.mcpRemovedSecrets.add(s.key);
      renderMcpExistingSecrets(server);
    });
    chip.append(document.createTextNode(`${s.key} ${s.hint}`), rm);
    wrap.append(chip);
  }
}

function openMcpDialog(server) {
  view.editingMcp = server || null;
  view.mcpRemovedSecrets = new Set();
  $("mcp-dialog-title").textContent = server ? `Edit MCP server: ${server.name}` : "Add MCP server";
  $("mcp-name").value = server ? server.name : "";
  $("mcp-name").readOnly = Boolean(server);
  $("mcp-transport").value = server ? server.transport : "stdio";
  $("mcp-enabled").checked = server ? server.enabled : true;
  $("mcp-command").value = server ? server.command : "";
  $("mcp-args").value = server ? (server.args || []).join("\n") : "";
  $("mcp-url").value = server ? server.url : "";
  $("mcp-new-secrets").replaceChildren();
  $("mcp-dialog-err").hidden = true;
  syncMcpTransportFields();
  renderMcpExistingSecrets(server);
  $("mcp-dialog").showModal();
  if (server) $("mcp-transport").focus();
  else $("mcp-name").focus();
}

async function submitMcpForm(event) {
  event.preventDefault();
  const transport = $("mcp-transport").value;
  const secrets = {};
  for (const row of $("mcp-new-secrets").children) {
    const [kEl, vEl] = row.querySelectorAll("input");
    const key = kEl.value.trim();
    const val = vEl.value.trim();
    if (key && val) secrets[key] = val;
  }
  const args = $("mcp-args").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const payload = {
    name: $("mcp-name").value.trim(),
    enabled: $("mcp-enabled").checked,
    transport,
    command: transport === "stdio" ? $("mcp-command").value.trim() : "",
    args: transport === "stdio" ? args : [],
    url: transport === "stdio" ? "" : $("mcp-url").value.trim(),
    secrets,
    removeSecrets: [...view.mcpRemovedSecrets],
  };
  $("mcp-save").disabled = true;
  $("mcp-dialog-err").hidden = true;
  try {
    const data = await post("/api/settings/mcp", payload);
    $("mcp-dialog").close();
    renderMcpServers(data);
    showResult("mcp-result", { kind: "good", title: `Saved MCP server "${payload.name}". Applied on the next Claude Code run.`, lines: [] });
    notice(`MCP server ${payload.name} saved.`);
  } catch (err) {
    $("mcp-dialog-err").textContent = err.message;
    $("mcp-dialog-err").hidden = false;
  } finally {
    $("mcp-save").disabled = false;
  }
}

async function toggleMcp(server, enabled) {
  try {
    const data = await post(`/api/settings/mcp/${encodeURIComponent(server.name)}/toggle`, { enabled });
    renderMcpServers(data);
    notice(`MCP server ${server.name} ${enabled ? "enabled" : "disabled"}.`);
  } catch (err) {
    showResult("mcp-result", { kind: "bad", title: "Could not update MCP server", lines: [err.message] });
    loadMcpServers();
  }
}

async function removeMcp(server) {
  const ok = await askConfirm({
    title: `Delete MCP server "${server.name}"?`,
    body: "Its configuration and any encrypted credentials will be deleted permanently.",
    confirmLabel: "Delete server",
    tone: "kill",
  });
  if (!ok) return;
  try {
    const data = await post(`/api/settings/mcp/${encodeURIComponent(server.name)}/delete`, {});
    renderMcpServers(data);
    showResult("mcp-result", { kind: "good", title: `Deleted MCP server "${server.name}".`, lines: [] });
    notice(`Deleted MCP server ${server.name}.`);
  } catch (err) {
    showResult("mcp-result", { kind: "bad", title: "Could not delete MCP server", lines: [err.message] });
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function buildSkillCard(skill, editable) {
  const card = el("div", `mcp-card${skill.enabled ? "" : " disabled"}`);
  const head = el("div", "mcp-card-head");
  const title = el("div", "mcp-card-title");
  const scopeLabel = skill.scope === "global" ? "Global" : skill.scope;
  title.append(el("span", "mcp-name", skill.name), el("span", "mcp-transport", scopeLabel));

  const actions = el("div", "mcp-card-actions");
  const toggleLabel = el("label", "switch");
  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = skill.enabled;
  cb.disabled = !editable;
  cb.addEventListener("change", () => toggleSkillItem(skill, cb.checked));
  toggleLabel.append(cb, el("span", null, skill.enabled ? "Enabled" : "Off"));

  const editBtn = el("button", "ghost small", "Edit");
  editBtn.type = "button";
  editBtn.disabled = !editable;
  editBtn.addEventListener("click", () => openSkillDialog(skill));

  const delBtn = el("button", "ghost small", "Delete");
  delBtn.type = "button";
  delBtn.disabled = !editable;
  delBtn.addEventListener("click", () => removeSkillItem(skill));

  actions.append(toggleLabel, editBtn, delBtn);
  head.append(title, actions);
  card.append(head, el("p", "skill-desc", skill.description));

  const meta = el("div", "skill-meta");
  meta.append(el("span", null, formatBytes(skill.sizeBytes)));
  if (skill.sourceUrl) {
    meta.append(el("span", null, "·"), webLink("skill-src-link", "Source ↗", skill.sourceUrl));
  }
  card.append(meta);
  return card;
}

function fillSkillScopes(scopes, selected) {
  const sel = $("skill-scope");
  const list = scopes && scopes.length ? scopes : ["global"];
  sel.replaceChildren(...list.map((s) => new Option(s === "global" ? "Global (all repos)" : s, s)));
  sel.value = list.includes(selected) ? selected : "global";
}

function renderSkills(data) {
  view.skillsData = data;
  const editable = canAct();
  const skills = data.skills || [];
  const activeCount = skills.filter((s) => s.enabled).length;
  $("st-skills-count").textContent = skills.length ? `${activeCount}/${skills.length}` : "";
  $("skills-add").disabled = !editable;
  $("skills-empty").hidden = skills.length > 0;
  $("skills-list").replaceChildren(...skills.map((s) => buildSkillCard(s, editable)));
}

async function loadSkills() {
  try {
    renderSkills(await getJson("/api/settings/skills"));
  } catch (err) {
    showResult("skills-result", { kind: "bad", title: "Could not load skills", lines: [err.message] });
  }
}

function openSkillDialog(skill) {
  view.editingSkill = skill || null;
  const scopes = view.skillsData ? view.skillsData.scopes : ["global"];
  $("skill-dialog-title").textContent = skill ? `Edit skill: ${skill.name}` : "Add or port a skill";
  $("skill-url").value = skill ? (skill.sourceUrl || "") : "";
  $("skill-name").value = skill ? skill.name : "";
  $("skill-name").readOnly = Boolean(skill);
  fillSkillScopes(scopes, skill ? skill.scope : "global");
  $("skill-enabled").checked = skill ? skill.enabled : false;
  $("skill-desc").value = skill ? skill.description : "";
  $("skill-content").value = skill ? skill.content : "";
  $("skill-dialog-err").hidden = true;
  $("skill-dialog").showModal();
  if (skill) $("skill-desc").focus();
  else $("skill-url").focus();
}

async function fetchSkillUrlClick() {
  const url = $("skill-url").value.trim();
  if (!url) return;
  const btn = $("skill-fetch");
  btn.disabled = true;
  btn.textContent = "Fetching...";
  $("skill-dialog-err").hidden = true;
  try {
    const data = await post("/api/settings/skills/fetch", { url });
    if (!$("skill-name").readOnly && data.name) $("skill-name").value = data.name;
    if (data.description) $("skill-desc").value = data.description;
    if (data.content) $("skill-content").value = data.content;
    notice(`Fetched ${data.name || "skill"}. Review it and click Save skill.`);
  } catch (err) {
    $("skill-dialog-err").textContent = err.message;
    $("skill-dialog-err").hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Fetch";
  }
}

async function submitSkillForm(event) {
  event.preventDefault();
  const payload = {
    name: $("skill-name").value.trim().toLowerCase(),
    scope: $("skill-scope").value || "global",
    enabled: $("skill-enabled").checked,
    description: $("skill-desc").value.trim(),
    content: $("skill-content").value.trim(),
    sourceUrl: $("skill-url").value.trim(),
  };
  $("skill-save").disabled = true;
  $("skill-dialog-err").hidden = true;
  try {
    const data = await post("/api/settings/skills", payload);
    $("skill-dialog").close();
    renderSkills(data);
    const stateText = payload.enabled ? "enabled for matching runs" : "saved (off, turn it on when ready)";
    showResult("skills-result", { kind: "good", title: `Skill "${payload.name}" ${stateText}.`, lines: [] });
    notice(`Skill ${payload.name} saved.`);
  } catch (err) {
    $("skill-dialog-err").textContent = err.message;
    $("skill-dialog-err").hidden = false;
  } finally {
    $("skill-save").disabled = false;
  }
}

async function toggleSkillItem(skill, enabled) {
  try {
    const data = await post(`/api/settings/skills/${encodeURIComponent(skill.name)}/toggle`, { enabled });
    renderSkills(data);
    notice(`Skill ${skill.name} ${enabled ? "enabled" : "disabled"}.`);
  } catch (err) {
    showResult("skills-result", { kind: "bad", title: "Could not update skill", lines: [err.message] });
    loadSkills();
  }
}

async function removeSkillItem(skill) {
  const ok = await askConfirm({
    title: `Delete skill "${skill.name}"?`,
    body: "The skill will be removed from Foreman and deleted from /state/skills/.",
    confirmLabel: "Delete skill",
    tone: "kill",
  });
  if (!ok) return;
  try {
    const data = await post(`/api/settings/skills/${encodeURIComponent(skill.name)}/delete`, {});
    renderSkills(data);
    showResult("skills-result", { kind: "good", title: `Deleted skill "${skill.name}".`, lines: [] });
    notice(`Deleted skill ${skill.name}.`);
  } catch (err) {
    showResult("skills-result", { kind: "bad", title: "Could not delete skill", lines: [err.message] });
  }
}

function mdLink(token) {
  const [, image, label, target] = /^(!?)\[([^\]]*)\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)$/.exec(token);
  const text = image ? `Open image${label ? `: ${label}` : ""}` : label || target;
  return webLink("", text, target);
}

function appendInlineMd(parent, text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*|!?\[[^\]]*\]\(<?[^\s)>]+>?(?:\s+"[^"]*")?\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("`")) parent.append(el("code", null, tok.slice(1, -1)));
    else if (tok.endsWith(")")) parent.append(mdLink(tok));
    else parent.append(el("strong", null, tok.slice(2, -2)));
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderMarkdownInto(container, text, emptyMsg) {
  if (!text || !text.trim()) {
    container.replaceChildren(el("p", "calm", emptyMsg || "Not captured yet. Run Analyze repo to generate this section."));
    return;
  }
  const nodes = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith("```")) {
      const code = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i += 1;
      }
      nodes.push(el("pre", null, code.join("\n")));
      i += 1;
      continue;
    }
    const h = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (h) {
      const tag = h[1].length <= 2 ? "h2" : "h3";
      const heading = el(tag);
      appendInlineMd(heading, h[2]);
      nodes.push(heading);
      i += 1;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = el("ul");
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = el("li");
        appendInlineMd(li, lines[i].replace(/^\s*[-*]\s+/, ""));
        ul.append(li);
        i += 1;
      }
      nodes.push(ul);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el("ol");
      ol.start = Number.parseInt(line, 10);
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = el("li");
        appendInlineMd(li, lines[i].replace(/^\s*\d+\.\s+/, ""));
        ol.append(li);
        i += 1;
      }
      nodes.push(ol);
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const p = el("p");
    appendInlineMd(p, line);
    nodes.push(p);
    i += 1;
  }
  container.replaceChildren(...nodes);
}

function setArchTab(tab) {
  view.archTab = tab;
  for (const btn of document.querySelectorAll(".arch-tabs button")) {
    const active = btn.dataset.atab === tab;
    btn.classList.toggle("on", active);
    btn.setAttribute("aria-selected", String(active));
  }
  for (const name of ["overview", "database", "patterns", "suggestions"]) {
    $(`arch-pane-${name}`).hidden = name !== tab;
  }
  const mapped = Boolean(view.archDetail && view.archDetail.architecture);
  $("arch-pane-context").hidden = !view.archDetail || (mapped && tab !== "context");
}

function buildArchRepoPill(item) {
  const b = el("button", `arch-repo-pill${item.name === view.archSelected ? " on" : ""}`);
  b.type = "button";
  const dotClass = item.analyzing ? "arch-dot live" : item.summary ? "arch-dot ok" : "arch-dot";
  b.append(el("span", dotClass), el("span", "mono", item.name));
  if (item.queued) b.append(el("span", "pill", "Queued"));
  else if (item.analyzing) b.append(el("span", "pill review", "Analyzing..."));
  else if (item.summary) {
    b.append(el("span", "pill", `v${item.summary.version}`));
    if (item.summary.openSuggestions > 0) b.append(el("span", "pill warn", `${item.summary.openSuggestions} tips`));
  } else {
    b.append(el("span", "pill", "Unmapped"));
  }
  if (item.error && !item.analyzing) b.append(el("span", "pill bad", "Failed"));
  b.addEventListener("click", () => selectArchitectureRepo(item.name));
  return b;
}

function renderArchitectureRepos() {
  if (!view.archList) return;
  const repos = view.archList.repos || [];
  if (!view.archSelected && repos.length > 0) view.archSelected = repos[0].name;
  $("arch-repos").replaceChildren(...repos.map(buildArchRepoPill), buildAddRepoPill());
  const sel = repos.find((r) => r.name === view.archSelected);
  const btn = $("arch-analyze");
  btn.disabled = !canAct() || !view.archList.canAnalyze || !sel || sel.analyzing;
  btn.textContent = sel && sel.analyzing ? "Analyzing..." : sel && sel.summary ? "Refresh architecture" : "Analyze repo";
  btn.title = archAnalyzeTitle();
  renderArchContextActions();
}

function archAnalyzeTitle() {
  if (!canAct()) return "Unlock dashboard controls to analyze a repo";
  if (!view.archList.canAnalyze) return "Analysis runs only when Foreman is started with daemon --dashboard";
  return "";
}

function buildSuggestionCard(s, editable) {
  const card = el("div", `sug-card ${s.severity} ${s.status}`);
  const head = el("div", "mcp-card-head");
  const title = el("div", "mcp-card-title");
  title.append(
    el("span", "mcp-transport", s.category),
    el("span", `sev ${s.severity}`, s.severity),
    el("span", "vault-label", s.title),
  );
  if (s.status === "accepted") title.append(el("span", "pill ok", "Adopted"));
  if (s.status === "dismissed") title.append(el("span", "pill", "Dismissed"));

  const actions = el("div", "mcp-card-actions");
  if (s.status !== "accepted") {
    const adopt = el("button", "go small", "Adopt into rules");
    adopt.type = "button";
    adopt.disabled = !editable;
    adopt.addEventListener("click", () => updateSuggestion(s, "accepted"));
    actions.append(adopt);
  }
  if (s.status !== "dismissed") {
    const dis = el("button", "ghost small", "Dismiss");
    dis.type = "button";
    dis.disabled = !editable;
    dis.addEventListener("click", () => updateSuggestion(s, "dismissed"));
    actions.append(dis);
  }
  if (s.status !== "open") {
    const re = el("button", "ghost small", "Reopen");
    re.type = "button";
    re.disabled = !editable;
    re.addEventListener("click", () => updateSuggestion(s, "open"));
    actions.append(re);
  }
  head.append(title, actions);
  card.append(head);

  const body = el("div", "sug-body");
  const cur = el("div", "sug-col");
  cur.append(el("span", "sug-col-label", "Current in repo"), el("p", null, s.currentState || "Observed across the codebase."));
  const rec = el("div", "sug-col");
  rec.append(el("span", "sug-col-label", "Best-practice recommendation"), el("p", null, s.recommendation));
  body.append(cur, rec);
  card.append(body);

  if (s.files && s.files.length > 0) {
    const files = el("div", "sug-files");
    for (const f of s.files) files.append(el("code", "vault-key-id", f));
    card.append(files);
  }
  return card;
}

function applyArchZoom() {
  const img = $("arch-diagram-wrap").querySelector(".arch-diagram-img");
  if (!img) return;
  const zoom = view.archZoom;
  const isFit = !zoom;
  img.classList.toggle("zoomed", !isFit);
  img.style.width = isFit ? "100%" : `${Math.round(1280 * zoom)}px`;
  $("arch-zoom-fit").classList.toggle("on", isFit);
  $("arch-zoom-100").classList.toggle("on", zoom === 1);
  $("arch-zoom-100").textContent = zoom && zoom !== 1 ? `${Math.round(zoom * 100)}%` : "100%";
}

function setArchZoom(next) {
  view.archZoom = next;
  applyArchZoom();
}

function renderArchSuggestions(arch) {
  const editable = canAct();
  const all = arch.suggestions || [];
  const openCount = all.filter((s) => s.status === "open").length;
  $("arch-sug-count").textContent = openCount ? String(openCount) : "";
  const shown = view.archSugFilter === "all" ? all : all.filter((s) => s.status === view.archSugFilter);
  $("arch-sug-empty").hidden = shown.length > 0;
  $("arch-sug-list").replaceChildren(...shown.map((s) => buildSuggestionCard(s, editable)));
}

function renderArchitectureDetail() {
  const detail = view.archDetail;
  if (!detail || !detail.architecture) {
    $("arch-empty").hidden = false;
    $("arch-content").hidden = true;
    $("arch-empty-title").textContent = view.archSelected ? `${view.archSelected} is not mapped yet` : "Select a repository";
    renderArchContext();
    setArchTab(view.archTab || "overview");
    return;
  }
  const arch = detail.architecture;
  $("arch-empty").hidden = true;
  $("arch-content").hidden = false;
  $("arch-meta-repo").textContent = arch.github || arch.repo;
  $("arch-meta-sha").textContent = `commit ${(arch.sha || "").slice(0, 7)} (${arch.base})`;
  $("arch-meta-ver").textContent = `v${arch.version}`;
  $("arch-meta-time").textContent = `Updated ${ago(arch.updatedAt)}`;

  const diagWrap = $("arch-diagram-wrap");
  const diagOpen = $("arch-diagram-open");
  const zoomBar = $("arch-zoom-bar");
  if (arch.hasDiagram) {
    const url = `/api/architecture/${encodeURIComponent(arch.repo)}/diagram.svg?v=${encodeURIComponent(arch.updatedAt)}&r=2`;
    const img = el("img", "arch-diagram-img");
    img.src = url;
    img.alt = `${arch.repo} architecture diagram`;
    diagWrap.replaceChildren(img);
    diagOpen.href = url;
    diagOpen.hidden = false;
    zoomBar.hidden = false;
    applyArchZoom();
  } else {
    diagWrap.replaceChildren(el("p", "calm", "No SVG diagram generated for this version yet. Click Refresh architecture above to generate a visual diagram."));
    diagOpen.hidden = true;
    zoomBar.hidden = true;
  }

  renderMarkdownInto($("arch-overview-md"), arch.overview, "No overview recorded yet.");
  $("arch-structure-card").hidden = !arch.architectureMd;
  if (arch.architectureMd) renderMarkdownInto($("arch-structure-md"), arch.architectureMd);
  renderMarkdownInto($("arch-database-md"), arch.databaseMd, "No database map recorded yet. Click Refresh architecture to map schemas, models, and data stores.");
  renderMarkdownInto($("arch-patterns-md"), arch.patternsMd, "No coding pattern profile recorded yet. Click Refresh architecture to map house style, naming, function lengths, and conditionals.");

  const areas = Object.entries(arch.areas || {}).filter(([file]) => file !== ARCH_BACKGROUND_FILE);
  $("arch-areas").replaceChildren(
    ...areas.map(([file, md]) => {
      const panel = el("section", "panel");
      const head = el("div", "panel-head");
      head.append(el("h3", "mono", file));
      const body = el("div", "md-view");
      renderMarkdownInto(body, md);
      panel.append(head, body);
      return panel;
    }),
  );

  renderArchSuggestions(arch);
  renderArchContext();
  setArchTab(view.archTab || "overview");
}

async function selectArchitectureRepo(name) {
  view.archSelected = name;
  renderArchitectureRepos();
  try {
    view.archDetail = await getJson(`/api/architecture/${encodeURIComponent(name)}`);
    renderArchitectureDetail();
  } catch (err) {
    showResult("arch-result", { kind: "bad", title: "Could not load repository architecture", lines: [err.message] });
  }
}

async function loadArchitectureList() {
  try {
    view.archList = await getJson("/api/architecture");
    renderArchitectureRepos();
    if (view.archSelected) await selectArchitectureRepo(view.archSelected);
    watchArchJobs();
  } catch (err) {
    showResult("arch-result", { kind: "bad", title: "Could not load repositories", lines: [err.message] });
  }
}

async function triggerAnalyzeRepo() {
  if (!view.archSelected) return;
  try {
    await post(`/api/architecture/${encodeURIComponent(view.archSelected)}/analyze`, {});
    showResult("arch-result", { kind: "good", title: `Started architecture analysis for ${view.archSelected}. This page updates when it finishes.`, lines: [] });
    notice(`Analyzing ${view.archSelected}...`);
    loadArchitectureList();
  } catch (err) {
    showResult("arch-result", { kind: "bad", title: "Could not start analysis", lines: [err.message] });
  }
}

async function updateSuggestion(s, status) {
  try {
    await post(`/api/architecture/suggestions/${s.id}`, { status });
    const verb = status === "accepted" ? "Adopted into repo rules" : status === "dismissed" ? "Dismissed" : "Reopened";
    notice(`${verb}: ${s.title}`);
    if (view.archSelected) await selectArchitectureRepo(view.archSelected);
    loadArchitectureList();
  } catch (err) {
    showResult("arch-result", { kind: "bad", title: "Could not update suggestion", lines: [err.message] });
  }
}

async function loadModelSettings(force) {
  if (!force && settingsDirty()) return;
  try {
    applySettingsForm(await getJson("/api/settings/models"));
    showResult("st-result", null);
  } catch (err) {
    showResult("st-result", { kind: "bad", title: "Could not load model settings", lines: [err.message] });
  }
}

async function saveModelSettingsForm() {
  const payload = readSettingsForm();
  try {
    const saved = await post("/api/settings/models", { ...payload, base: view.settingsBase });
    applySettingsForm(saved);
    const title = saved.changes && saved.changes.length
      ? `Saved. ${many(saved.changes.length, "setting")} updated, active on the next run.`
      : "Saved. No settings changed.";
    showResult("st-result", { kind: "good", title, changes: saved.changes || [] });
    notice("Model settings saved.");
    refresh();
  } catch (err) {
    showResult("st-result", { kind: "bad", title: "Could not save settings", lines: [err.message] });
  }
}

async function saveCoding() {
  const text = $("coding-text").value;
  try {
    const data = await post("/api/guidelines", { scope: view.codingScope, text, base: view.codingBase });
    view.codingBase = data.hash;
    view.codingSaved = data.text;
    showResult("coding-result", { kind: "good", title: "Saved. Applied from the next run.", lines: [] });
    notice("Coding rules saved.");
  } catch (err) {
    showResult("coding-result", { kind: "bad", title: "Not saved", lines: [err.message] });
  } finally {
    updateCodingButtons();
  }
}

function runLink(ref, count) {
  const label = count > 1 ? `${ref.ticket} ×${count}` : ref.ticket;
  const b = el("button", "ghost az-run", label);
  b.type = "button";
  b.title = `Open run ${ref.run}`;
  b.addEventListener("click", () => openRun(ref.run));
  return b;
}

function deduplicateRuns(runs) {
  const grouped = new Map();
  for (const ref of runs) {
    const existing = grouped.get(ref.ticket);
    if (existing) existing.count += 1;
    else grouped.set(ref.ticket, { ref, count: 1 });
  }
  return [...grouped.values()];
}

function lessonSources(lesson) {
  const box = el("div", "az-sources");
  const deduped = deduplicateRuns(lesson.runs || []).slice(0, AZ_SOURCES_SHOWN);
  box.append(el("span", null, lesson.count > 1 ? `Seen in ${lesson.count} runs:` : "From:"), ...deduped.map((d) => runLink(d.ref, d.count)));
  return box;
}

const AZ_LESSON_BUTTONS = {
  pending: (l) => [
    lessonButton(l, "Use in future runs", "approved", "Saved. Future runs get this lesson."),
    lessonButton(l, "Dismiss", "dismissed", "Dismissed."),
  ],
  approved: (l) => [lessonButton(l, "Stop using", "dismissed", "Removed from future runs.")],
  dismissed: (l) => [lessonButton(l, "Put back", "pending", "Moved back to Waiting for you.")],
};

function azLessonActions(lesson) {
  const wrap = el("div", "ask-actions");
  if (!canAct()) {
    wrap.append(el("span", "calm", "Unlock to change"));
    return wrap;
  }
  wrap.append(...AZ_LESSON_BUTTONS[lesson.status](lesson));
  return wrap;
}

function lessonCardWith(lesson, source) {
  const card = el("article", `az-lesson ${lesson.status}`);
  const top = el("div", "az-lesson-top");
  top.append(el("span", "az-lesson-no", `Lesson ${String(lesson.id).padStart(2, "0")}`), el("span", "az-chip", lessonScopeText(lesson)), el("span", "az-when", ago(lesson.updatedAt)));
  const why = el("p", "az-why");
  why.append(el("b", null, "Why:"), document.createTextNode(lesson.why || "No reason recorded."));
  const foot = el("div", "az-lesson-foot");
  foot.append(source, azLessonActions(lesson));
  card.append(top, el("p", "az-lesson-text", lesson.text), why, foot);
  return card;
}

function azLessonCard(lesson) {
  const card = lessonCardWith(lesson, lessonSources(lesson));
  card.id = `az-lesson-${lesson.id}`;
  return card;
}

function azLessonGrid(list) {
  const grid = el("div", "az-lesson-grid");
  grid.append(...list.map(azLessonCard));
  return grid;
}

function azGroup(title, list, empty) {
  const box = el("div", "az-group");
  const head = el("h3", "az-group-title", title);
  head.append(el("span", "pill", String(list.length)));
  box.append(head, list.length ? azLessonGrid(list) : el("p", "az-empty", empty));
  return box;
}

function renderAzLessons(lessons) {
  const { pending, approved, dismissed } = lessons;
  const total = pending.length + approved.length + dismissed.length;
  $("az-learned-note").textContent = total ? "Only approved lessons are injected into future prompts." : "";
  if (!total) {
    $("az-lessons").replaceChildren(el("p", "az-empty", "No lessons yet. Reviews suggest lessons after runs finish."));
    return;
  }
  const parts = [
    azGroup("Waiting for approval", pending, "Nothing waiting for approval."),
    azGroup("In use", approved, "No approved lessons yet."),
  ];
  if (dismissed.length) {
    const details = keptOpen(el("details", "az-dismissed"), "dismissed");
    details.append(el("summary", null, `Dismissed (${dismissed.length})`), azLessonGrid(dismissed));
    parts.push(details);
  }
  $("az-lessons").replaceChildren(...parts);
}

function traceChip(n, word) {
  return el("span", "az-chip", `${n} ${n === 1 ? word : `${word}s`}`);
}

function reviewTrace(review) {
  const row = el("div", "az-trace");
  const read = review.read;
  row.append(
    el("span", "az-trace-label", AZ_READ_LABEL[review.status]),
    traceChip(read.steps, "step"),
    traceChip(read.messages, "message"),
    traceChip(read.events, "event"),
    traceChip(read.notes, "note"),
  );
  if (review.status === "done") {
    row.append(el("span", "", "→"), traceChip(review.problems.length, "problem"), traceChip(review.lessons, "lesson"));
  }
  return row;
}

function reviewItem(review, reviewing) {
  const li = el("li", "az-review");
  const head = el("div", "az-review-head");
  const open = el("button", "ghost small", "Open run");
  open.type = "button";
  open.addEventListener("click", () => openRun(review.run));
  const whenText = review.doneAt ? `${ago(review.doneAt)} · ${money(review.costUsd)}` : `queued ${ago(review.at)}`;
  head.append(el("span", "tid", review.ticket), el("span", "az-repo", repoName(review.repo)), reviewBadge(review, reviewing), el("span", "az-when", whenText), open);
  li.append(head, reviewTrace(review), ...reviewBody(review, reviewing));
  return li;
}

const AZ_NOW = {
  off: () => ["Turned off", "Set supervisor.mode to watch in Rules → Rule book to enable."],
  asleep: (d) => ["Not running", d.now.heartbeat ? `Runs inside the daemon. Last seen ${ago(d.now.heartbeat)}.` : "Runs inside the daemon."],
  reviewing: (d) => [`Reviewing ${d.now.reviewing.ticket}`, `Started ${ago(d.now.reviewing.since)}.`],
  watching: (d) => [`Watching ${many(d.now.live, "live run")}`, `Checking every ${d.settings.checkSeconds}s.`],
  queued: (d) => [`${many(d.now.queued, "run")} queued`, d.settings.review ? `Next review starts within ${d.settings.checkSeconds}s.` : "Reviews are turned off."],
  idle: (d) => {
    const last = d.reviews.find((r) => r.status === "done");
    return ["Idle", last ? `Last review: ${last.ticket}, ${ago(last.doneAt)} (${(VERDICT_LABEL[last.verdict] || "reviewed").toLowerCase()}).` : "Waiting for the first finished run."];
  },
};

function setMeter(id, used, max) {
  const share = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
  $(id).style.setProperty("--fill", `${share}%`);
}

function setAzStep(name, number, units, caption) {
  $(`az-n-${name}`).textContent = String(number);
  $(`az-u-${name}`).textContent = number === 1 ? units[0] : units[1];
  $(`az-c-${name}`).textContent = caption;
}

function renderAnalyzer(data) {
  const steady = { ...data, now: { ...data.now, heartbeat: null } };
  const key = JSON.stringify([steady, Math.floor(Date.now() / 60000), canAct()]);
  if (key === view.analyzerKey) return;
  view.analyzerKey = key;

  const state = data.now.state;
  const [headline, sub] = AZ_NOW[state](data);
  $("az-hero").className = `az-hero ${state}`;
  $("az-state").textContent = AZ_STATE_LABEL[state];
  $("az-headline").textContent = headline;
  $("az-sub").textContent = sub;

  $("az-reviews").textContent = String(data.today.reviews);
  $("az-reviews-max").textContent = `of ${data.today.maxReviews}`;
  setMeter("az-reviews-bar", data.today.reviews, data.today.maxReviews);
  $("az-checks-n").textContent = String(data.today.checks);
  $("az-checks-max").textContent = `of ${data.today.maxChecks}`;
  setMeter("az-checks-bar", data.today.checks, data.today.maxChecks);
  $("az-cost").textContent = money(data.today.costUsd);

  const { pending, approved, dismissed } = data.lessons;
  const active = AZ_STEP_ON[state];
  for (const name of AZ_STEPS) $(`az-step-${name}`).classList.toggle("on", name === active);
  $("az-step-learn").classList.toggle("needs", pending.length > 0);
  $("az-flag-learn").hidden = pending.length === 0;
  setAzStep("watch", data.totals.checks, ["live check", "live checks"], `${many(data.totals.flags, "flag")} raised so far.`);
  setAzStep("review", data.totals.reviewed, ["run reviewed", "runs reviewed"], "Post-run audit of steps, notes, and events.");
  setAzStep("learn", pending.length, ["lesson waiting", "lessons waiting"], pending.length ? "Approve below to apply to future runs." : "Suggested lessons land here.");
  setAzStep("apply", approved.length, ["lesson in use", "lessons in use"], `Injected into prompts (${dismissed.length} dismissed).`);

  renderAzLessons(data.lessons);

  $("az-did-note").textContent = data.reviews.length ? `${many(data.reviews.length, "review")}, newest first` : "";
  $("az-reviews-list").replaceChildren(...(data.reviews.length ? data.reviews.map((r) => reviewItem(r, data.now.reviewing)) : [el("li", "az-empty", "No reviews yet.")]));

  $("az-setup-box").hidden = data.setup.length === 0;
  $("az-setup-note").textContent = `${data.setup.length} to fix`;
  $("az-setup-list").replaceChildren(...data.setup.map((p) => {
    const li = el("li", "az-setup-item");
    li.append(el("span", null, p.text), runLink(p, 1));
    return li;
  }));

  $("az-checks-note").textContent = data.checks.length ? `Last ${data.checks.length}` : "";
  $("az-checks").replaceChildren(...(data.checks.length ? data.checks.map((c) => {
    const li = el("li", "az-check");
    li.append(runLink(c, 1), el("span", "az-check-status", CHECK_LABEL[c.status] || c.status), el("span", "az-when", `${Math.round(c.confidence * 100)}% · ${ago(c.at)}`));
    return li;
  }) : [el("li", "az-empty", data.settings.judge ? "No live checks yet." : "Live judge is off.")]));

  if (view.azFocus !== null) {
    const card = $(`az-lesson-${view.azFocus}`);
    view.azFocus = null;
    if (card) {
      card.classList.add("spot");
      card.scrollIntoView({ block: "center" });
    }
  }
}

async function loadAnalyzer() {
  if (view.page !== "analyzer") return;
  try {
    const { data } = await getLive("/api/analyzer");
    if (view.page === "analyzer") renderAnalyzer(data);
  } catch (err) {
    notice(`Could not load analyzer: ${err.message}`);
  }
}

function renderAnalyzerBadge(state) {
  const waiting = state.lessons ? state.lessons.pending.length : 0;
  $("analyzer-badge").textContent = waiting ? String(waiting) : "";
}

function eventClass(name) {
  const text = String(name);
  if (text.endsWith("error") || text.endsWith("failed")) return "error";
  return text.split(".")[0];
}

function fieldText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(fieldText).join(", ");
  return JSON.stringify(value);
}

function eventText(event) {
  if (event.event === "agent.say" || event.event === "agent.out" || event.event === "agent.journal") return event.text || "";
  if (event.event === "run.start") return `started ${event.kind === "fix" ? "follow-up" : "work"} on ${event.ticket}${event.reason ? ` (${event.reason})` : ""}`;
  const parts = [];
  for (const [key, value] of Object.entries(event)) {
    if (HIDDEN_FIELDS.has(key)) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    parts.push(`${key}: ${fieldText(value)}`);
  }
  return parts.join(" · ");
}

function eventRow(event) {
  const li = el("li");
  if (event.run) li.dataset.run = event.run;
  li.dataset.event = String(event.event || "");
  const name = el("span", `ev ${eventClass(event.event)}`, event.event);
  name.title = event.event;
  let body;
  if (event.event === "agent.tool") {
    body = el("span", "txt");
    body.append(el("span", "tool", String(event.tool || "tool")), document.createTextNode(event.text || ""));
  } else {
    body = el("span", "txt", eventText(event));
  }
  li.append(el("span", "at", when(event.at)), el("span", "rid", event.run || "foreman"), name, body);
  return li;
}

function ticketFor(runId) {
  if (!runId || !view.state) return "";
  for (const r of view.state.runs) {
    if (r.id === runId || (r.rounds || []).some((round) => round.id === runId)) return r.ticket;
  }
  return "";
}

function applyLogFilter() {
  const query = $("log-filter").value.trim().toLowerCase();
  const hideHalted = $("hide-halted").checked;
  let hiddenHalted = 0;
  for (const row of $("feed").children) {
    const isHaltedTick = row.dataset.event === "pass.halted";
    if (hideHalted && isHaltedTick) {
      row.hidden = true;
      hiddenHalted += 1;
      continue;
    }
    if (!query) {
      row.hidden = false;
      continue;
    }
    const text = `${row.textContent} ${ticketFor(row.dataset.run)}`.toLowerCase();
    row.hidden = !text.includes(query);
  }
  $("halted-hidden-count").textContent = hiddenHalted ? `${hiddenHalted} hidden` : "";
}

function prependCapped(list, row) {
  list.prepend(row);
  while (list.childElementCount > MAX_ROWS) list.lastElementChild.remove();
}

function noteTool(event) {
  if (event.event !== "agent.tool" || !event.run) return;
  view.nowByRun.set(event.run, `${event.tool} ${event.text || ""}`.trim());
}

function inSelectedRun(id) {
  if (!id) return false;
  if (id === view.selectedRun) return true;
  const run = view.state && view.state.runs.find((r) => r.id === view.selectedRun);
  return Boolean(run && (run.rounds || []).some((r) => r.id === id));
}

function addEvent(event) {
  noteTool(event);
  prependCapped($("feed"), eventRow(event));
  applyLogFilter();
  if (event.event === "agent.tool" && view.state) renderRuns(view.state);
  if (event.event === "agent.tool" && view.detail && view.detail.chat) renderChatBusy(view.detail.chat);
  if (!RELOAD_EVENTS.test(String(event.event))) return;
  const matchesTicket = view.detail && event.ticket && String(event.ticket).toUpperCase() === String(view.detail.run.ticket).toUpperCase();
  if (inSelectedRun(event.run) || matchesTicket) scheduleDetail();
  refresh();
}

async function loadEvents() {
  try {
    const events = await getJson("/api/events");
    for (const event of events) noteTool(event);
    $("feed").replaceChildren(...events.slice().reverse().map(eventRow));
    applyLogFilter();
    if (view.state) renderRuns(view.state);
  } catch (err) {
    notice(`Could not load activity: ${err.message}`, true);
  }
}

async function act(path, body, done) {
  try {
    await post(path, body);
    notice(done);
  } catch (err) {
    notice(err.message, true);
  }
  refresh();
  loadDetail();
}

let pendingConfirm = null;

function finishConfirm(result) {
  const resolve = pendingConfirm;
  pendingConfirm = null;
  const dialog = $("confirm-dialog");
  if (dialog.open) dialog.close();
  if (resolve) resolve(result);
}

function confirmGlyph(tone) {
  if (tone === "go") return "▶";
  if (tone === "kill") return "■";
  if (tone === "warn") return "!";
  return "✓";
}

function askConfirm({ title, body, confirmLabel = "Confirm", tone = "primary" }) {
  if (pendingConfirm) finishConfirm(false);
  $("confirm-title").textContent = title;
  $("confirm-body").textContent = body;
  const icon = $("confirm-icon");
  icon.className = `dialog-icon ${tone}`;
  icon.textContent = confirmGlyph(tone);
  const ok = $("confirm-ok");
  ok.textContent = confirmLabel;
  ok.className = tone;
  return new Promise((resolve) => {
    pendingConfirm = resolve;
    $("confirm-dialog").showModal();
    ok.focus();
  });
}

function bindDialogBackdrop(dialog, onCancel) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) onCancel();
  });
}

function openHalt() {
  const dialog = $("halt-dialog");
  dialog.showModal();
  $("halt-reason").select();
}

function submitHalt(event) {
  event.preventDefault();
  $("halt-dialog").close();
  const reason = $("halt-reason").value.trim() || "stopped from the dashboard";
  act("/api/halt", { reason }, "Stop sent. Running agents stop within seconds.");
}

const picker = { rows: [], repos: [], shown: [], active: 0, input: null, row: null, load: 0, search: { query: "", state: "idle", note: "" }, searchTimer: 0, loading: false };

function findRepo(text) {
  const wanted = text.trim().toLowerCase();
  return picker.repos.find((r) => r.name.toLowerCase() === wanted) || null;
}

function repoMatches(query) {
  const wanted = query.trim().toLowerCase();
  const taken = picker.row ? picker.row.repos : [];
  return picker.repos.filter((r) => r.name.toLowerCase().includes(wanted) && !taken.includes(r.name));
}

function repoOption(repo, index) {
  const option = el("button", "repo-opt", repo.name);
  option.type = "button";
  option.setAttribute("role", "option");
  option.dataset.index = String(index);
  option.addEventListener("mousedown", (event) => event.preventDefault());
  option.addEventListener("click", () => chooseRepo(repo));
  return option;
}

function repoGroup(title, repos, offset) {
  if (repos.length === 0) return [];
  return [el("p", "repo-group", title), ...repos.map((r, i) => repoOption(r, offset + i))];
}

function markActiveRepo() {
  for (const option of $("repo-pop").querySelectorAll(".repo-opt")) {
    const on = Number(option.dataset.index) === picker.active;
    option.classList.toggle("active", on);
    if (on) option.scrollIntoView({ block: "nearest" });
  }
}

function renderRepoPop(query) {
  const found = repoMatches(query);
  const own = found.filter((r) => r.source === "config");
  const more = found.filter((r) => r.source !== "config");
  picker.shown = [...own, ...more];
  picker.active = 0;
  $("repo-pop").replaceChildren(...repoGroup("Configured in Foreman", own, 0), ...repoGroup("More on GitHub", more, own.length));
  if (found.length === 0) $("repo-pop").append(el("p", "repo-none", "No repo matches."));
}

function placeRepoPop(field) {
  const pop = $("repo-pop");
  const box = field.getBoundingClientRect();
  const width = Math.max(box.width, 260);
  const below = window.innerHeight - box.bottom;
  const up = below < 280 && box.top > below;
  pop.style.width = `${width}px`;
  pop.style.left = `${Math.max(8, box.right - width)}px`;
  pop.style.top = up ? "auto" : `${box.bottom + 4}px`;
  pop.style.bottom = up ? `${window.innerHeight - box.top + 4}px` : "auto";
}

function openRepoPop(row, query) {
  picker.input = row.input;
  picker.row = row;
  renderRepoPop(query);
  placeRepoPop(row.field);
  $("repo-pop").hidden = false;
  row.input.setAttribute("aria-expanded", "true");
  markActiveRepo();
  syncStartButtons();
}

function closeRepoPop() {
  if (picker.input) picker.input.setAttribute("aria-expanded", "false");
  picker.input = null;
  picker.row = null;
  $("repo-pop").hidden = true;
}

function chooseRepo(repo) {
  const row = picker.row;
  if (!row) return;
  row.edited = true;
  setRowRepos(row, [...row.repos, repo.name]);
  row.input.value = "";
  openRepoPop(row, "");
}

function moveRepo(step) {
  const count = picker.shown.length;
  if (count === 0) return;
  picker.active = (picker.active + step + count) % count;
  markActiveRepo();
}

function repoKeydown(row, event) {
  if (event.key === "Backspace" && row.input.value === "" && row.repos.length > 0) {
    row.edited = true;
    setRowRepos(row, row.repos.slice(0, -1));
    if (picker.row === row) openRepoPop(row, "");
    return;
  }
  if ($("repo-pop").hidden) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveRepo(event.key === "ArrowDown" ? 1 : -1);
  } else if (event.key === "Enter") {
    event.preventDefault();
    const repo = picker.shown[picker.active];
    if (repo) chooseRepo(repo);
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeRepoPop();
  }
}

function repoInput(row) {
  const input = el("input", "repo-add");
  input.type = "text";
  input.placeholder = "Add repo";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-controls", "repo-pop");
  input.setAttribute("aria-expanded", "false");
  input.setAttribute("aria-label", `Add a repo for ${row.choice.ticket}`);
  input.addEventListener("focus", () => openRepoPop(row, input.value));
  input.addEventListener("click", () => {
    if (picker.input !== input) openRepoPop(row, input.value);
  });
  input.addEventListener("input", () => openRepoPop(row, input.value));
  input.addEventListener("keydown", (event) => repoKeydown(row, event));
  input.addEventListener("blur", closeRepoPop);
  return input;
}

function repoChip(row, name) {
  const chip = el("span", "repo-chip", name);
  const remove = el("button", "repo-chip-x", "×");
  remove.type = "button";
  remove.setAttribute("aria-label", `Remove ${name}`);
  remove.addEventListener("mousedown", (event) => event.preventDefault());
  remove.addEventListener("click", () => {
    row.edited = true;
    setRowRepos(row, row.repos.filter((r) => r !== name));
    if (picker.row === row) openRepoPop(row, row.input.value);
  });
  chip.append(remove);
  return chip;
}

function setRowRepos(row, repos) {
  row.repos = repos;
  row.input.placeholder = repos.length === 0 ? "Search repos" : "Add repo";
  for (const chip of row.field.querySelectorAll(".repo-chip")) chip.remove();
  row.input.before(...repos.map((name) => repoChip(row, name)));
  syncStartButtons();
}

function showPick(row, pick) {
  row.why.classList.remove("loading");
  if (!pick) {
    row.why.textContent = "Pick a repo manually.";
    return;
  }
  if (pick.by === "model") row.why.textContent = `Suggested: ${pick.why}`;
  else if (pick.by === "labels") row.why.textContent = "Matched from ticket labels.";
  else row.why.textContent = pick.why || "Pick a repo manually.";
  if (row.edited) return;
  setRowRepos(row, pick.repos.filter((name) => findRepo(name)));
}

function estimateKey(estimate) {
  return estimate === null ? "none" : String(estimate);
}

function startButtonText(row, full) {
  if (row.choice.moveTo) return full ? "Move and queue" : "Move and start";
  return full ? "Queue" : "Start";
}

function syncStartButtons() {
  const { full } = activeSlotInfo();
  for (const row of picker.rows) {
    if (!row.button) continue;
    row.button.disabled = row.repos.length === 0 || Boolean(row.queued);
    if (!row.queued) row.button.textContent = startButtonText(row, full);
  }
}

async function askForPick(row) {
  const { ticket } = row.choice;
  row.why.textContent = "Suggesting a repo...";
  row.why.classList.add("loading");
  try {
    const picks = await getJson(`/api/repo-picks?ticket=${encodeURIComponent(ticket)}`);
    showPick(row, picks[ticket]);
  } catch (err) {
    row.why.classList.remove("loading");
    offerPick(row, `Could not suggest a repo: ${err.message} `);
  }
}

function offerPick(row, problem = "") {
  const ask = el("button", "pick-ask", problem ? "Try again" : "Suggest a repo");
  ask.type = "button";
  ask.addEventListener("click", () => askForPick(row));
  row.why.replaceChildren(problem, ask);
}

function ticketRow(choice, group) {
  const row = { choice, group, li: el("li", choice.startable ? "start-row" : "start-row blocked"), repos: [], edited: false, button: null };
  const body = el("div", "start-body");
  const link = webLink("start-ticket", choice.ticket, choice.url);
  const estimate = choice.estimate === null ? "No estimate" : `Estimate ${choice.estimate}`;
  const meta = [choice.status, estimate, choice.labels.join(", "), choice.assignedToOther ? "Assigned to someone else" : ""].filter(Boolean).join(" · ");
  body.append(link, el("p", "start-title", choice.title), el("p", "start-why", meta));
  row.li.append(body);
  if (!choice.startable) {
    body.append(el("p", "start-why", `Blocked: ${choice.reasons.join("; ")}`));
    return row;
  }
  if (choice.moveTo) body.append(el("p", "start-move", `Starting moves it from ${choice.status} to ${choice.moveTo} on Linear.`));
  row.field = el("div", "repo-field");
  row.field.addEventListener("click", (event) => {
    if (event.target === row.field) row.input.focus();
  });
  row.input = repoInput(row);
  row.field.append(row.input);
  row.button = el("button", "go small", "Start");
  row.button.type = "button";
  row.button.addEventListener("click", () => {
    if (row.repos.length > 0) startTicket(row);
  });
  row.why = el("p", "pick-why");
  if (group === "ready") {
    row.why.textContent = "Suggesting repos...";
    row.why.classList.add("loading");
  } else {
    offerPick(row);
  }
  const bar = el("div", "start-pick");
  bar.append(row.field, row.button, row.why);
  setRowRepos(row, []);
  row.li.append(bar);
  return row;
}

function fillFilter(id, all, options) {
  const select = $(id);
  select.replaceChildren(new Option(all, ""), ...options.map((o) => new Option(o.text, o.value)));
  select.hidden = options.length < 2;
}

function buildFilters(choices) {
  const plain = (vals) => [...new Set(vals)].sort((a, b) => a.localeCompare(b)).map((v) => ({ text: v, value: v }));
  const estKeys = [...new Set(choices.map((c) => estimateKey(c.estimate)))];
  const estOpts = [
    ...estKeys.filter((k) => k !== "none").sort((a, b) => Number(a) - Number(b)).map((k) => ({ text: `Estimate ${k}`, value: k })),
    ...(estKeys.includes("none") ? [{ text: "No estimate", value: "none" }] : []),
  ];
  fillFilter("start-by-status", "All statuses", plain(choices.map((c) => c.status)));
  fillFilter("start-by-label", "All labels", plain(choices.flatMap((c) => c.labels)));
  fillFilter("start-by-estimate", "Any estimate", estOpts);
}

function ticketCountText(shown, total) {
  const { active, limit, full } = activeSlotInfo();
  const slotNote = full ? ` · ${active}/${limit} slots busy (new picks will queue)` : ` · ${active}/${limit} slots active`;
  if (total === 0) return "No open tickets are assigned to you. Search to find any ticket by ID or words.";
  if (shown === total) return `${many(shown, "ticket")}${slotNote}.`;
  return `Showing ${shown} of ${total} tickets${slotNote}.`;
}

const START_GROUPS = [
  { key: "ready", title: "Ready to start" },
  { key: "other", title: "Your other open tickets" },
  { key: "found", title: "More from Linear" },
];
const SEARCH_WAIT_MS = 300;

function idleSearch() {
  return { query: "", state: "idle", note: "" };
}

function matchesStartFilters(choice) {
  const status = $("start-by-status").value;
  const label = $("start-by-label").value;
  const estimate = $("start-by-estimate").value;
  if (status && choice.status !== status) return false;
  if (label && !choice.labels.includes(label)) return false;
  return !estimate || estimateKey(choice.estimate) === estimate;
}

function matchesStartSearch(row) {
  const { query, state } = picker.search;
  if (row.group === "found" && state === "done") return true;
  const c = row.choice;
  const text = `${c.ticket} ${c.title} ${c.status} ${c.labels.join(" ")}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

function startStatusText(shown) {
  const { query, state, note } = picker.search;
  if (picker.loading && shown === 0) return "Loading Linear tickets...";
  const count = ticketCountText(shown, picker.rows.length);
  if (state === "error") return `Could not search Linear: ${note}`;
  if (state === "searching") return shown === 0 ? `Looking in Linear for "${query}"...` : `${count} Looking in Linear too...`;
  if (shown === 0 && query) return note || `Nothing matches "${query}". Check the ID, try other words or clear the filters.`;
  return note ? `${count} ${note}` : count;
}

function showStartRows(rows) {
  const list = $("start-list");
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const groups = START_GROUPS.map((g) => ({ ...g, rows: rows.filter((r) => r.group === g.key) })).filter((g) => g.rows.length > 0);
  const onlyReady = groups.length === 1 && groups[0].key === "ready";
  list.replaceChildren(...groups.flatMap((g) => [...(onlyReady ? [] : [el("li", "start-group", g.title)]), ...g.rows.map((r) => r.li)]));
  if (focused?.isConnected) focused.focus();
}

function applyFilters() {
  closeRepoPop();
  const shown = picker.rows.filter((r) => matchesStartFilters(r.choice) && matchesStartSearch(r));
  showStartRows(shown);
  $("start-status").classList.toggle("start-error", picker.search.state === "error");
  $("start-status").textContent = startStatusText(shown.length);
}

function keepFound(choices) {
  const loaded = picker.rows.filter((r) => r.group !== "found");
  const known = new Map(picker.rows.map((r) => [r.choice.ticket, r]));
  const own = new Set(loaded.map((r) => r.choice.ticket));
  const extra = choices.filter((c) => !own.has(c.ticket));
  picker.rows = [...loaded, ...extra.map((c) => known.get(c.ticket) ?? ticketRow(c, "found"))];
}

async function searchLinear(search) {
  try {
    const { tickets, note } = await getJson(`/api/ticket-search?q=${encodeURIComponent(search.query)}`);
    if (picker.search !== search) return;
    keepFound(tickets);
    Object.assign(search, { state: "done", note });
  } catch (err) {
    if (picker.search !== search) return;
    keepFound([]);
    Object.assign(search, { state: "error", note: err.message });
  }
  applyFilters();
  syncStartButtons();
}

function searchTyped() {
  const query = $("start-search").value.trim();
  const wide = query.length >= 2;
  clearTimeout(picker.searchTimer);
  const search = { query, state: wide ? "searching" : "idle", note: "" };
  picker.search = search;
  if (wide) picker.searchTimer = setTimeout(() => searchLinear(search), SEARCH_WAIT_MS);
  else keepFound([]);
  applyFilters();
}

function resetStartList() {
  clearTimeout(picker.searchTimer);
  picker.loading = false;
  picker.rows = [];
  picker.search = idleSearch();
  $("start-search").value = "";
  $("start-status").classList.remove("start-error");
  $("start-list").replaceChildren();
  $("start-note").hidden = true;
  buildFilters([]);
}

function showLoadedTickets(choices) {
  picker.loading = false;
  const own = new Set(choices.map((c) => c.ticket));
  const found = picker.rows.filter((r) => r.group === "found" && !own.has(r.choice.ticket));
  picker.rows = [...choices.map((c) => ticketRow(c, c.moveTo ? "other" : "ready")), ...found];
  buildFilters(choices);
  applyFilters();
  syncStartButtons();
}

async function suggestRepos(load) {
  try {
    const picks = await getJson("/api/repo-picks");
    if (load !== picker.load) return;
    for (const row of picker.rows) if (row.why && row.group === "ready") showPick(row, picks[row.choice.ticket]);
  } catch (err) {
    if (load !== picker.load) return;
    $("start-note").textContent = `Could not suggest repos: ${err.message}`;
    $("start-note").hidden = false;
  }
}

async function loadTickets() {
  const load = ++picker.load;
  resetStartList();
  $("start-filters").hidden = setupNeedsKeys();
  if (setupNeedsKeys()) {
    $("start-status").textContent = "Connect Linear and GitHub first. The steps are on the Today page.";
    return;
  }
  $("start-search").focus();
  picker.loading = true;
  $("start-status").textContent = "Loading Linear tickets...";
  try {
    const [choices, repoList] = await Promise.all([
      getJson("/api/tickets"),
      getJson("/api/repos").catch((err) => ({ repos: [], note: `Could not load repos: ${err.message}` })),
    ]);
    if (load !== picker.load) return;
    picker.repos = repoList.repos;
    $("start-note").textContent = repoList.note;
    $("start-note").hidden = !repoList.note;
    showLoadedTickets(choices);
    if (picker.rows.some((r) => r.why && r.group === "ready")) suggestRepos(load);
  } catch (err) {
    if (load !== picker.load) return;
    picker.loading = false;
    $("start-status").textContent = `Could not load tickets: ${err.message}`;
    $("start-status").classList.add("start-error");
  }
}

function showQueuedStart(row, result) {
  row.queued = true;
  row.button.textContent = `Queued #${result.position}`;
  row.button.disabled = true;
  const text = `${result.started} queued (#${result.position}) and starts automatically when a slot opens.`;
  $("start-status").textContent = text;
  notice(text);
  syncStartButtons();
}

async function startTicket(row) {
  const { ticket, moveTo } = row.choice;
  for (const button of $("start-list").querySelectorAll(".go")) button.disabled = true;
  $("start-status").classList.remove("start-error");
  $("start-status").textContent = moveTo ? `Moving ${ticket} to ${moveTo} and starting...` : `Starting ${ticket}...`;
  const notes = ($("start-notes").value || "").trim();
  try {
    const result = await post("/api/tickets/start", { ticket, repos: row.repos, ...(notes ? { notes } : {}), ...(moveTo ? { moveStatus: true } : {}) });
    $("start-notes").value = "";
    if (result.queued) {
      showQueuedStart(row, result);
    } else {
      $("start-dialog").close();
      notice(`Started ${result.started} in ${result.repos.join(", ")}.`);
    }
  } catch (err) {
    $("start-status").textContent = err.message;
    $("start-status").classList.add("start-error");
    syncStartButtons();
  }
  refresh();
}

async function resumeAll() {
  const ok = await askConfirm({
    title: "Resume Foreman?",
    body: "PR checks and scheduled runs will start again on the next watcher pass.",
    confirmLabel: "Resume Foreman",
    tone: "go",
  });
  if (!ok) return;
  act("/api/resume", {}, "Resumed.");
}

async function setManualRunStatus(runId, ticket, nextStatus) {
  if (!canAct()) {
    notice("Unlock with the dashboard token to update run status.");
    return;
  }
  view.updatingRunStatus = runId;
  $("d-resolve").disabled = true;
  $("d-run-status").disabled = true;
  try {
    await post(`/api/runs/${encodeURIComponent(runId)}/status`, { status: nextStatus });
    const label = nextStatus === "done" ? "resolved" : statusLabel(nextStatus);
    notice(`${ticket} marked as ${label}.`);
    await Promise.all([refresh(), loadDetail()]);
  } catch (err) {
    notice(`Could not update ${ticket} status: ${err.message}`, true);
  } finally {
    view.updatingRunStatus = null;
    if (view.detail) renderCaseHead(view.detail);
  }
}

async function saveRunRepos(runId, ticket, repos) {
  if (!canAct()) {
    notice("Unlock with the dashboard token to change repositories.");
    return false;
  }
  if (!Array.isArray(repos) || repos.length === 0) return false;
  view.updatingRunRepos = runId;
  if (view.detail) renderRunRepos(view.detail.run);
  try {
    const res = await post(`/api/runs/${encodeURIComponent(runId)}/repos`, { repos });
    const shown = (res.repos || repos).map((r) => String(r).split("/").pop()).join(", ");
    notice(`Updated ${ticket} repos: ${shown}`);
    await Promise.all([refresh(), loadDetail()]);
    return true;
  } catch (err) {
    notice(`Could not update ${ticket} repos: ${err.message}`, true);
    return false;
  } finally {
    view.updatingRunRepos = null;
    if (view.detail) renderRunRepos(view.detail.run);
  }
}

function renderRepoAttachList() {
  const q = ($("repo-attach-search").value || "").trim().toLowerCase();
  const all = view.attachRepoCatalog || [];
  const selected = view.attachRepoSelected || new Set();
  const filtered = all.filter((r) => {
    if (!q) return true;
    return r.name.toLowerCase().includes(q) || r.github.toLowerCase().includes(q) || (r.description || "").toLowerCase().includes(q);
  });
  const nodes = filtered.map((r) => {
    const key = r.name.toLowerCase();
    const checked = selected.has(key) || selected.has(r.github.toLowerCase());
    const label = el("label", "repo-attach-item");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = checked;
    box.disabled = !checked && selected.size >= 5;
    box.addEventListener("change", () => {
      if (box.checked) {
        if (selected.size >= 5) {
          box.checked = false;
          return;
        }
        selected.add(key);
      } else {
        selected.delete(key);
        selected.delete(r.github.toLowerCase());
      }
      renderRepoAttachList();
    });
    const meta = el("span", "repo-attach-meta");
    const top = el("span", "repo-attach-top");
    top.append(el("span", "repo-attach-name", r.name));
    if (r.github && r.github !== r.name) top.append(el("span", "repo-attach-slug", r.github));
    if (r.readOnly) top.append(el("span", "pill", "Read-only"));
    if (r.excluded) top.append(el("span", "pill", "Reference"));
    else if (r.source === "github") top.append(el("span", "pill", "GitHub"));
    meta.append(top);
    if (r.description) meta.append(el("span", "repo-attach-desc", r.description));
    label.append(box, meta);
    return label;
  });
  if (nodes.length === 0) {
    $("repo-attach-list").replaceChildren(el("p", "calm", q ? `No repositories match "${q}".` : "No repositories available."));
  } else {
    $("repo-attach-list").replaceChildren(...nodes);
  }
  const count = selected.size;
  $("repo-attach-count").textContent = `${count} / 5 selected`;
  $("repo-attach-save").disabled = count === 0 || count > 5;
}

async function openRepoAttachDialog(run) {
  if (!canAct()) {
    notice("Unlock with the dashboard token to add repositories.");
    return;
  }
  view.attachRepoRun = run;
  view.attachRepoSelected = new Set(repoList(run.repo).map((n) => n.toLowerCase()));
  $("repo-attach-title").textContent = `Repositories for ${run.ticket}`;
  $("repo-attach-search").value = "";
  $("repo-attach-err").hidden = true;
  $("repo-attach-note").hidden = true;
  $("repo-attach-list").replaceChildren(el("p", "calm", "Loading repositories..."));
  $("repo-attach-save").disabled = true;
  $("repo-attach-dialog").showModal();
  try {
    const data = await getJson("/api/repos?all=1");
    view.attachRepoCatalog = data.repos || [];
    if (data.note) {
      $("repo-attach-note").textContent = data.note;
      $("repo-attach-note").hidden = false;
    }
    renderRepoAttachList();
    $("repo-attach-search").focus();
  } catch (err) {
    $("repo-attach-err").textContent = err.message;
    $("repo-attach-err").hidden = false;
    $("repo-attach-list").replaceChildren();
  }
}

async function submitRepoAttachForm(event) {
  event.preventDefault();
  const run = view.attachRepoRun;
  if (!run) return;
  const all = view.attachRepoCatalog || [];
  const selected = view.attachRepoSelected || new Set();
  const chosen = [];
  for (const r of all) {
    if (selected.has(r.name.toLowerCase()) || selected.has(r.github.toLowerCase())) chosen.push(r.name);
  }
  if (chosen.length === 0) {
    $("repo-attach-err").textContent = "Select at least one repository.";
    $("repo-attach-err").hidden = false;
    return;
  }
  $("repo-attach-save").disabled = true;
  $("repo-attach-err").hidden = true;
  const ok = await saveRunRepos(run.id, run.ticket, chosen);
  if (ok) $("repo-attach-dialog").close();
  else $("repo-attach-save").disabled = false;
}

async function resolveSelectedRun() {
  const run = view.detail && view.detail.run;
  if (!run) return;
  await setManualRunStatus(run.id, run.ticket, "done");
}

async function changeManualRunStatus() {
  const sel = $("d-run-status");
  const runId = sel.dataset.runId;
  const ticket = sel.dataset.ticket;
  const prev = sel.dataset.current;
  const next = sel.value;
  if (!runId || !next || next === prev) return;
  await setManualRunStatus(runId, ticket || runId, next);
}

async function retrySelected() {
  const run = view.detail && view.detail.run;
  if (!run) return;
  if (!canAct()) {
    notice("Unlock with the dashboard token to retry runs.");
    return;
  }
  view.retryingRun = run.id;
  $("d-retry").disabled = true;
  $("d-retry").textContent = "Starting...";
  try {
    const res = await post(`/api/runs/${encodeURIComponent(run.id)}/retry`, {});
    if (res.queued) {
      notice(`${res.started} queued (#${res.position}) and starts automatically when a slot opens.`);
      await refresh();
    } else {
      notice(`Retrying ${res.started} on ${(res.repos || []).join(", ")}.`);
      await refresh();
      setTimeout(async () => {
        await refresh();
        const newest = (view.state && view.state.runs || []).find((r) => r.ticket === run.ticket && r.id !== run.id && r.status === "running");
        if (newest) selectRun(newest.id, true);
      }, 1500);
    }
  } catch (err) {
    notice(`Could not retry ${run.ticket}: ${err.message}`);
  } finally {
    view.retryingRun = null;
    if (view.detail) renderCaseHead(view.detail);
  }
}

async function stopSelected() {
  const id = view.selectedRun;
  if (!id) return;
  const run = view.detail && view.detail.run;
  if (run && run.status !== "running" && waitingFollowUp(run)) return cancelWaitingChat(run.ticket);
  const isFollowUp = Boolean(run && (run.liveRound || run.kind === "fix"));
  const ticket = run ? run.ticket : `run ${id}`;
  const ok = await askConfirm({
    title: isFollowUp ? `Stop follow-up for ${ticket}?` : `Stop ${ticket}?`,
    body: isFollowUp
      ? "The active follow-up round will stop immediately. Existing pull requests remain open."
      : "The active agent will stop immediately and the Linear ticket will return to Todo.",
    confirmLabel: isFollowUp ? "Stop follow-up" : "Stop run",
    tone: "kill",
  });
  if (!ok) return;
  act(`/api/runs/${encodeURIComponent(id)}/stop`, {}, `Stop sent to ${ticket}.`);
}

function reloadIfAccessChanged() {
  if (canAct() === view.couldAct) return;
  view.couldAct = canAct();
  loadDetail();
}

let refreshing = false;
let refreshAgain = false;
let drawnAt = 0;

const REDRAW_AT_LEAST_EVERY_MS = 15_000;

function redrawDue(state) {
  if (view.loadFailed || state.activeRunCount > 0) return true;
  if (state.runs.some((r) => r.status === "running")) return true;
  return Date.now() - drawnAt >= REDRAW_AT_LEAST_EVERY_MS;
}

function poll() {
  pollSetup();
  if (!refreshing) refresh(true);
}

async function refresh(quiet = false) {
  if (refreshing) {
    refreshAgain = true;
    return;
  }
  refreshing = true;
  try {
    await refreshOnce(quiet);
  } finally {
    refreshing = false;
  }
  if (refreshAgain) {
    refreshAgain = false;
    refresh();
  }
}

async function refreshOnce(quiet) {
  try {
    const { data: state, changed } = await getLive("/api/state");
    if (quiet && !changed && !redrawDue(state)) {
      renderHeader(state);
      loadAnalyzer();
      return;
    }
    drawnAt = Date.now();
    view.state = state;
    if (view.loadFailed) notice("");
    view.loadFailed = false;
    connect();
    renderHeader(state);
    renderAttentionViews(state);
    renderQueue(state);
    renderLessonsInUse(state);
    renderAnalyzerBadge(state);
    loadAnalyzer();
    renderRules(state);
    renderRuns(state);
    updateRulesButtons();
    updateTicketRulesButtons();
    updateCodingButtons();
    updateSettingsButtons();
    updateChatControls();
    syncCaseStatus();
    reloadIfAccessChanged();
  } catch (err) {
    view.loadFailed = true;
    notice(`Could not load Foreman: ${err.message}`, true);
  }
}

function setLive(live) {
  view.live = live;
  if (view.state) renderDuty(view.state);
}

function connect() {
  if (view.source && view.source.readyState !== EventSource.CLOSED) return;
  const source = new EventSource("/api/stream");
  let opened = Boolean(view.source);
  view.source = source;
  source.onopen = () => {
    setLive(true);
    if (opened) loadEvents();
    opened = true;
  };
  source.onerror = () => setLive(false);
  source.onmessage = (msg) => {
    try {
      addEvent(JSON.parse(msg.data));
    } catch {
      return;
    }
  };
}

async function unlock(token) {
  saveToken(token);
  const problem = await openReadSession().catch((err) => err.message);
  if (problem) return notice(`Could not unlock: ${problem}`, true);
  closeTokenPop();
  view.askedToUnlock = false;
  view.asksKey = "";
  notice("Unlocked for this browser tab.");
  updateChatControls();
  refresh();
  loadSetup();
  loadDetail();
}

function openStartDialog() {
  $("start-notes").value = "";
  $("start-dialog").showModal();
  loadTickets();
}

function bindEvents() {
  $("brand-home").addEventListener("click", () => {
    $("workspace").classList.remove("mobile-detail");
    showPage("today");
  });
  for (const p of PAGES) $(`nav-${p}`).addEventListener("click", () => showPage(p));
  $("team").addEventListener("click", () => showPage("settings"));
  $("mobile-back").addEventListener("click", () => $("workspace").classList.remove("mobile-detail"));

  $("token-toggle").addEventListener("click", () => {
    if ($("token-pop").hidden) openTokenPop();
    else closeTokenPop();
  });
  $("token-change").addEventListener("click", () => {
    if ($("token-pop").hidden) openTokenPop();
    else closeTokenPop();
  });
  $("token-form").addEventListener("submit", (event) => {
    event.preventDefault();
    unlock($("token").value.trim());
  });
  document.addEventListener("click", (event) => {
    if (!$("token-pop").hidden && !$("token-wrap").contains(event.target)) closeTokenPop();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("token-pop").hidden) closeTokenPop();
  });

  for (const button of $("filters").querySelectorAll("button")) {
    button.addEventListener("click", () => setRunFilter(button.dataset.filter));
  }
  $("d-linear-status").addEventListener("change", changeLinearStatus);
  $("d-linear-assignee").addEventListener("change", changeLinearAssignee);
  $("d-linear-refresh").addEventListener("click", () => {
    if (view.detail && view.detail.run) loadLinearStatus(view.detail.run.ticket, true);
  });

  for (const b of document.querySelectorAll("#detail .rd-tabs button")) {
    b.addEventListener("click", () => setRunTab(b.dataset.rtab));
  }
  for (const b of $("comms-filters").querySelectorAll("button")) {
    b.addEventListener("click", () => {
      view.commsPlat = b.dataset.cplat || "all";
      if (view.detail) renderComms(view.detail);
    });
  }
  $("act-tab-events").addEventListener("click", () => setActivityTab("events"));
  $("act-tab-comms").addEventListener("click", () => setActivityTab("comms"));
  $("global-comms-status").addEventListener("change", () => {
    if (view.actTab === "comms") loadGlobalComms();
  });
  $("global-comms-plat").addEventListener("change", () => {
    if (view.actTab === "comms") loadGlobalComms();
  });

  $("tl-toggle-all").addEventListener("click", () => {
    const cards = [...$("d-history-list").querySelectorAll("details.tl-card")];
    const shouldOpen = !cards.every((d) => d.open);
    for (const d of cards) d.open = shouldOpen;
    syncExpandAllLabel();
  });

  $("skip").addEventListener("click", (event) => {
    event.preventDefault();
    $("main").focus();
  });
  $("confirm-ok").addEventListener("click", () => finishConfirm(true));
  $("confirm-cancel").addEventListener("click", () => finishConfirm(false));
  $("confirm-close").addEventListener("click", () => finishConfirm(false));
  $("confirm-dialog").addEventListener("cancel", (event) => {
    event.preventDefault();
    finishConfirm(false);
  });
  bindDialogBackdrop($("confirm-dialog"), () => finishConfirm(false));
  bindDialogBackdrop($("add-repo-dialog"), () => $("add-repo-dialog").close());
  bindDialogBackdrop($("halt-dialog"), () => $("halt-dialog").close());
  bindDialogBackdrop($("start-dialog"), () => $("start-dialog").close());

  $("halt").addEventListener("click", openHalt);
  $("halt-form").addEventListener("submit", submitHalt);
  $("halt-cancel").addEventListener("click", () => $("halt-dialog").close());
  $("halt-x").addEventListener("click", () => $("halt-dialog").close());
  $("resume").addEventListener("click", resumeAll);
  $("banner-resume").addEventListener("click", resumeAll);
  $("open-start").addEventListener("click", openStartDialog);
  $("start-close").addEventListener("click", () => $("start-dialog").close());
  $("start-search").addEventListener("input", searchTyped);
  for (const id of ["start-by-status", "start-by-label", "start-by-estimate"]) $(id).addEventListener("change", applyFilters);
  $("start-list").addEventListener("scroll", closeRepoPop);
  window.addEventListener("resize", closeRepoPop);
  $("sched-open").addEventListener("click", () => {
    showPage("settings");
    setSettingsTab("schedule");
  });
  $("sched-run-now").addEventListener("click", triggerScheduleRunNow);
  $("sc-run-now").addEventListener("click", triggerScheduleRunNow);
  $("sc-reload").addEventListener("click", loadScheduleSettings);
  $("sc-save").addEventListener("click", saveScheduleForm);
  $("sc-interval").addEventListener("change", () => {
    $("sc-interval-custom").hidden = $("sc-interval").value !== "__custom__";
  });
  $("sc-hours-mode").addEventListener("change", () => {
    $("sc-hours-range").hidden = $("sc-hours-mode").value !== "window";
  });

  $("d-resolve").addEventListener("click", resolveSelectedRun);
  $("d-run-status").addEventListener("change", changeManualRunStatus);
  $("d-retry").addEventListener("click", retrySelected);
  $("d-stop").addEventListener("click", stopSelected);
  $("log-filter").addEventListener("input", () => {
    applyLogFilter();
    if (view.actTab === "comms") renderGlobalComms();
  });
  $("hide-halted").addEventListener("change", applyLogFilter);
  $("run-search").addEventListener("input", scheduleSearch);

  $("rules-text").addEventListener("input", updateRulesButtons);
  $("rules-check").addEventListener("click", checkRulebook);
  $("rules-save").addEventListener("click", saveRulebook);
  $("rules-reload").addEventListener("click", async () => {
    if (rulesDirty()) {
      const ok = await askConfirm({ title: "Discard rule book edits?", body: "Your unsaved changes in worker.rules.yml will be lost.", confirmLabel: "Discard & reload", tone: "warn" });
      if (!ok) return;
    }
    loadRulebook(true);
  });

  $("tr-text").addEventListener("input", updateTicketRulesButtons);
  $("tr-check").addEventListener("click", checkTicketRulebook);
  $("tr-save").addEventListener("click", saveTicketRulebook);
  $("tr-reset").addEventListener("click", resetTicketRulebook);
  $("tr-reload").addEventListener("click", async () => {
    if (ticketRulesDirty()) {
      const ok = await askConfirm({ title: "Discard ticket rule edits?", body: "Your unsaved changes for this ticket will be lost.", confirmLabel: "Discard & reload", tone: "warn" });
      if (!ok) return;
    }
    if (view.ticketRulesTicket) loadTicketRules(view.ticketRulesTicket, true);
  });

  $("coding-text").addEventListener("input", updateCodingButtons);
  $("coding-save").addEventListener("click", saveCoding);
  $("coding-scope").addEventListener("change", async () => {
    const next = $("coding-scope").value;
    if (codingDirty()) {
      const ok = await askConfirm({ title: "Discard coding rule edits?", body: "Switch scopes and drop your unsaved markdown changes?", confirmLabel: "Discard & switch", tone: "warn" });
      if (!ok) {
        $("coding-scope").value = view.codingScope;
        return;
      }
    }
    loadCoding(next, true);
  });
  $("coding-reload").addEventListener("click", async () => {
    if (codingDirty()) {
      const ok = await askConfirm({ title: "Discard coding rule edits?", body: "Your unsaved markdown changes will be lost.", confirmLabel: "Discard & reload", tone: "warn" });
      if (!ok) return;
    }
    loadCoding(view.codingScope, true);
  });

  for (const def of Object.values(MODEL_SELECTS)) {
    $(def.select).addEventListener("change", () => {
      const isCustom = $(def.select).value === "__custom__";
      $(def.custom).hidden = !isCustom;
      if (isCustom) $(def.custom).focus();
      updateSettingsButtons();
    });
    $(def.custom).addEventListener("input", updateSettingsButtons);
  }
  for (const id of ["st-engine", "st-effort", "st-bare", "st-orch-enabled", "st-orch-effort", "st-orch-triage-effort", "st-orch-plan-effort", "st-orch-complex-effort", "st-orch-exec-effort", "st-orch-final-review", "st-orch-web-search", "st-max-concurrent", "st-maps-enabled", "st-sup-mode", "st-judge-enabled", "st-review-enabled", "st-cross-enabled", "st-cross-reviewer", "st-cross-model", "st-cross-rounds", "st-stg-enabled", "st-stg-before", "st-stg-after", "st-stg-linear", "st-stg-delay"]) {
    $(id).addEventListener("change", updateSettingsButtons);
    $(id).addEventListener("input", updateSettingsButtons);
  }
  for (const btn of document.querySelectorAll(".chat-mode-btn")) {
    btn.addEventListener("click", () => setChatMode(btn.dataset.cmode));
  }
  $("chat-send").addEventListener("click", () => sendChatMessage());
  $("chat-unlock-btn").addEventListener("click", () => openTokenPop());
  $("chat-follow").addEventListener("click", () => setRunTab("timeline"));
  $("chat-cancel").addEventListener("click", () => view.detail && cancelWaitingChat(view.detail.run.ticket));
  $("chat-input").addEventListener("input", autoResizeChatInput);
  $("chat-input").addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      sendChatMessage();
    }
  });
  $("stg-run-now").addEventListener("click", () => {
    setRunTab("staging");
    sendChatMessage("staging", "");
  });
  $("st-save").addEventListener("click", saveModelSettingsForm);
  $("st-reload").addEventListener("click", async () => {
    if (settingsDirty()) {
      const ok = await askConfirm({ title: "Discard model setting changes?", body: "Your unsaved model selections will be lost.", confirmLabel: "Discard & reload", tone: "warn" });
      if (!ok) return;
    }
    loadModelSettings(true);
  });
  for (const k of OUTBOUND_KEYS) {
    $(`ob-${k}`).addEventListener("change", updateOutboundButtons);
  }
  for (const k of NOTIFY_EVENT_KEYS) {
    $(`ob-ev-${k}`).addEventListener("change", updateOutboundButtons);
  }
  $("ob-save").addEventListener("click", saveOutboundSettingsForm);
  $("ob-reload").addEventListener("click", loadOutboundSettings);

  for (const btn of document.querySelectorAll(".st-tabs button")) {
    btn.addEventListener("click", () => setSettingsTab(btn.dataset.stab));
  }
  $("vault-add-custom").addEventListener("click", () => openSecretDialog(null));
  $("vault-reload").addEventListener("click", loadSecrets);
  $("vault-import-env").addEventListener("click", importEnvSecretsClick);
  $("secret-form").addEventListener("submit", submitSecretForm);
  $("secret-close").addEventListener("click", () => $("secret-dialog").close());
  $("secret-cancel").addEventListener("click", () => $("secret-dialog").close());
  $("secret-toggle-vis").addEventListener("click", () => {
    const input = $("secret-input");
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    $("secret-toggle-vis").textContent = show ? "Hide" : "Show";
  });
  bindDialogBackdrop($("secret-dialog"), () => $("secret-dialog").close());

  $("mcp-reload").addEventListener("click", loadMcpServers);
  $("mcp-add").addEventListener("click", () => openMcpDialog(null));
  $("mcp-transport").addEventListener("change", syncMcpTransportFields);
  $("mcp-add-secret").addEventListener("click", () => addMcpSecretRow());
  $("mcp-form").addEventListener("submit", submitMcpForm);
  $("mcp-close").addEventListener("click", () => $("mcp-dialog").close());
  $("mcp-cancel").addEventListener("click", () => $("mcp-dialog").close());
  bindDialogBackdrop($("mcp-dialog"), () => $("mcp-dialog").close());

  $("skills-reload").addEventListener("click", loadSkills);
  $("skills-add").addEventListener("click", () => openSkillDialog(null));
  $("skill-fetch").addEventListener("click", fetchSkillUrlClick);
  $("skill-form").addEventListener("submit", submitSkillForm);
  $("skill-close").addEventListener("click", () => $("skill-dialog").close());
  $("skill-cancel").addEventListener("click", () => $("skill-dialog").close());
  bindDialogBackdrop($("skill-dialog"), () => $("skill-dialog").close());

  $("repo-attach-search").addEventListener("input", renderRepoAttachList);
  $("repo-attach-form").addEventListener("submit", submitRepoAttachForm);
  $("repo-attach-close").addEventListener("click", () => $("repo-attach-dialog").close());
  $("repo-attach-cancel").addEventListener("click", () => $("repo-attach-dialog").close());
  bindDialogBackdrop($("repo-attach-dialog"), () => $("repo-attach-dialog").close());

  $("shot-lb-close").addEventListener("click", () => $("shot-lightbox").close());
  $("shot-lb-prev").addEventListener("click", () => {
    view.lightboxIdx = Math.max(0, (view.lightboxIdx || 0) - 1);
    renderShotLightbox();
  });
  $("shot-lb-next").addEventListener("click", () => {
    const max = Math.max(0, (view.lightboxShots || []).length - 1);
    view.lightboxIdx = Math.min(max, (view.lightboxIdx || 0) + 1);
    renderShotLightbox();
  });
  bindDialogBackdrop($("shot-lightbox"), () => $("shot-lightbox").close());

  $("arch-reload").addEventListener("click", loadArchitectureList);
  $("arch-analyze").addEventListener("click", triggerAnalyzeRepo);
  bindArchContext();
  bindMyTickets();
  bindAddRepo();
  $("arch-zoom-fit").addEventListener("click", () => setArchZoom(null));
  $("arch-zoom-100").addEventListener("click", () => setArchZoom(1));
  $("arch-zoom-in").addEventListener("click", () => setArchZoom(Math.min(2.2, Number(((view.archZoom || 1) + 0.2).toFixed(2)))));
  $("arch-zoom-out").addEventListener("click", () => setArchZoom(Math.max(0.6, Number(((view.archZoom || 1) - 0.2).toFixed(2)))));
  for (const btn of document.querySelectorAll(".arch-tabs button")) {
    btn.addEventListener("click", () => setArchTab(btn.dataset.atab));
  }
  for (const btn of $("arch-sug-filters").querySelectorAll("button")) {
    btn.addEventListener("click", () => {
      view.archSugFilter = btn.dataset.sfilter;
      for (const b of $("arch-sug-filters").querySelectorAll("button")) b.classList.toggle("on", b === btn);
      if (view.archDetail && view.archDetail.architecture) renderArchSuggestions(view.archDetail.architecture);
    });
  }
}

function pollSelected() {
  const run = view.state && view.state.runs.find((r) => r.id === view.selectedRun);
  const chatBusy = Boolean(view.detail && view.detail.chat && view.detail.chat.busy);
  const stgRunning = Boolean(view.detail && (view.detail.stagingChecks || []).some((c) => c.status === "running"));
  if ((run && run.status === "running") || chatBusy || stgRunning) loadDetail();
}

function currentTheme() {
  try {
    const saved = localStorage.getItem("foreman_theme");
    if (saved === "light" || saved === "dark") return saved;
  } catch { /* ignore */ }
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme(mode, persist) {
  const next = mode === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  const icon = $("theme-icon");
  const btn = $("theme-toggle");
  if (icon) icon.textContent = next === "dark" ? "☀" : "☾";
  if (btn) {
    btn.title = next === "dark" ? "Switch to Warm Studio (light)" : "Switch to Obsidian Forge (dark)";
    btn.setAttribute("aria-label", btn.title);
  }
  if (persist) {
    try { localStorage.setItem("foreman_theme", next); } catch { /* ignore */ }
  }
}

function takeOpenCode() {
  if (!location.hash.startsWith("#open=")) return null;
  const code = location.hash.slice("#open=".length);
  history.replaceState(null, "", location.pathname + location.search);
  return code;
}

async function openWithCode(code) {
  try {
    const res = await fetch("/api/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
    await unlock(data.token);
  } catch (err) {
    notice(`Could not unlock with this link: ${err.message}. To unlock by hand, press Unlock and paste your token.`, true);
  }
}

function onHashChange() {
  const code = takeOpenCode();
  if (code === null) return followHash();
  showPage(view.page);
  return openWithCode(code);
}

function start() {
  const openCode = takeOpenCode();
  applyTheme(currentTheme(), false);
  const themeBtn = $("theme-toggle");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const active = document.documentElement.dataset.theme === "light" ? "light" : "dark";
      applyTheme(active === "dark" ? "light" : "dark", true);
    });
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = (document.activeElement && document.activeElement.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || (document.activeElement && document.activeElement.isContentEditable)) return;
    const search = $("run-search");
    if (!search || search.offsetParent === null) return;
    event.preventDefault();
    event.stopPropagation();
    requestAnimationFrame(() => {
      search.focus();
      search.select();
    });
  }, true);
  bindEvents();
  bindToday();
  bindSetup();
  if (!followHash()) showPage("today");
  window.addEventListener("hashchange", onHashChange);
  refresh().then(() => revealNavButton($(`nav-${view.page}`)));
  loadSetup();
  if (openCode !== null) openWithCode(openCode);
  loadEvents();
  connect();
  setInterval(poll, 3000);
  setInterval(pollSelected, 5000);
}

start();
