const SETUP_EVERY_MS = 15000;
const SETUP_PATHS = /^\/api\/(settings\/|rules$|architecture-repos$)/;
const LOCKED_TITLE = "Unlock with the dashboard token first";

const onboarding = {
  status: null,
  loaded: false,
  askedAt: 0,
  asked: 0,
  checking: false,
  confirming: false,
  checkError: "",
};

function setupUnfinished() {
  return Boolean(onboarding.status && !onboarding.status.finished);
}

function setupNeedsKeys() {
  return Boolean(onboarding.status?.steps.some((s) => s.id === "keys" && !s.done));
}

function changesSetup(path) {
  return SETUP_PATHS.test(path);
}

async function loadSetup() {
  const asked = ++onboarding.asked;
  onboarding.askedAt = Date.now();
  try {
    const status = await getJson("/api/setup");
    if (asked === onboarding.asked) applySetup(status);
  } catch {
    return;
  }
}

function pollSetup() {
  if (onboarding.loaded && !setupUnfinished()) return;
  if (Date.now() - onboarding.askedAt >= SETUP_EVERY_MS) loadSetup();
}

function applySetup(status) {
  onboarding.status = status;
  onboarding.loaded = true;
  redrawSetup();
}

function useSetup(status) {
  onboarding.asked += 1;
  applySetup(status);
}

function redrawSetup() {
  if (!view.state) return;
  renderDuty(view.state);
  renderProblem(view.state);
  renderToday(view.state);
}

function setupCardMode(state) {
  if (!onboarding.status) return "";
  if (!onboarding.status.finished) return "setup";
  return state.runs.length === 0 ? "ready" : "";
}

function renderSetupCard(state) {
  const mode = setupCardMode(state);
  $("td-setup").hidden = !mode;
  if (!mode) return;
  renderSetupHead(mode);
  renderSetupCheckButton();
  renderSetupChecks();
  renderSetupBody(mode, state);
}

function renderSetupHead(mode) {
  $("td-setup-title").textContent = mode === "setup" ? "Get started" : "Ready for your first ticket";
  const { steps } = onboarding.status;
  const done = steps.filter((s) => s.done).length;
  $("td-setup-progress").textContent = mode === "setup" ? `${done} of ${steps.length} done` : "";
}

function renderSetupBody(mode, state) {
  const { steps, pick, autoPick, runsInDocker } = onboarding.status;
  const key = [mode, steps, pick, autoPick, runsInDocker, canAct(), state.controlsEnabled, state.canStart, state.control.halted];
  if (!changed("setup-body", key)) return;
  keepSetupFocus($("td-setup"), () => {
    const content = mode === "setup" ? setupSteps() : readyContent(state);
    $("td-setup-body").replaceChildren(...unlockRow(state), ...content);
    $("td-setup-start").replaceChildren(...(mode === "ready" ? readyActions(state) : []));
  });
}

function keepSetupFocus(box, draw) {
  const key = box.contains(document.activeElement) ? document.activeElement.dataset.key : "";
  draw();
  if (!key) return;
  const next = box.querySelector(`[data-key="${key}"]:not(:disabled)`);
  (next || $("td-setup-title")).focus();
}

function setupButton(key, text, className, onClick) {
  const b = button(text, className, onClick);
  b.dataset.key = key;
  return b;
}

function lockable(b) {
  b.disabled = !canAct();
  if (b.disabled) b.title = LOCKED_TITLE;
  return b;
}

function setupRow(...children) {
  const row = el("div", "td-actions");
  row.append(...children);
  return row;
}

function unlockRow(state) {
  if (canAct() || !state.controlsEnabled) return [];
  const unlockButton = setupButton("unlock", "Unlock", "primary small", (event) => {
    event.stopPropagation();
    openTokenPop();
  });
  return [setupRow(unlockButton)];
}

function setupSteps() {
  const { steps } = onboarding.status;
  const firstOpen = steps.find((s) => !s.done);
  const list = el("ol", "td-steps");
  list.append(...steps.map((step, i) => setupStepItem(step, i + 1, step === firstOpen)));
  return [list];
}

function setupStepItem(step, number, expanded) {
  const item = el("li", step.done ? "td-step done" : "td-step");
  const mark = el("span", "td-step-mark", step.done ? "✓" : String(number));
  mark.setAttribute("aria-hidden", "true");
  const title = el("h3", "", step.title);
  title.prepend(el("span", "sr-only", step.done ? "Done: " : "To do: "));
  const main = el("div", "td-step-main");
  main.append(title, el("p", step.done ? "calm" : "", step.detail));
  if (expanded) main.append(...stepAction(step.id));
  item.append(mark, main);
  return item;
}

