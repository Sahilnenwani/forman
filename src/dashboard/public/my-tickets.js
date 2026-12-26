const MT_BUSY_POLL_MS = 4000;
const MT_START_POLL_MS = 1500;
const MT_LIST_REFRESH_MS = 60_000;
const MT_GROUPS = [
  { key: "ready", label: "Ready to start", hint: "Foreman can finish these. Approve one and it starts.", tone: "ok" },
  { key: "answer", label: "Needs your answer", hint: "Answer a question or two and Foreman may be able to take it.", tone: "asks" },
  { key: "me", label: "Yours to do", hint: "Answers alone are not enough here.", tone: "warn" },
  { key: "other", label: "Hand over", hint: "The change is outside your repos.", tone: "review" },
  { key: "done", label: "Looks finished", hint: "Nothing seems left to do.", tone: "merged" },
  { key: "unchecked", label: "Not checked yet", hint: "No agent has read these.", tone: "" },
  { key: "flow", label: "Already moving", hint: "Running, in review, merged or shipped.", tone: "" },
];
const MT_CONFIDENCE = {
  high: { label: "Sure", bars: 3 },
  medium: { label: "Fairly sure", bars: 2 },
  low: { label: "Not sure", bars: 1 },
};
const MT_DOERS = [
  { key: "foreman", label: "Foreman" },
  { key: "me", label: "Me" },
  { key: "other", label: "Someone else" },
];
const MT_STAGES = ["checking", "moving", "claiming"];

const mt = { query: "", details: new Map(), showTicket: false, data: null, selected: null, openGroups: null, doer: new Map(), drafts: new Map(), moves: new Set(), sending: null, sendError: null, loading: false, error: "", timer: null, last: "", phoneDetail: false, evidence: false };

function mtNeeds(ticket) {
  if (!ticket.check) return [];
  if (ticket.check.needs.length > 0) return ticket.check.needs;
  return ticket.check.questions.map((ask) => ({ ask, why: "", options: [] }));
}

function mtUnlockable(ticket) {
  if (ticket.moved || !ticket.check) return false;
  return ticket.check.unlockable ?? mtNeeds(ticket).length > 0;
}

function mtStarting(ticket) {
  return Boolean(ticket.start && !ticket.start.error);
}

function mtGroupOf(ticket) {
  if (ticket.inFlow || ticket.foreman || ticket.openPrs.length > 0 || mtStarting(ticket)) return "flow";
  if (ticket.group === "foreman") return "ready";
  if (ticket.group === "me" && mtUnlockable(ticket)) return "answer";
  return ticket.group || "unchecked";
}

function mtIn(group) {
  return mt.data.tickets.filter((t) => mtGroupOf(t) === group);
}

function mtFind(id) {
  return mt.data.tickets.find((t) => t.ticket === id);
}

function mtToCheck() {
  return mt.data.tickets.filter((t) => mtGroupOf(t) !== "flow" && !t.progress && (!t.check || t.stale));
}

function mtBusy() {
  return mt.data ? mt.data.tickets.filter((t) => t.progress) : [];
}

function mtDraft(ticket, field, fallback = "") {
  return mt.drafts.get(`${ticket.ticket}:${field}`) ?? fallback;
}

function setMtDraft(ticket, field, value) {
  mt.drafts.set(`${ticket.ticket}:${field}`, value);
}

function clearMtDrafts(id) {
  for (const key of [...mt.drafts.keys()]) if (key.startsWith(`${id}:`)) mt.drafts.delete(key);
}

function mtKeyed(node, key) {
  node.dataset.mtKey = key;
  return node;
}

function mtMeter(confidence) {
  const { bars, label } = MT_CONFIDENCE[confidence];
  const meter = el("span", `mt-meter ${confidence}`);
  meter.setAttribute("role", "img");
  meter.setAttribute("aria-label", `Confidence: ${label}`);
  for (let i = 1; i <= 3; i++) meter.append(el("i", i <= bars ? "on" : ""));
  return meter;
}

function mtPrsReady(ticket) {
  return ticket.openPrs.every((pr) => pr.ready);
}

function mtRowNote(ticket) {
  if (ticket.openPrs.length > 0 && !ticket.foreman) return mtPrsReady(ticket) ? { text: "PR ready to merge", tone: "ok" } : { text: "PR in review", tone: "review" };
  if (ticket.start?.error) return { text: "Did not start", tone: "bad" };
  if (mtStarting(ticket)) return { text: "Starting", tone: "review" };
  if (ticket.foreman) return { text: ticket.foreman === "running" ? "Foreman is on it" : "Queued", tone: "review" };
  if (ticket.progress) return { text: ticket.progress === "checking" ? "Agent is reading" : "Waiting to be checked", tone: "review" };
  if (ticket.error) return { text: "Check failed", tone: "bad" };
  if (ticket.stale) return { text: "Changed since the check", tone: "warn" };
  if (ticket.suggested && ticket.group === "other") return { text: `Suggested: ${ticket.suggested.name}`, tone: "" };
  const needs = mtGroupOf(ticket) === "answer" ? mtNeeds(ticket).length : 0;
  if (needs > 0) return { text: many(needs, "question"), tone: "asks" };
  return { text: ticket.status, tone: "" };
}

