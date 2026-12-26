const ARCH_BACKGROUND_FILE = "context.md";
const ARCH_POLL_MS = 5000;
const ARCH_USED_TEXT = { all: "Used", part: "Partly used", none: "Not used" };

const archCtx = { allRepos: false, busy: false, timer: null };

function archSelectedItem() {
  const repos = (view.archList && view.archList.repos) || [];
  return repos.find((r) => r.name === view.archSelected) || null;
}

function archContext() {
  return (view.archDetail && view.archDetail.context) || null;
}

function sizeText(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.round(bytes / 1024)} KB`;
}

function sourceName(name) {
  return String(name).replace(/^\d+-/, "");
}

function contextStatusPill(file) {
  if (file.usedIn) return el("span", "pill ok", `Checked in v${file.usedIn}`);
  return el("span", "pill warn", "Waiting");
}

function contextFileRow(file) {
  const row = el("li", "ctx-file");
  const main = el("div", "ctx-file-main");
  main.append(el("span", "ctx-file-name", file.name), el("span", "calm", `${sizeText(file.bytes)}, added ${ago(file.addedAt)}`));
  const side = el("div", "ctx-file-side");
  if (!file.repo) side.append(el("span", "pill", "All repos"));
  const remove = el("button", "ghost small", "Remove");
  remove.type = "button";
  remove.disabled = !canAct();
  remove.setAttribute("aria-label", `Remove ${file.name}`);
  remove.addEventListener("click", () => removeContextFile(file));
  side.append(contextStatusPill(file), remove);
  row.append(main, side);
  return row;
}

function contextFootText(ctx, item) {
  if (item && item.queued) return "Queued. Two repos are mapped at a time.";
  if (item && item.analyzing) return "Checking the files against the code. This page updates when it finishes.";
  if (item && item.error) return `Last run failed: ${item.error}`;
  if (!ctx || ctx.files.length === 0) return "No files attached yet.";
  const total = ctx.files.reduce((sum, f) => sum + f.bytes, 0);
  const cap = view.archList && view.archList.costCapUsd;
  const cost = cap ? ` Each repo costs up to $${cap.toFixed(2)}.` : "";
  return `${many(ctx.files.length, "file")}, ${sizeText(total)} of ${sizeText(ctx.maxTotalBytes)}.${cost}`;
}

function reposWaitingForContext() {
  const repos = (view.archList && view.archList.repos) || [];
  return repos.filter((r) => r.summary && r.contextWaiting > 0 && !r.analyzing);
}

function renderArchContextActions() {
  const ctx = archContext();
  const item = archSelectedItem();
  const allowed = canAct() && Boolean(view.archList && view.archList.canAnalyze);
  const run = $("arch-ctx-run");
  run.textContent = `Check and map ${view.archSelected || "repo"}`;
  run.disabled = !allowed || !item || item.analyzing || !ctx || ctx.files.length === 0;
  run.title = archAnalyzeTitle();
  const waiting = reposWaitingForContext();
  const runAll = $("arch-ctx-run-all");
  runAll.hidden = waiting.length < 2;
  runAll.disabled = !allowed;
  runAll.textContent = `Map all ${waiting.length} waiting repos`;
  runAll.title = waiting.map((r) => r.name).join(", ");
  $("arch-ctx-foot-text").textContent = contextFootText(ctx, item);
  $("arch-ctx-foot-text").classList.toggle("bad-text", Boolean(item && item.error && !item.analyzing));
}

function renderContextDrop(ctx) {
  const drop = $("arch-ctx-drop");
  drop.disabled = !canAct() || archCtx.busy || !view.archSelected;
  $("arch-ctx-one").textContent = view.archSelected || "This repo";
  for (const [id, on] of [["arch-ctx-one", !archCtx.allRepos], ["arch-ctx-all", archCtx.allRepos]]) {
    $(id).classList.toggle("on", on);
    $(id).setAttribute("aria-pressed", String(on));
  }
  $("arch-ctx-drop-title").textContent = archCtx.busy ? "Adding files..." : "Choose files or drop them here";
  const target = archCtx.allRepos ? "every repo" : view.archSelected || "this repo";
  const help = `Text files such as .md, .txt, .json or .sql, up to ${sizeText(ctx.maxFileBytes)} each, for ${target}. No personal data or secrets.`;
  $("arch-ctx-drop-help").textContent = canAct() ? help : "Unlock dashboard controls to attach files.";
}

function cleanupItem(title, lines) {
  const li = el("li", "ctx-item");
  li.append(el("strong", null, title), ...lines.filter(Boolean).map((line) => el("span", null, line)));
  return li;
}

function cleanupGroup(title, tone, items) {
  const group = el("details", `ctx-group ${tone}`);
  group.open = items.length > 0 && items.length <= 8;
  const head = el("summary");
  head.append(el("span", null, title), el("span", "tab-n", String(items.length)));
  const list = el("ul");
  list.append(...items);
  group.append(head, items.length > 0 ? list : el("p", "calm", "None found."));
  return group;
}

function renderCleanup(cleanup) {
  $("arch-cleanup").hidden = !cleanup;
  if (!cleanup) return;
  $("arch-cleanup-when").textContent = `Map v${cleanup.version}, ${ago(cleanup.createdAt)}. Written by the mapping agent.`;
  const from = (source) => (source ? `From ${sourceName(source)}` : "");
  $("arch-cleanup-groups").replaceChildren(
    cleanupGroup("Wrong or out of date", "bad", cleanup.conflicts.map((c) => cleanupItem(c.claim, [`Code says: ${c.correct}`, c.evidence, from(c.source)]))),
    cleanupGroup("Duplicates merged", "ok", cleanup.duplicates.map((d) => cleanupItem(d.topic, [d.kept && `Kept in: ${d.kept}`, d.sources.length > 0 && `Found in ${d.sources.map(sourceName).join(", ")}`]))),
    cleanupGroup("Could not be checked", "warn", cleanup.unverified.map((u) => cleanupItem(u.claim, [u.reason, from(u.source)]))),
    cleanupGroup("Files read", "", cleanup.files.map((f) => cleanupItem(`${sourceName(f.name)}: ${ARCH_USED_TEXT[f.used]}`, [f.summary]))),
  );
}

function renderBackground() {
  const arch = view.archDetail && view.archDetail.architecture;
  const text = arch && arch.areas && arch.areas[ARCH_BACKGROUND_FILE];
  $("arch-background").hidden = !text;
  if (text) renderMarkdownInto($("arch-background-md"), text);
}

function renderArchContext() {
  const ctx = archContext();
  if (!ctx) return;
  $("arch-ctx-count").textContent = ctx.waiting ? String(ctx.waiting) : "";
  renderContextDrop(ctx);
  $("arch-ctx-list").replaceChildren(...ctx.files.map(contextFileRow));
  renderArchContextActions();
  renderCleanup(ctx.cleanup);
  renderBackground();
}

async function readTextFile(file) {
  const limit = archContext().maxFileBytes;
  if (file.size > limit) throw new Error(`${file.name} is over ${sizeText(limit)}. Split it into smaller files`);
  return file.text();
}

async function uploadContextFiles(files) {
  if (files.length === 0 || archCtx.busy || !canAct()) return;
  const repo = archCtx.allRepos ? null : view.archSelected;
  const added = [];
  const refused = [];
  archCtx.busy = true;
  renderContextDrop(archContext());
  for (const file of files) {
    try {
      const saved = await post("/api/architecture-context", { repo, name: file.name, content: await readTextFile(file) });
      added.push(saved.replaced ? `${saved.file.name} (replaced the older copy)` : saved.file.name);
    } catch (err) {
      refused.push(`Not added: ${err.message}`);
    }
  }
  archCtx.busy = false;
  const title = `${many(added.length, "file")} added${refused.length > 0 ? `, ${refused.length} refused` : ""}`;
  showResult("arch-ctx-result", { kind: refused.length > 0 ? "bad" : "good", title, lines: [...added, ...refused] });
  await loadArchitectureList();
}

async function removeContextFile(file) {
  const kept = file.usedIn ? " Facts already merged into the map stay there." : "";
  if (!window.confirm(`Remove ${file.name}?${kept}`)) return;
  try {
    await post(`/api/architecture-context/${file.id}/delete`, {});
    showResult("arch-ctx-result", null);
    notice(`Removed ${file.name}`);
  } catch (err) {
    showResult("arch-ctx-result", { kind: "bad", title: "Could not remove the file", lines: [err.message] });
  }
  await loadArchitectureList();
}

async function mapWaitingRepos() {
  const names = reposWaitingForContext().map((r) => r.name);
  const cap = view.archList.costCapUsd;
  if (!window.confirm(`Map ${names.length} repos (${names.join(", ")})? This can cost up to $${(cap * names.length).toFixed(2)}.`)) return;
  const failed = [];
  for (const name of names) {
    await post(`/api/architecture/${encodeURIComponent(name)}/analyze`, {}).catch((err) => failed.push(`${name}: ${err.message}`));
  }
  const kind = failed.length > 0 ? "bad" : "good";
  showResult("arch-ctx-result", { kind, title: `Started ${many(names.length - failed.length, "mapping job")}, two at a time.`, lines: failed });
  await loadArchitectureList();
}

function watchArchJobs() {
  clearTimeout(archCtx.timer);
  const repos = (view.archList && view.archList.repos) || [];
  if (repos.some((r) => r.analyzing)) archCtx.timer = setTimeout(pollArchJobs, ARCH_POLL_MS);
}

async function pollArchJobs() {
  if (view.page !== "architecture") return;
  const before = archSelectedItem();
  try {
    view.archList = await getJson("/api/architecture");
    renderArchitectureRepos();
    const after = archSelectedItem();
    if (before && before.analyzing && after && !after.analyzing) {
      showResult("arch-result", null);
      await selectArchitectureRepo(after.name);
    }
  } catch {
    notice("Could not refresh the mapping status. Trying again.");
  }
  watchArchJobs();
}

function setContextScope(allRepos) {
  archCtx.allRepos = allRepos;
  if (archContext()) renderContextDrop(archContext());
}

function bindArchContext() {
  const drop = $("arch-ctx-drop");
  const input = $("arch-ctx-input");
  drop.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    const files = [...input.files];
    input.value = "";
    uploadContextFiles(files);
  });
  const pane = $("arch-pane-context");
  pane.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.toggle("over", !drop.disabled);
  });
  pane.addEventListener("dragleave", (event) => {
    if (!pane.contains(event.relatedTarget)) drop.classList.remove("over");
  });
  pane.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    if (!drop.disabled) uploadContextFiles([...event.dataTransfer.files]);
  });
  $("arch-ctx-one").addEventListener("click", () => setContextScope(false));
  $("arch-ctx-all").addEventListener("click", () => setContextScope(true));
  $("arch-ctx-run").addEventListener("click", triggerAnalyzeRepo);
  $("arch-ctx-run-all").addEventListener("click", mapWaitingRepos);
}