function stepAction(id) {
  if (id === "keys") return keysAction();
  if (id === "repos") return reposAction();
  return rulesAction();
}

function keysAction() {
  const add = setupButton("keys", "Add keys", "primary small", () => {
    showPage("settings");
    setSettingsTab("keys");
  });
  return [setupRow(add)];
}

function reposAction() {
  if (onboarding.status.runsInDocker) return [commandRow("docker compose run --rm setup"), dockerRestartLine()];
  return [commandRow("npm run setup"), el("p", "", "Run it in the Foreman folder, then restart Foreman.")];
}

function commandRow(command) {
  const copy = setupButton("copy", "Copy", "ghost small", () => copyCommand(command));
  copy.setAttribute("aria-label", `Copy ${command}`);
  return setupRow(el("code", "td-command", command), copy);
}

function dockerRestartLine() {
  const line = el("p", "", "Run it in the Foreman folder, then run ");
  line.append(el("code", "td-command", "docker compose up -d --force-recreate"));
  return line;
}

async function copyCommand(text) {
  try {
    await navigator.clipboard.writeText(text);
    notice("Copied.");
  } catch {
    notice(`Could not copy. Type ${text} in your terminal.`);
  }
}

function rulesAction() {
  const change = setupButton("rules", "Change rules", "ghost small", () => showPage("rules"));
  const manual = setupButton("confirm-manual", "Confirm, I start each ticket", "primary small", () => confirmRules(false));
  const auto = setupButton("confirm-auto", "Confirm, start tickets by itself", "small", () => confirmRules(true));
  return [
    el("p", "", pickSentence(onboarding.status.pick)),
    setupRow(change),
    setupRow(lockable(manual), lockable(auto)),
    el("p", "calm", "Starting by itself spends money without asking first, inside the daily limits."),
  ];
}

function assigneeText(assignee) {
  if (assignee === "me") return "assigned to you";
  if (assignee === null) return "assigned to anyone";
  return `assigned to ${assignee}`;
}

function labelNames(labels) {
  const word = labels.length === 1 ? "label" : "labels";
  return `the ${word} ${labels.join(" and ")}`;
}

function statusText(statuses) {
  return statuses.length > 0 ? `in ${statuses.join(" or ")}` : "in any status";
}

function pickSentence(pick) {
  const labels = pick.requiredLabels.length > 0 ? `with ${labelNames(pick.requiredLabels)}` : "with any label";
  return `Foreman will take tickets in team ${pick.team}, ${statusText(pick.statuses)}, ${assigneeText(pick.assignee)}, ${labels}.`;
}

function handOverSteps(pick, autoPick) {
  const steps = [];
  if (autoPick && pick.requiredLabels.length > 0) steps.push(`add ${labelNames(pick.requiredLabels)}`);
  if (pick.statuses.length > 0) steps.push(`move it to ${pick.statuses.join(" or ")}`);
  if (pick.assignee === "me") steps.push("assign it to yourself");
  else if (pick.assignee !== null) steps.push(`assign it to ${pick.assignee}`);
  return steps;
}

function ticketNeeds(pick) {
  const needs = [];
  if (pick.requireDescription) needs.push("a description");
  if (pick.maxEstimate !== null && pick.allowNoEstimate) needs.push(`an estimate of ${pick.maxEstimate} or less, or none`);
  else if (pick.maxEstimate !== null) needs.push(`an estimate of ${pick.maxEstimate} or less`);
  else if (!pick.allowNoEstimate) needs.push("an estimate");
  return needs.length > 0 ? ` It needs ${needs.join(" and ")}.` : "";
}

function inOrder(steps) {
  if (steps.length < 2) return steps.join("");
  return `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}`;
}

function handOverSentence(pick, autoPick) {
  const steps = handOverSteps(pick, autoPick);
  const needs = autoPick ? ticketNeeds(pick) : "";
  if (steps.length === 0) return `Any ticket in team ${pick.team} can be handed to Foreman.${needs}`;
  return `To hand Foreman a ticket in team ${pick.team}, ${inOrder(steps)}.${needs}`;
}

