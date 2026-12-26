const addRepoState = { choices: [], busy: false };

function buildAddRepoPill() {
  const button = el("button", "arch-repo-pill arch-add-repo", "+ Add repo");
  button.type = "button";
  button.disabled = !canAct();
  button.title = canAct() ? "" : "Unlock dashboard controls to add a repo";
  button.addEventListener("click", openAddRepo);
  return button;
}

function showAddRepoError(message) {
  $("add-repo-err").textContent = message;
  $("add-repo-err").hidden = !message;
}

function addRepoRow(repo) {
  const row = el("div", "repo-attach-item add-repo-row");
  const meta = el("span", "repo-attach-meta");
  const top = el("span", "repo-attach-top");
  top.append(el("span", "repo-attach-name", repo.name), el("span", "repo-attach-slug", repo.github));
  if (repo.readOnly) top.append(el("span", "pill", "Read-only"));
  if (repo.excluded) top.append(el("span", "pill", "Excluded in config"));
  meta.append(top);
  if (repo.description) meta.append(el("span", "repo-attach-desc", repo.description));
  const add = el("button", "ghost small", "Add");
  add.type = "button";
  add.disabled = addRepoState.busy || Boolean(repo.excluded);
  add.setAttribute("aria-label", `Add ${repo.name}`);
  add.addEventListener("click", () => addRepo(repo));
  row.append(meta, add);
  return row;
}

function renderAddRepoList() {
  const query = $("add-repo-search").value.trim().toLowerCase();
  const matches = addRepoState.choices.filter((r) => `${r.github} ${r.description}`.toLowerCase().includes(query));
  const empty = query ? `No repos match "${query}".` : "Every repo Foreman can see is already added.";
  $("add-repo-list").replaceChildren(...(matches.length > 0 ? matches.map(addRepoRow) : [el("p", "calm", empty)]));
}

async function openAddRepo() {
  addRepoState.choices = [];
  $("add-repo-search").value = "";
  showAddRepoError("");
  $("add-repo-list").replaceChildren(el("p", "calm", "Loading repos..."));
  $("add-repo-dialog").showModal();
  try {
    const data = await getJson("/api/repos?all=1");
    addRepoState.choices = data.repos.filter((r) => r.source === "github");
    if (data.note) {
      showAddRepoError(data.note);
      $("add-repo-list").replaceChildren();
      return;
    }
    renderAddRepoList();
    $("add-repo-search").focus();
  } catch (err) {
    showAddRepoError(err.message);
    $("add-repo-list").replaceChildren();
  }
}

async function addRepo(repo) {
  addRepoState.busy = true;
  showAddRepoError("");
  renderAddRepoList();
  try {
    const added = await post("/api/architecture-repos", { github: repo.github });
    $("add-repo-dialog").close();
    view.archSelected = added.name;
    notice(`Added ${added.name}. Click Analyze repo to map it.`);
    await loadArchitectureList();
  } catch (err) {
    showAddRepoError(err.message);
  } finally {
    addRepoState.busy = false;
    renderAddRepoList();
  }
}

function bindAddRepo() {
  $("add-repo-search").addEventListener("input", renderAddRepoList);
  $("add-repo-close").addEventListener("click", () => $("add-repo-dialog").close());
}
