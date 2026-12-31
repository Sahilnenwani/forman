const ASK_WAYS = [
  ["answer", "Answer it"],
  ["assign", "Assign to someone"],
  ["takeup", "Foreman takes it up"],
];
const askWays = new Map();
const askLists = { people: null, repos: null };

function repoMove(q) {
  return q.service && q.service.move;
}

function firstWay(q) {
  if (!q.service) return "answer";
  return repoMove(q) && repoMove(q).yours ? "takeup" : "assign";
}

function askWay(q) {
  if (!askWays.has(q.id)) {
    askWays.set(q.id, { mode: firstWay(q), person: "", comment: q.handOverComment || "", repo: "", note: "", error: "" });
  }
  return askWays.get(q.id);
}

function canRedirect() {
  return Boolean(view.state && view.state.canRedirectQuestions);
}

function waysFor(q) {
  return ASK_WAYS.filter(([mode]) => mode !== "takeup" || q.service || q.kind === "approval");
}

function loadAskList(name, load) {
  askLists[name] ??= load().then(
    (list) => {
      if (list.length === 0) askLists[name] = null;
      return list;
    },
    (err) => {
      askLists[name] = null;
      throw err;
    },
  );
  return askLists[name];
}

function askPeople() {
  return loadAskList("people", async () => (await getJson("/api/questions/people")).people);
}

function askRepos() {
  return loadAskList("repos", async () => (await getJson("/api/repos?all=1")).repos);
}

function lastPart(name) {
  return String(name || "").trim().split("/").pop().toLowerCase();
}

function runRepoNames(q) {
  const detail = view.detail && view.detail.run;
  const runs = [detail, ...((view.state && view.state.runs) || [])].filter(Boolean);
  const run = runs.find((r) => r.ticket === q.ticket && r.repo);
  return run ? repoList(run.repo).map(lastPart) : [];
}

function reposToAdd(q, repos) {
  const already = repoMove(q) ? [] : runRepoNames(q);
  return repos.filter((r) => !r.readOnly && !r.excluded && !already.includes(lastPart(r.github)));
}

function askField(label, control) {
  const field = el("label", "ask-field");
  field.append(el("span", "", label), control);
  return field;
}

function askTextarea(way, name, rows, maxLength) {
  const box = el("textarea");
  box.rows = rows;
  box.maxLength = maxLength;
  box.value = way[name];
  box.disabled = !canAct();
  box.addEventListener("input", () => {
    way[name] = box.value;
    box.dispatchEvent(new CustomEvent("way", { bubbles: true }));
  });
  return box;
}

function askOption(value, text) {
  const option = el("option", "", text);
  option.value = value;
  return option;
}

function askSelect(way, name, emptyText, load) {
  const select = el("select");
  select.disabled = true;
  select.append(askOption("", "Loading..."));
  select.addEventListener("change", () => {
    way[name] = select.value;
    select.dispatchEvent(new CustomEvent("way", { bubbles: true }));
  });
  load().then(
    (choices) => {
      select.replaceChildren(askOption("", choices.length > 0 ? emptyText : "The list is empty, open this choice again to retry"), ...choices.map(([value, text]) => askOption(value, text)));
      select.value = choices.some(([value]) => value === way[name]) ? way[name] : "";
      way[name] = select.value;
      select.disabled = !canAct() || choices.length === 0;
      select.dispatchEvent(new CustomEvent("way", { bubbles: true }));
    },
    (err) => {
      select.replaceChildren(askOption("", "Could not load the list"));
      showWayError(select, way, `${err.message}. Open this choice again to retry.`);
    },
  );
  return select;
}

function showWayError(node, way, message) {
  way.error = message;
  const line = node.closest(".ask-way")?.querySelector(".ask-error");
  if (!line) return;
  line.textContent = message;
  line.hidden = !message;
}

function askErrorLine(way) {
  const line = el("p", "ask-error", way.error);
  line.setAttribute("role", "alert");
  line.hidden = !way.error;
  return line;
}

function askSend(panel, labelOf, isReady, send) {
  const go = button("", "send small", async () => {
    go.disabled = true;
    go.textContent = "Working...";
    await send(go);
    if (go.isConnected) update();
  });
  const update = () => {
    go.textContent = labelOf();
    go.disabled = !canAct() || !isReady();
  };
  panel.addEventListener("way", update);
  update();
  return go;
}

function askFoot(text, go) {
  const foot = el("div", "ask-foot");
  foot.append(el("span", "calm", canAct() ? text : askHint()), go);
  return foot;
}

function selectedText(panel) {
  const select = panel.querySelector("select");
  return select && select.value ? select.selectedOptions[0].textContent : "";
}

function askSettled(q, message, keep) {
  askWays.delete(q.id);
  view.drafts.delete(q.id);
  notice(message, keep);
  view.asksKey = "";
  refresh();
  loadDetail();
}