function mtRow(ticket) {
  const on = mt.selected === ticket.ticket;
  const row = mtKeyed(button("", `mt-row${on ? " on" : ""}`, () => selectMt(ticket.ticket)), `row:${ticket.ticket}`);
  if (on) row.setAttribute("aria-current", "true");
  const top = el("span", "mt-row-top");
  top.append(el("span", "mt-id", ticket.ticket));
  if (ticket.check) top.append(mtMeter(ticket.check.confidence));
  const note = mtRowNote(ticket);
  row.append(top, el("span", "mt-row-title", ticket.title), el("span", `mt-row-note ${note.tone}`, note.text));
  return row;
}

function toggleMtGroup(key) {
  if (mt.openGroups.has(key)) mt.openGroups.delete(key);
  else mt.openGroups.add(key);
  renderMyTickets();
}

function mtSearchText(ticket) {
  const { check } = ticket;
  const read = check ? [check.summary, ...check.repos, ...check.outsideRepos] : [];
  return [ticket.ticket, ticket.title, ticket.status, ...ticket.labels, ...read].join(" ").toLowerCase();
}

function mtMatches(ticket) {
  const text = mtSearchText(ticket);
  return mt.query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

function mtFoundBox(group) {
  const tickets = mtIn(group.key).filter(mtMatches);
  const box = el("section", `mt-group ${group.tone}`);
  const head = el("div", "mt-group-head found");
  head.append(el("i", "mt-dot"), el("span", "mt-group-label", group.label), el("span", "mt-group-count", tickets.length));
  box.append(head, ...tickets.map(mtRow));
  return box;
}

function clearMtSearch() {
  $("mt-search").value = "";
  searchMt();
  $("mt-search").focus();
}

function mtNothingFound() {
  const box = el("div", "mt-none");
  box.append(el("p", "", `No open ticket of yours matches "${mt.query}".`), button("Clear search", "ghost small", clearMtSearch));
  return box;
}

function mtListNodes() {
  if (!mt.query) return MT_GROUPS.filter((g) => mtIn(g.key).length > 0).map(mtGroupBox);
  const groups = MT_GROUPS.filter((g) => mtIn(g.key).some(mtMatches));
  return groups.length > 0 ? groups.map(mtFoundBox) : [mtNothingFound()];
}

function renderMtFound() {
  const { tickets } = mt.data;
  $("mt-found").hidden = !mt.query;
  $("mt-found").textContent = mt.query ? `${tickets.filter(mtMatches).length} of ${many(tickets.length, "ticket")}` : "";
}

function searchMt() {
  mt.query = $("mt-search").value.trim();
  if (mt.data) renderMyTickets();
}

function openFirstFound(event) {
  if (event.key !== "Enter" || !mt.query) return;
  const group = MT_GROUPS.find((g) => mtIn(g.key).some(mtMatches));
  if (group) selectMt(mtIn(group.key).find(mtMatches).ticket);
}

function mtGroupBox(group) {
  const tickets = mtIn(group.key);
  const open = mt.openGroups.has(group.key);
  const box = el("section", `mt-group ${group.tone}`);
  const head = mtKeyed(button("", "mt-group-head", () => toggleMtGroup(group.key)), `group:${group.key}`);
  head.setAttribute("aria-expanded", String(open));
  head.append(el("i", "mt-dot"), el("span", "mt-group-label", group.label), el("span", "mt-group-count", tickets.length), el("i", "mt-chevron"));
  box.append(head);
  if (!open) return box;
  box.append(el("p", "mt-group-hint", group.hint), ...tickets.map(mtRow));
  return box;
}

function selectMt(id) {
  mt.selected = id;
  mt.phoneDetail = true;
  mt.evidence = false;
  mt.sendError = null;
  renderMyTickets();
  loadMtTicket();
  if ($("mt-detail").getBoundingClientRect().top < 60) $("mt-detail").scrollIntoView({ block: "start" });
  if ($("mt-back").offsetParent) $("mt-back").focus();
}

function mtBlock(title, ...nodes) {
  const box = el("div", "mt-block");
  box.append(el("h4", "", title), ...nodes);
  return box;
}

function mtSteps(items, ordered = true) {
  const list = el(ordered ? "ol" : "ul", "mt-list");
  list.append(...items.map((item) => el("li", "", item)));
  return list;
}

function mtHint(text, tone = "") {
  return el("p", `mt-say ${tone}`, text);
}

function mtLockHint() {
  return canAct() ? [] : [mtHint("Unlock the dashboard controls to do this.", "warn")];
}

function mtHeader(ticket) {
  const head = el("header", "mt-top");
  const line = el("div", "mt-top-line");
  line.append(webLink("mt-id", ticket.ticket, ticket.url), el("span", "pill", ticket.status), ...ticket.labels.slice(0, 4).map((l) => el("span", "mt-label", l)));
  head.append(line, el("h2", "", ticket.title));
  if (ticket.check) head.append(el("p", "mt-summary", ticket.check.summary));
  return head;
}

async function loadMtTicket() {
  const id = mt.selected;
  if (!id || !mt.showTicket || mt.details.get(id)?.loading) return;
  const before = mt.details.get(id);
  mt.details.set(id, { ...before, loading: true, error: "" });
  if (before?.error) renderMyTickets();
  let next;
  try {
    next = { data: await getJson(`/api/my-tickets/${id}/details`) };
  } catch (err) {
    next = { data: before?.data, error: err.message };
  }
  const same = JSON.stringify(next.data) === JSON.stringify(before?.data) && !next.error && !before?.error;
  mt.details.set(id, next);
  if (!same && mt.selected === id && !mtInUse()) renderMyTickets();
}

function mtMarkdown(text, empty) {
  const box = el("div", "md-view");
  renderMarkdownInto(box, text, empty);
  return box;
}

function mtComment(comment) {
  const box = el("article", "");
  const head = el("header", "");
  head.append(el("strong", "", comment.author || "Linear"), el("span", "", ago(comment.createdAt)));
  box.append(head, mtMarkdown(comment.body, "Empty comment."));
  return box;
}

function mtComments(comments) {
  const box = el("div", "mt-ticket-comments");
  box.append(el("h4", "", comments.length > 0 ? many(comments.length, "comment") : "No comments yet"), ...comments.map(mtComment));
  return box;
}

function mtTicketBody(details) {
  const body = el("div", "mt-ticket-body");
  if (details?.error) {
    const retry = el("div", "mt-foot-row");
    retry.append(mtHint(`Could not load the ticket: ${details.error}`, "bad"), mtKeyed(button("Try again", "ghost small", loadMtTicket), "ticket-retry"));
    body.append(retry);
  }
  if (details?.data) body.append(mtMarkdown(details.data.description, "This ticket has no description."), mtComments(details.data.comments));
  else if (!details?.error) body.append(mtHint("Loading the ticket from Linear..."));
  return body;
}

function mtTicketBox(ticket) {
  const box = el("details", "mt-ticket");
  box.open = mt.showTicket;
  const summary = mtKeyed(el("summary", "", "Ticket details"), "ticket-details");
  summary.append(el("span", "", "description and comments"));
  box.addEventListener("toggle", () => {
    if (mt.showTicket === box.open) return;
    mt.showTicket = box.open;
    loadMtTicket();
  });
  box.append(summary, mtTicketBody(mt.details.get(ticket.ticket)));
  return box;
}

function mtConfidence(ticket) {
  const { confidence, confidenceWhy } = ticket.check;
  const box = el("div", `mt-conf ${confidence}`);
  const text = el("div", "");
  text.append(el("strong", "", `The agent is ${MT_CONFIDENCE[confidence].label.toLowerCase()}`));
  text.append(el("p", "", confidenceWhy || "This check is from before Foreman recorded the reason. Check it again to see what the agent could not confirm."));
  box.append(mtMeter(confidence), text);
  return box;
}

function mtAgentPick(ticket) {
  if (!ticket.check || ticket.check.verdict === "done") return null;
  return ticket.check.verdict;
}

function mtDoer(ticket) {
  const picked = mt.doer.get(ticket.ticket);
  if (picked) return picked;
  const group = mtGroupOf(ticket);
  if (group === "me" || group === "other") return group;
  return "foreman";
}

function mtDoerPicker(ticket) {
  const box = el("div", "mt-who");
  const row = el("div", "mt-seg");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "Who should do this ticket");
  for (const doer of MT_DOERS) {
    const on = mtDoer(ticket) === doer.key;
    const option = mtKeyed(
      button(doer.label, on ? "on" : "", () => {
        mt.doer.set(ticket.ticket, doer.key);
        mt.sendError = null;
        renderMyTickets();
      }),
      `doer:${doer.key}`,
    );
    option.setAttribute("aria-pressed", String(on));
    if (mtAgentPick(ticket) === doer.key) option.append(el("small", "", "agent's pick"));
    row.append(option);
  }
  box.append(el("h3", "", "Who should do this?"), row);
  return box;
}