function nextMoveSentence(state) {
  if (onboarding.status.autoPick) return "Foreman starts it on its next pass.";
  if (state.canStart) return "Then press Start run.";
  return "";
}

function readyContent(state) {
  const { pick, autoPick } = onboarding.status;
  const text = `${handOverSentence(pick, autoPick)} ${nextMoveSentence(state)}`.trim();
  return [el("p", "", text)];
}

function readyActions(state) {
  return state.canStart ? [readyStartButton(state)] : [];
}

function readyStartButton(state) {
  const startButton = lockable(setupButton("start", "Start run", "primary small", openStartDialog));
  if (canAct() && state.control.halted) {
    startButton.disabled = true;
    startButton.title = "Resume Foreman before starting a run";
  }
  return startButton;
}

async function confirmRules(autoPick) {
  if (onboarding.confirming) return;
  onboarding.confirming = true;
  try {
    useSetup(await post("/api/setup/confirm", { autoPick }));
    notice("Pick rules confirmed.");
    refresh();
  } catch (err) {
    notice(`Could not confirm the rules: ${err.message}`, true);
  }
  onboarding.confirming = false;
}

function renderSetupCheckButton() {
  const check = $("td-setup-check");
  check.disabled = onboarding.checking || !canAct();
  check.textContent = onboarding.checking ? "Checking..." : "Check my setup";
  check.title = canAct() ? "" : LOCKED_TITLE;
}

async function runSetupCheck() {
  if (onboarding.checking) return;
  const check = $("td-setup-check");
  const hadFocus = document.activeElement === check;
  onboarding.checking = true;
  onboarding.checkError = "";
  redrawSetup();
  try {
    const status = await post("/api/setup/check", {});
    onboarding.checking = false;
    useSetup(status);
  } catch (err) {
    onboarding.checking = false;
    onboarding.checkError = `Could not check the setup: ${err.message}`;
    redrawSetup();
  }
  if (hadFocus) check.focus();
}

function renderSetupChecks() {
  const report = onboarding.status.checks;
  if (!changed("setup-checks", [report, onboarding.checking, onboarding.checkError])) return;
  $("td-setup-result").replaceChildren(...checkContent(report));
}

function checkContent(report) {
  if (onboarding.checking) return [el("p", "calm", "Checking...")];
  const error = onboarding.checkError ? [el("p", "td-check-name bad", onboarding.checkError)] : [];
  if (!report) return error;
  return [...error, ...reportContent(report)];
}

function checkKind(check) {
  if (!check.ok) return "failed";
  return check.fix ? "note" : "passed";
}

function reportContent(report) {
  const failed = report.results.filter((c) => checkKind(c) === "failed");
  const notes = report.results.filter((c) => checkKind(c) === "note");
  const passed = report.results.filter((c) => checkKind(c) === "passed");
  const content = [el("p", "calm", `${checkSummary(failed, notes)} Checked ${dateTime(report.at)}.`)];
  const shown = [...failed, ...notes];
  if (shown.length > 0) content.push(checkList(shown));
  if (passed.length > 0) content.push(passedChecks(passed));
  return content;
}

function checkSummary(failed, notes) {
  if (failed.length > 0) return `${many(failed.length, "check")} failed.`;
  if (notes.length > 0) return `No check failed, ${many(notes.length, "note")}.`;
  return "All checks passed.";
}

function passedChecks(passed) {
  const details = el("details");
  details.append(el("summary", "", `${many(passed.length, "check")} passed`), checkList(passed));
  return details;
}

function checkList(checks) {
  const list = el("ul", "td-checks");
  list.append(...checks.map(checkItem));
  return list;
}

function fixLine(fix) {
  const line = el("p", "calm", "How to fix: ");
  const parts = fix.split(/(https:\/\/[^\s,]*[^\s,.])/);
  line.append(...parts.map((part) => (part.startsWith("https://") ? webLink("", part, part) : part)));
  return line;
}

function checkItem(check) {
  const looks = {
    failed: { label: "Failed", className: "td-check-name bad" },
    note: { label: "Note", className: "td-check-name note" },
    passed: { label: "Passed", className: "td-check-name" },
  };
  const { label, className } = looks[checkKind(check)];
  const item = el("li");
  item.append(el("p", className, `${label}: ${check.name}`), el("p", "", check.detail));
  if (check.fix) item.append(fixLine(check.fix));
  return item;
}

function bindSetup() {
  $("td-setup-check").addEventListener("click", runSetupCheck);
}