async function sendHandOver(q, way, node) {
  showWayError(node, way, "");
  try {
    const res = await post(`/api/questions/${encodeURIComponent(q.id)}/handover`, { assigneeId: way.person, comment: way.comment.trim() });
    askSettled(q, `${q.ticket} is now with ${res.assignee}, and your comment is on Linear. Foreman leaves it alone.`);
  } catch (err) {
    showWayError(node, way, err.message);
  }
}

async function sendTakeUp(q, way, node) {
  showWayError(node, way, "");
  try {
    const res = await post(`/api/questions/${encodeURIComponent(q.id)}/takeup`, { repo: way.repo, note: way.note.trim() });
    const lead = repoMove(q) ? `${q.ticket} moved to ${res.repo}` : `Added ${res.repo} to ${q.ticket}`;
    askSettled(q, continuedNotice(lead, res), Boolean(res.resumeError));
  } catch (err) {
    showWayError(node, way, err.message);
  }
}

function assignPanel(q, way) {
  const panel = el("div", "ask-way");
  const people = askSelect(way, "person", "Pick a person", async () => (await askPeople()).map((p) => [p.id, p.name]));
  panel.append(
    askField("Who should take it", people),
    askField("Comment for them on Linear, drafted by Foreman (edit it freely)", askTextarea(way, "comment", 7, 4000)),
    askErrorLine(way),
  );
  const label = () => (selectedText(panel) ? `Assign to ${selectedText(panel)}` : "Assign");
  const go = askSend(panel, label, () => Boolean(way.person && way.comment.trim()), (node) => sendHandOver(q, way, node));
  panel.append(askFoot("Assigns the ticket and posts the comment right away. Foreman stops working on it.", go));
  return panel;
}

function preselectRepo(q, way, repos) {
  if (way.repo || !q.service || !q.service.repo) return;
  const wanted = q.service.repo.toLowerCase();
  const match = repos.find((r) => r.github.toLowerCase() === wanted || r.name.toLowerCase() === lastPart(wanted));
  if (match) way.repo = match.github;
}

async function repoOptions(q, way) {
  const repos = reposToAdd(q, await askRepos());
  preselectRepo(q, way, repos);
  return repos.map((r) => [r.github, r.name]);
}

function takeUpTexts(q) {
  if (repoMove(q)) {
    return {
      label: "Repo to work in",
      send: (repo) => `Continue in ${repo || "this repo"}`,
      foot: "Foreman moves this run there, makes the change and opens the PR in that repo.",
    };
  }
  return {
    label: q.service ? `Repo for ${q.service.name}` : "Repo to add to this run",
    send: (repo) => `Add ${repo || "repo"} and continue`,
    foot: "Foreman adds this repo to the run, makes the change there too, and opens a PR in each repo.",
  };
}

function takeUpPanel(q, way) {
  const panel = el("div", "ask-way");
  const texts = takeUpTexts(q);
  panel.append(
    askField(texts.label, askSelect(way, "repo", "Pick a repo", () => repoOptions(q, way))),
    askField("Anything Foreman should know (optional)", askTextarea(way, "note", 3, 1500)),
    askErrorLine(way),
  );
  const text = () => texts.send(selectedText(panel));
  const go = askSend(panel, text, () => Boolean(way.repo), (node) => sendTakeUp(q, way, node));
  panel.append(askFoot(texts.foot, go));
  return panel;
}

function askWayPanel(q, way) {
  if (way.mode === "assign") return assignPanel(q, way);
  if (way.mode === "takeup") return takeUpPanel(q, way);
  return answerPanel(q);
}

function askWaySwitch(q, way, body) {
  const bar = el("div", "ask-ways");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "How to move this ticket on");
  const buttons = waysFor(q).map(([mode, label]) => {
    const pick = button(label, "", () => {
      way.mode = mode;
      way.error = "";
      mark();
      body.replaceChildren(askWayPanel(q, way));
    });
    pick.dataset.mode = mode;
    return pick;
  });
  const mark = () => {
    for (const b of buttons) {
      b.classList.toggle("on", b.dataset.mode === way.mode);
      b.setAttribute("aria-pressed", String(b.dataset.mode === way.mode));
    }
  };
  mark();
  bar.append(...buttons);
  return bar;
}

function askWayNodes(q) {
  if (!canRedirect()) return [answerPanel(q)];
  const way = askWay(q);
  const body = el("div", "ask-way-body");
  body.append(askWayPanel(q, way));
  const needs = q.service && !repoMove(q) ? [el("p", "ask-needs", `This needs a change in ${q.service.name}${q.service.repo ? ` (${q.service.repo})` : ""}.`)] : [];
  return [...needs, askWaySwitch(q, way, body), body];
}