function mtSendButton(label, busyLabel, tone, work, ready = true) {
  const sending = mt.sending === mt.selected;
  const send = mtKeyed(button(sending ? busyLabel : label, tone, work), `send:${label}`);
  send.disabled = sending || !canAct() || !ready;
  return send;
}

async function mtSend(ticket, path, body, done) {
  mt.sending = ticket.ticket;
  mt.sendError = null;
  renderMyTickets();
  try {
    const result = await post(`/api/my-tickets/${ticket.ticket}/${path}`, body);
    done(result);
  } catch (err) {
    mt.sendError = { ticket: ticket.ticket, text: err.message };
  } finally {
    mt.sending = null;
    mt.last = "";
    await loadMyTickets(false);
    renderMyTickets();
  }
}

function mtSendErrorNode(ticket) {
  if (mt.sendError?.ticket !== ticket.ticket) return [];
  const line = mtHint(mt.sendError.text, "bad");
  line.setAttribute("role", "alert");
  return [line];
}

function mtTextarea(ticket, field, label, rows, fallback = "") {
  const box = el("label", "mt-field");
  const input = mtKeyed(el("textarea", ""), `field:${field}`);
  input.rows = rows;
  input.maxLength = field === "comment" ? 4000 : 1000;
  input.value = mtDraft(ticket, field, fallback);
  input.addEventListener("input", () => {
    setMtDraft(ticket, field, input.value);
    input.dispatchEvent(new CustomEvent("mt-changed", { bubbles: true }));
  });
  box.append(el("span", "", label), input);
  return box;
}

function mtCheckButton(ticket, label, tone = "go") {
  const check = mtKeyed(button(label, tone, () => mtCheck([ticket])), `check:${label}`);
  check.disabled = !canAct() || Boolean(ticket.progress) || Boolean(mt.data.blocked);
  return check;
}

function mtReadingPanel(ticket) {
  const text = ticket.progress === "checking" ? "The agent is reading the ticket and the code now. This takes a few minutes." : "This ticket is waiting for its turn to be read.";
  return [el("h3", "", ticket.progress === "checking" ? "Agent is reading" : "In line"), mtHint(`${text} You can leave this page.`)];
}

function mtFirstCheckPanel(ticket) {
  const failed = ticket.error ? [mtHint(`The last check failed: ${ticket.error}`, "bad")] : [];
  return [el("h3", "", "Let an agent read it first"), mtHint("It reads the ticket and the code, changes nothing, and tells you who should do the work."), ...failed, ...mtLockHint(), mtCheckButton(ticket, ticket.error ? "Try the check again" : "Check this ticket")];
}

function mtStalePanel(ticket) {
  return [el("h3", "", "The ticket changed on Linear"), mtHint("The plan below may be out of date, so it needs a new check before Foreman can start."), ...mtLockHint(), mtCheckButton(ticket, "Check it again")];
}

function mtApprove(ticket) {
  if (ticket.needsMove) mt.moves.add(ticket.ticket);
  mtSend(ticket, "approve", { notes: mtDraft(ticket, "notes"), moveStatus: ticket.needsMove }, () => {
    mt.doer.delete(ticket.ticket);
    ticket.start = { stage: "checking", error: null };
  });
}

function mtReadyPanel(ticket) {
  const { plan, repos } = ticket.check;
  const move = ticket.needsMove ? ` The ticket moves from ${ticket.status} to ${mt.data.startStatus} on Linear first.` : "";
  const out = [el("h3", "", "Foreman can finish this"), mtHint(`It works in ${repos.join(", ")} and opens a PR for you to review.${move}`)];
  if (plan.length > 0) out.push(mtBlock("What it will do", mtSteps(plan)));
  const open = mtNeeds(ticket).map((n) => n.ask);
  if (open.length > 0) out.push(mtBlock("It will decide these itself unless you say otherwise", mtSteps(open, false)));
  out.push(mtTextarea(ticket, "notes", "Anything to tell the agent (optional)", 2), ...mtLockHint(), mtSendButton(ticket.start?.error ? "Try again" : "Approve and start", "Sending...", "go", () => mtApprove(ticket)));
  return out;
}

function mtNeedBox(ticket, need, index) {
  const field = `answer:${need.ask}`;
  const given = ticket.answers.find((a) => a.ask === need.ask)?.answer ?? "";
  const box = mtTextarea(ticket, field, `${index + 1}. ${need.ask}`, 1, given);
  const input = box.querySelector("textarea");
  input.placeholder = "Your answer, or leave it empty";
  const wrap = el("div", "mt-need");
  wrap.append(box);
  if (need.why) input.before(el("small", "", need.why));
  if (need.options.length === 0) return wrap;
  const chips = el("div", "mt-chips");
  for (const option of need.options) {
    const chip = mtKeyed(
      button(option, input.value === option ? "on" : "", () => {
        setMtDraft(ticket, field, option);
        renderMyTickets();
      }),
      `chip:${index}:${option}`,
    );
    chip.setAttribute("aria-pressed", String(input.value === option));
    chips.append(chip);
  }
  wrap.append(chips);
  return wrap;
}

function mtAnswers(ticket) {
  return mtNeeds(ticket)
    .map((need) => ({ ask: need.ask, answer: mtDraft(ticket, `answer:${need.ask}`).trim() }))
    .filter((a) => a.answer);
}

function mtSendAnswers(ticket) {
  mtSend(ticket, "answers", { answers: mtAnswers(ticket) }, () => {
    clearMtDrafts(ticket.ticket);
    notice(`Sent. The agent is reading ${ticket.ticket} again with your answers.`);
  });
}

function mtTakeAnyway(ticket) {
  const go = mtKeyed(button("Skip this, let Foreman take it", "ghost", () => mtMove(ticket, "foreman")), "take-anyway");
  go.disabled = !canAct() || ticket.check.repos.length === 0;
  if (ticket.check.repos.length === 0) go.title = "The agent could not name the repo to change";
  return go;
}

function mtNeedsPanel(ticket) {
  const needs = mtNeeds(ticket);
  const blocked = ticket.check.unlockable === false;
  if (needs.length === 0) {
    return [el("h3", "", "The agent would not give this to Foreman"), mtHint(ticket.check.why), ...mtLockHint(), mtTakeAnyway(ticket)];
  }
  const intro = blocked ? "Your answers will help, but the agent expects this to still need you." : "Answer what you can. The agent then reads the ticket again and may hand it to Foreman.";
  const send = mtSendButton("Send answers and check again", "Sending...", "go", () => mtSendAnswers(ticket), mtAnswers(ticket).length > 0 && !mt.data.blocked);
  const foot = el("div", "mt-foot-row");
  foot.append(send, mtTakeAnyway(ticket));
  foot.append(el("small", "", `The new check costs ${money(mt.data.budgetUsd)} at most. Answers stay in Foreman and are not posted to Linear.`));
  const form = el("div", "mt-form");
  form.append(...needs.map((need, i) => mtNeedBox(ticket, need, i)), ...mtLockHint(), foot);
  form.addEventListener("mt-changed", () => {
    send.disabled = !canAct() || Boolean(mt.data.blocked) || mtAnswers(ticket).length === 0;
  });
  return [el("h3", "", `Foreman needs ${many(needs.length, "answer")} from you`), mtHint(intro), form];
}

function mtOutsidePanel(ticket) {
  const go = mtKeyed(
    button("Hand it over", "go", () => {
      mt.doer.set(ticket.ticket, "other");
      renderMyTickets();
    }),
    "to-other",
  );
  return [el("h3", "", "Foreman cannot do this one"), mtHint(`The change also needs ${ticket.check.outsideRepos.join(", ")}, which Foreman does not cover.`), go];
}

function mtForemanPanel(ticket) {
  if (ticket.progress) return mtReadingPanel(ticket);
  if (!ticket.check) return mtFirstCheckPanel(ticket);
  if (ticket.otherTeam) return [el("h3", "", "Foreman cannot start this one"), mtHint("It belongs to another Linear team. Foreman only starts tickets of the team set in Rules. You can still use the plan or hand it over.")];
  if (ticket.stale) return mtStalePanel(ticket);
  if (ticket.check.outsideRepos.length > 0) return mtOutsidePanel(ticket);
  if (ticket.group === "foreman") return mtReadyPanel(ticket);
  return mtNeedsPanel(ticket);
}

function mtMePanel(ticket) {
  const out = [el("h3", "", "You take this one")];
  if (!ticket.check) return [...out, mtHint("Check it first if you want a plan to start from.")];
  out.push(mtHint(ticket.check.why));
  if (ticket.check.plan.length > 0) out.push(mtBlock("Where to start", mtSteps(ticket.check.plan)));
  if (mtNeeds(ticket).length > 0) out.push(mtBlock("Still open", mtSteps(mtNeeds(ticket).map((n) => n.ask), false)));
  if (mtGroupOf(ticket) !== "me") {
    const keep = mtKeyed(button("Keep it on my list", "go", () => mtMove(ticket, "me")), "keep-mine");
    keep.disabled = !canAct();
    out.push(...mtLockHint(), keep);
  }
  return out;
}

function mtDefaultComment(ticket) {
  const { check } = ticket;
  if (!check) return "";
  if (check.handoffComment) return check.handoffComment;
  const outside = check.outsideRepos.length > 0 ? `The change is needed in: ${check.outsideRepos.join(", ")}.` : "";
  return [check.summary, check.why, outside].filter(Boolean).join("\n\n");
}

function mtChosenPerson(ticket) {
  const id = mtDraft(ticket, "person", ticket.suggested?.id ?? "");
  return mt.data.people.find((p) => p.id === id) ?? null;
}

function mtInitials(name) {
  return name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
}

function mtSuggestion(ticket) {
  const { check, suggested } = ticket;
  if (suggested) {
    const card = el("div", "mt-person");
    const text = el("div", "");
    text.append(el("strong", "", `Suggested: ${suggested.name}`), el("p", "", check.assigneeWhy || "Based on their recent tickets."));
    card.append(el("span", "mt-avatar", mtInitials(suggested.name)), text);
    return card;
  }
  if (check?.owner) return mtHint(`The agent says this belongs to: ${check.owner}. It did not name a person, so pick one below.`);
  if (check) return mtHint("The agent had no clear person in mind. Pick one below.");
  return mtHint("No agent has read this ticket, so write the comment yourself or check it first.");
}

function mtPersonSelect(ticket) {
  const box = el("label", "mt-field");
  const select = mtKeyed(el("select", ""), "person");
  select.append(new Option("Choose a person...", ""), ...mt.data.people.map((p) => new Option(p.name, p.id)));
  select.value = mtChosenPerson(ticket)?.id ?? "";
  select.addEventListener("change", () => {
    setMtDraft(ticket, "person", select.value);
    select.blur();
    renderMyTickets();
  });
  box.append(el("span", "", "Assign to"), select);
  return box;
}

function mtAssign(ticket, person) {
  const comment = mtDraft(ticket, "comment", mtDefaultComment(ticket)).trim();
  mtSend(ticket, "assign", { assigneeId: person.id, comment }, (result) => {
    clearMtDrafts(ticket.ticket);
    mt.doer.delete(ticket.ticket);
    mt.data.tickets = mt.data.tickets.filter((t) => t.ticket !== ticket.ticket);
    mt.selected = null;
    mt.phoneDetail = false;
    notice(`${ticket.ticket} is now with ${result.assignee}. It has left your list.`);
  });
}

function mtHandPanel(ticket) {
  const person = mtChosenPerson(ticket);
  const out = [el("h3", "", "Pass it on"), mtSuggestion(ticket)];
  if (mt.data.people.length === 0) return [...out, mtHint("Foreman could not load the people list from Linear. Refresh to try again.", "bad")];
  const label = person ? `Assign to ${person.name}` : "Assign";
  out.push(
    mtPersonSelect(ticket),
    mtTextarea(ticket, "comment", "Comment on Linear, so they know why (edit it freely)", 7, mtDefaultComment(ticket)),
    ...mtLockHint(),
    mtSendButton(label, "Posting and assigning...", "go", () => mtAssign(ticket, person), Boolean(person)),
    el("small", "", "This posts the comment and changes the assignee on Linear right away."),
  );
  return out;
}

function mtPanel(ticket) {
  const panels = { foreman: mtForemanPanel, me: mtMePanel, other: mtHandPanel };
  const box = el("section", "mt-panel");
  box.append(...panels[mtDoer(ticket)](ticket), ...mtSendErrorNode(ticket));
  return box;
}

function mtStepLabels(ticket) {
  return { checking: "Looking for an open PR or question", moving: `Moving it to ${mt.data.startStatus}`, claiming: "Claiming the ticket and opening the repo" };
}

function mtStepState(ticket, stage) {
  if (ticket.foreman === "running") return "done";
  const now = MT_STAGES.indexOf(ticket.start?.stage ?? "checking");
  const at = MT_STAGES.indexOf(stage);
  if (at < now) return "done";
  if (at > now) return "";
  return ticket.start?.error ? "failed" : "now";
}

function mtStepper(ticket) {
  const labels = mtStepLabels(ticket);
  const stages = MT_STAGES.filter((s) => s !== "moving" || ticket.needsMove || mt.moves.has(ticket.ticket) || ticket.start?.stage === "moving");
  const list = el("ol", "mt-stepper");
  list.append(el("li", "done", "You approved it"), ...stages.map((s) => el("li", mtStepState(ticket, s), labels[s])), el("li", ticket.foreman === "running" ? "now" : "", "Foreman is working"));
  return list;
}

function mtStartFailure(ticket) {
  const box = el("section", "mt-panel bad");
  box.setAttribute("role", "alert");
  box.append(el("h3", "", "It did not start"), mtHint(`${ticket.start.error}.`.replace(/\.\.$/, ".")), mtStepper(ticket), mtHint("No code was written. You can approve it again below."));
  return box;
}

function mtPrLines(ticket) {
  const ready = mtPrsReady(ticket);
  const title = ready ? "The PR is ready to merge" : "Foreman already opened a PR";
  const hint = ready ? "Foreman has finished. Merge it on GitHub when you are happy with it." : "It is still in review. Open the run to see what is left.";
  const links = ticket.openPrs.map((pr) => webLink("button", `Open PR #${pr.url.split("/").pop()}`, pr.url));
  return [el("h3", "", title), mtHint(hint), ...links];
}

function mtFlowPanel(ticket) {
  const box = el("section", "mt-panel");
  if (mtStarting(ticket)) {
    box.append(el("h3", "", "Starting"), mtHint("This usually takes under a minute. You can leave this page."), mtStepper(ticket));
    return box;
  }
  if (ticket.foreman === "running") box.append(el("h3", "", "Foreman is on it"), mtStepper(ticket));
  else if (ticket.foreman === "queued") box.append(el("h3", "", "Queued"), mtHint("It starts by itself when a run slot is free."));
  else if (ticket.openPrs.length > 0) box.append(...mtPrLines(ticket));
  else box.append(el("h3", "", `Nothing to do here, it is in ${ticket.status}`));
  if (ticket.lastRun && ticket.foreman !== "queued") box.append(mtKeyed(button("Open run", "go", () => openRun(ticket.lastRun.id)), "open-run"));
  return box;
}

function mtDonePanel(ticket) {
  const box = el("section", "mt-panel done");
  box.append(el("h3", "", "This looks finished"), mtHint(ticket.check?.why || "You marked it as finished."), webLink("button go", "Open in Linear to close it", ticket.url));
  return box;
}

function mtEvidence(ticket) {
  const { check } = ticket;
  const box = el("details", "mt-evidence");
  box.open = mt.evidence;
  box.addEventListener("toggle", () => {
    mt.evidence = box.open;
  });
  box.append(mtKeyed(el("summary", "", "How the agent decided"), "evidence"), mtBlock("Why", el("p", "", check.why)));
  if (check.adjusted) box.append(mtBlock("Foreman corrected this", el("p", "", check.adjusted)));
  if (check.files.length > 0) {
    const files = mtBlock("Files it would touch", mtSteps(check.files, false));
    files.classList.add("mt-files");
    box.append(files);
  }
  if (ticket.answers.length > 0) box.append(mtBlock("Your answers so far", mtSteps(ticket.answers.map((a) => `${a.ask} ${a.answer}`), false)));
  if (check.unread.length > 0) box.append(mtBlock("Not read", el("p", "", `The agent could not open ${check.unread.join(", ")}.`)));
  const foot = el("div", "mt-foot-row");
  foot.append(el("small", "", `Checked ${ago(ticket.checkedAt)} for ${money(ticket.costUsd)}`), mtCheckButton(ticket, "Check again", "ghost small"));
  if (ticket.moved) foot.append(mtKeyed(button("Undo my move", "ghost small", () => mtMove(ticket, null)), "undo"));
  box.append(foot);
  return box;
}

function mtDetail(ticket) {
  const out = [mtHeader(ticket), mtTicketBox(ticket)];
  if (ticket.check) out.push(mtConfidence(ticket));
  const group = mtGroupOf(ticket);
  if (group === "flow") out.push(mtFlowPanel(ticket));
  else {
    if (ticket.start?.error) out.push(mtStartFailure(ticket));
    if (group === "done") out.push(mtDonePanel(ticket));
    out.push(mtDoerPicker(ticket), mtPanel(ticket));
  }
  if (ticket.check) out.push(mtEvidence(ticket));
  return out;
}

function mtSubtitle() {
  const ready = mtIn("ready").length;
  const answer = mtIn("answer").length;
  return `${many(mt.data.tickets.length, "open ticket")}. ${ready} ready to start, ${answer} waiting for an answer from you. Loaded ${ago(mt.data.loadedAt)}.`;
}

function mtStatusText() {
  const busy = mtBusy();
  if (busy.length === 0) return mt.data.blocked || "";
  const reading = busy.filter((t) => t.progress === "checking").map((t) => t.ticket);
  const waiting = busy.length - reading.length;
  return `Reading ${reading.join(" and ") || "the next ticket"}${waiting > 0 ? `, ${waiting} waiting` : ""}. You can leave this page.`;
}

function renderMtHead() {
  const toCheck = mtToCheck();
  const all = $("mt-check-all");
  all.textContent = toCheck.length > 0 ? `Check ${many(toCheck.length, "ticket")}` : "All checked";
  all.disabled = !canAct() || toCheck.length === 0 || Boolean(mt.data.blocked);
  all.title = canAct() ? "" : "Unlock dashboard controls to check tickets";
  const waiting = mtBusy().filter((t) => t.progress === "waiting").length;
  $("mt-cancel").hidden = waiting === 0;
  $("mt-cancel").disabled = !canAct();
  $("mt-cancel").textContent = `Cancel ${waiting} waiting`;
  $("mt-sub").textContent = mtSubtitle();
  $("mt-status").textContent = mtStatusText();
  $("mt-status").hidden = !mtStatusText();
}

function settleMtSelection() {
  const filled = MT_GROUPS.filter((g) => mtIn(g.key).length > 0);
  mt.openGroups ??= new Set(filled.slice(0, 1).map((g) => g.key));
  if (mt.selected && mtFind(mt.selected)) return;
  mt.selected = filled.length > 0 ? mtIn(filled[0].key)[0].ticket : null;
}

function keepMtFocus(render) {
  const active = document.activeElement;
  const key = active?.dataset?.mtKey;
  const caret = active?.tagName === "TEXTAREA" ? [active.selectionStart, active.selectionEnd] : null;
  render();
  if (!key) return;
  const next = [...document.querySelectorAll("#page-tickets [data-mt-key]")].find((n) => n.dataset.mtKey === key);
  if (!next) return;
  next.focus({ preventScroll: true });
  if (caret) next.setSelectionRange(...caret);
}

function renderMyTickets() {
  $("mt-refresh").disabled = mt.loading;
  $("mt-err").textContent = mt.error;
  $("mt-err").hidden = !mt.error;
  $("mt-inbox").hidden = !mt.data;
  if (!mt.data) {
    $("mt-sub").textContent = mt.loading ? "Loading your tickets from Linear..." : "";
    return;
  }
  settleMtSelection();
  renderMtHead();
  $("mt-inbox").classList.toggle("showing-detail", mt.phoneDetail);
  const ticket = mt.selected ? mtFind(mt.selected) : null;
  keepMtFocus(() => {
    renderMtFound();
    $("mt-list").replaceChildren(...mtListNodes());
    $("mt-detail").replaceChildren(...(ticket ? mtDetail(ticket) : [el("p", "empty-state", "No open tickets are assigned to you.")]));
  });
  if (ticket && !mt.details.has(ticket.ticket)) loadMtTicket();
}

function mtSnapshot(data) {
  const { loadedAt: _loadedAt, leftTodayUsd: _left, ...rest } = data;
  return JSON.stringify([rest, canAct()]);
}

function mtInUse() {
  return document.activeElement?.dataset?.mtKey === "person";
}

function mtPollMs() {
  if (mt.data?.tickets.some(mtStarting)) return MT_START_POLL_MS;
  return mtBusy().length > 0 ? MT_BUSY_POLL_MS : MT_LIST_REFRESH_MS;
}

function scheduleMt() {
  clearTimeout(mt.timer);
  mt.timer = setTimeout(() => {
    if (view.page === "tickets") loadMyTickets(false);
  }, mtPollMs());
}

async function loadMyTickets(fresh) {
  if (mt.loading) return;
  mt.loading = true;
  if (!mt.data || fresh) renderMyTickets();
  let changed = true;
  try {
    const data = await getJson(`/api/my-tickets${fresh ? "?fresh=1" : ""}`);
    const next = mtSnapshot(data);
    changed = fresh || next !== mt.last || Boolean(mt.error);
    mt.last = next;
    mt.data = data;
    mt.error = "";
  } catch (err) {
    mt.error = err.message;
  } finally {
    mt.loading = false;
    if (changed && !mtInUse()) renderMyTickets();
    else if (changed) mt.last = "";
    scheduleMt();
  }
}

function mtCostText(count) {
  const { budgetUsd, leftTodayUsd, model } = mt.data;
  const most = `An agent on ${model} reads the code for each one and changes nothing. Each check stops at ${money(budgetUsd)}, so this costs at most ${money(count * budgetUsd)}.`;
  if (leftTodayUsd === null) return most;
  return `${most} ${money(leftTodayUsd)} is left of today's limit, which runs share.`;
}

async function mtAct(work) {
  try {
    await work();
  } catch (err) {
    notice(err.message);
  }
  await loadMyTickets(false);
}

async function mtCheck(tickets) {
  const title = tickets.length === 1 ? `Check ${tickets[0].ticket}?` : `Check ${tickets.length} tickets?`;
  if (!(await askConfirm({ title, body: mtCostText(tickets.length), confirmLabel: "Start checking" }))) return;
  await mtAct(() => post("/api/my-tickets/check", { tickets: tickets.map((t) => t.ticket) }));
}

async function mtMove(ticket, group) {
  mt.doer.delete(ticket.ticket);
  await mtAct(() => post(`/api/my-tickets/${ticket.ticket}/move`, { group }));
}

function closeMtDetail() {
  mt.phoneDetail = false;
  renderMyTickets();
  document.querySelector(".mt-row.on")?.focus();
}

function bindMyTickets() {
  $("mt-refresh").addEventListener("click", () => {
    loadMyTickets(true).then(loadMtTicket);
  });
  $("mt-search").addEventListener("input", searchMt);
  $("mt-search").addEventListener("keydown", openFirstFound);
  $("mt-check-all").addEventListener("click", () => mtCheck(mtToCheck()));
  $("mt-cancel").addEventListener("click", () => mtAct(() => post("/api/my-tickets/cancel", {})));
  $("mt-back").addEventListener("click", closeMtDetail);
}
