const AN_KEY = "foreman_analytics";
const AN_RANGES = [7, 14, 30, 90, 0];
const AN_PAGE_ROWS = 25;
const AN_NONE = "None yet";

const AN_CODERABBIT = [
  { key: "critical", label: "Critical", color: "var(--c-critical)" },
  { key: "major", label: "Major", color: "var(--c-major)" },
  { key: "minor", label: "Minor", color: "var(--c-minor)" },
  { key: "nitpick", label: "Nitpick", color: "var(--c-nitpick)" },
];

const AN_OTHERS = [
  { key: "blocking", label: "Blocking", color: "var(--c-blocking)" },
  { key: "suggestion", label: "Suggestion", color: "var(--c-suggestion)" },
  { key: "unlabelled", label: "No label", color: "var(--c-unlabelled)" },
];

const AN_SEVERITIES = [...AN_CODERABBIT, ...AN_OTHERS];

const AN_KINDS = [
  { key: "ticket", label: "Ticket", color: "var(--c-ticket)" },
  { key: "fix", label: "Fix", color: "var(--c-fix)" },
  { key: "staging", label: "Staging", color: "var(--c-staging)" },
  { key: "chat", label: "Chat", color: "var(--c-chat)" },
];

const AN_CHECK_SERIES = [
  { key: "passed", label: "Passed", color: "var(--ok)" },
  { key: "failed", label: "Failed", color: "var(--bad)" },
];

const AN_TRIGGERS = {
  reviewComments: "Review comments",
  prComments: "Pull request comments",
  replies: "Replies",
  checks: "Failed checks",
  conflict: "Merge conflict",
  other: "Other",
};

const AN_STATES = { merged: "Merged", open: "Open", none: "No PR" };
const AN_STAGING = { passed: "Passed", failed: "Failed", skipped: "Skipped" };

const AN_TILES = [
  { key: "mergedTickets", label: "Tickets merged", format: (n) => String(n), better: "up", help: "Tickets whose pull requests were merged in this period." },
  { key: "spentUsd", label: "Spent", format: (n) => money(n), better: null, help: "What all runs cost in this period." },
  { key: "costPerTicketUsd", label: "Cost per merged ticket", format: (n) => money(n), better: "down", help: "Average spend for each ticket that was merged." },
  { key: "medianHoursToMerge", label: "Typical time to merge", format: (n) => anHoursText(n), better: "down", help: "The middle time from starting a ticket to merging it." },
  { key: "reviewComments", label: "Review comments", format: (n) => String(n), better: null, github: true, help: "Comments reviewers left on pull requests." },
  { key: "seriousComments", label: "Serious comments", format: (n) => String(n), better: "down", github: true, help: "Comments marked critical, major or blocking." },
  { key: "commentsPerPr", label: "Comments per PR", format: (n) => n.toFixed(1), better: "down", github: true, help: "Average review comments on each pull request." },
  { key: "checkPassShare", label: "Checks passed", format: (n) => percent(n), better: "up", github: true, help: "Share of automatic checks that passed." },
  { key: "runSuccessShare", label: "Runs that succeeded", format: (n) => percent(n), better: "up", help: "Share of agent runs that finished their job." },
  { key: "reworkShare", label: "Spend on rework", format: (n) => percent(n), better: "down", help: "Share of spend that went on fix rounds." },
];

const AN_TICKET_COLUMNS = [
  { key: "ticket", label: "Ticket", left: true, value: (t) => t.ticket },
  { key: "state", label: "State", left: true, value: (t) => AN_STATES[t.state] },
  { key: "costUsd", label: "Cost", value: (t) => t.costUsd },
  { key: "rounds", label: "Rounds", value: (t) => t.rounds },
  { key: "comments", label: "Comments", value: (t) => t.comments },
  { key: "serious", label: "Serious", value: (t) => t.serious },
  { key: "failedChecks", label: "Failed checks", value: (t) => t.failedChecks },
  { key: "staging", label: "Staging", left: true, value: (t) => AN_STAGING[t.staging] },
  { key: "hoursToMerge", label: "Time to merge", value: (t) => t.hoursToMerge },
];

const analytics = {
  bound: false,
  filter: { days: 30, repo: "" },
  data: null,
  request: 0,
  sort: null,
  showAll: false,
};

function anMissing(value) {
  return value === null || value === undefined;
}

function anShow(value, format) {
  return anMissing(value) ? AN_NONE : format(value);
}

function anShare(value) {
  return anShow(value, percent);
}

function anHours(value) {
  return anShow(value, anHoursText);
}

function anHoursText(value) {
  return value < 1 ? `${Math.round(value * 60)} min` : hoursText(value);
}

function anSecondsText(value) {
  if (value < 90) return `${Math.round(value)}s`;
  if (value < 3600) return `${(value / 60).toFixed(1)} min`;
  return hoursText(value / 3600);
}

function anMinutesText(value) {
  return anSecondsText(value * 60);
}

function anShortRepo(repo) {
  return repo.slice(repo.indexOf("/") + 1);
}

function anTidy(key) {
  const words = String(key).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function anRatio(part, whole) {
  return whole > 0 ? part / whole : null;
}

function anSum(values) {
  return values.reduce((total, n) => total + n, 0);
}

function anReadFilter() {
  try {
    const saved = JSON.parse(localStorage.getItem(AN_KEY) || "{}");
    if (AN_RANGES.includes(saved.days)) analytics.filter.days = saved.days;
    if (typeof saved.repo === "string") analytics.filter.repo = saved.repo;
  } catch {
    return;
  }
}

function anSaveFilter() {
  try {
    localStorage.setItem(AN_KEY, JSON.stringify(analytics.filter));
  } catch {
    return;
  }
}

function anButton(text, className, onClick) {
  const node = el("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function anQuery() {
  const params = new URLSearchParams({ days: String(analytics.filter.days) });
  if (analytics.filter.repo) params.set("repo", analytics.filter.repo);
  return `/api/analytics?${params}`;
}

function anSetBusy(busy) {
  $("page-analytics").setAttribute("aria-busy", String(busy));
  $("an-refresh").textContent = busy ? "Loading" : "Refresh";
  $("an-loading").hidden = !busy || Boolean(analytics.data);
}

async function loadAnalytics() {
  anBind();
  const request = ++analytics.request;
  $("an-error").hidden = true;
  anSetBusy(true);
  try {
    const data = await getJson(anQuery());
    if (request !== analytics.request) return;
    anAccept(data);
  } catch (err) {
    if (request !== analytics.request) return;
    anFail(err);
  }
  anSetBusy(false);
}

function anAccept(data) {
  analytics.data = data;
  analytics.filter.repo = data.repo || "";
  anSaveFilter();
  anRender(data);
}

function anFail(err) {
  const kept = analytics.data ? " The figures below are from the last good load." : "";
  $("an-error-text").textContent = `Could not load the figures: ${err.message}.${kept}`;
  $("an-error").hidden = false;
}

function anSetRange(days) {
  analytics.filter.days = days;
  analytics.showAll = false;
  anSaveFilter();
  anMarkRange();
  loadAnalytics();
}

function anSetRepo() {
  analytics.filter.repo = $("an-repo").value;
  analytics.showAll = false;
  anSaveFilter();
  loadAnalytics();
}

function anMarkRange() {
  for (const node of $("an-range").children) {
    const on = Number(node.dataset.days) === analytics.filter.days;
    node.classList.toggle("on", on);
    node.setAttribute("aria-pressed", String(on));
  }
}

function anScrollTo(id) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  $(id).scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
}

function anBind() {
  if (analytics.bound) return;
  analytics.bound = true;
  anReadFilter();
  anMarkRange();
  for (const node of $("an-range").children) node.addEventListener("click", () => anSetRange(Number(node.dataset.days)));
  for (const node of $("an-jump").children) node.addEventListener("click", () => anScrollTo(node.dataset.target));
  $("an-repo").addEventListener("change", anSetRepo);
  $("an-refresh").addEventListener("click", loadAnalytics);
  $("an-retry").addEventListener("click", loadAnalytics);
}

function anRender(data) {
  $("an-body").hidden = false;
  anRenderHead(data);
  anRenderRepos(data);
  anRenderTiles(data);
  anRenderReviews(data);
  anRenderGithub(data);
  anRenderAgent(data.agent);
  anRenderProcess(data.process);
  anRenderTickets();
}

function anPeriodText(data) {
  const period = data.days === 0 ? "All time" : `Last ${data.days} days`;
  return data.repo ? `${period} in ${anShortRepo(data.repo)}` : period;
}

function anCoverageText(coverage) {
  if (!coverage.prsKnown) return "No pull requests yet.";
  const loaded = `GitHub history loaded for ${coverage.prsSynced} of ${many(coverage.prsKnown, "pull request")}.`;
  const failed = coverage.prsFailed ? ` ${coverage.prsFailed} could not be loaded.` : "";
  const unchecked = coverage.prsWithoutChecks ? ` Check results could not be read for ${coverage.prsWithoutChecks}.` : "";
  return `${loaded}${failed}${unchecked}`;
}

function anCompareText(data) {
  if (data.overview.previous || data.days === 0) return "";
  return " No comparison yet, because Foreman has no full earlier period to compare with.";
}

function anRenderHead(data) {
  $("an-sub").textContent = `${anPeriodText(data)}. ${anCoverageText(data.coverage)}${anCompareText(data)}`;
  $("an-growing").hidden = !(data.coverage.prsSynced < data.coverage.prsKnown);
}

function anRenderRepos(data) {
  const options = [["", "All repos"], ...data.repos.map((repo) => [repo, anShortRepo(repo)])];
  const select = $("an-repo");
  select.replaceChildren(...options.map(([value, text]) => new Option(text, value)));
  select.value = data.repo || "";
}

function anChangeText(tile, value, previous) {
  if (!previous) return { text: "", tone: "" };
  const before = previous[tile.key];
  if (anMissing(before)) return { text: "No earlier figure", tone: "" };
  const was = `${tile.format(before)} before`;
  if (anMissing(value)) return { text: was, tone: "" };
  if (value === before) return { text: `Same, ${was}`, tone: "" };
  const direction = value > before ? "up" : "down";
  const arrow = direction === "up" ? "↑" : "↓";
  return { text: `${arrow} ${direction}, ${was}`, tone: anTone(tile.better, direction) };
}

function anTone(better, direction) {
  if (!better) return "";
  return better === direction ? "good" : "poor";
}

function anTile(tile, overview, synced) {
  const hasData = synced || !tile.github;
  const value = hasData ? overview.current[tile.key] : null;
  const change = anChangeText(tile, value, hasData ? overview.previous : null);
  const help = el("p", "an-help", tile.help);
  help.hidden = true;
  const info = anButton("i", "an-info", () => {
    help.hidden = !help.hidden;
    info.setAttribute("aria-expanded", String(!help.hidden));
  });
  info.title = tile.help;
  info.setAttribute("aria-label", `About ${tile.label}`);
  info.setAttribute("aria-expanded", "false");
  const head = el("div", "an-tile-head");
  head.append(el("span", "", tile.label), info);
  const box = el("div", "an-tile");
  box.append(head, el("p", "an-value", anShow(value, tile.format)), el("p", `an-change ${change.tone}`, change.text), help);
  return box;
}

function anRenderTiles(data) {
  const synced = data.coverage.prsSynced > 0;
  $("an-tiles").replaceChildren(...AN_TILES.map((tile) => anTile(tile, data.overview, synced)));
}

function anPanel(title, ...children) {
  const panel = el("section", "panel an-panel");
  const head = el("div", "panel-head");
  head.append(el("h3", "", title));
  panel.append(head, ...children);
  return panel;
}

function anRow(className, ...children) {
  const row = el("div", className);
  row.append(...children);
  return row;
}

function anItem(className, ...children) {
  const item = el("li", className);
  item.append(...children);
  return item;
}

function anEmpty(text) {
  return el("p", "an-empty", text);
}

function anCell(tag, content, className) {
  const cell = el(tag, className);
  cell.classList.toggle("none", content === 0 || content === AN_NONE);
  cell.append(content instanceof Node ? content : String(content));
  return cell;
}

function anTableRow(tag, cells, leftCount) {
  const tr = el("tr");
  tr.append(...cells.map((content, i) => anCell(tag, content, i < leftCount ? "" : "num")));
  return tr;
}

function anTable(headers, rows, leftCount = 1) {
  const table = el("table", "an-table");
  const head = el("thead");
  head.append(anTableRow("th", headers, leftCount));
  const body = el("tbody");
  body.append(...rows.map((cells) => anTableRow("td", cells, leftCount)));
  table.append(head, body);
  return anRow("an-scroll", table);
}

function anListTable(headers, rows, emptyText, leftCount) {
  return rows.length ? anTable(headers, rows, leftCount) : anEmpty(emptyText);
}

function anDetails(headers, rows) {
  const details = el("details", "an-details");
  details.append(el("summary", "", "Show as a table"), anTable(headers, rows));
  return details;
}

function anFacts(pairs) {
  const list = el("dl", "an-facts");
  list.append(...pairs.map(([name, value]) => anRow("an-fact", el("dt", "", name), el("dd", "", value))));
  return list;
}

function anSwatch(color) {
  const swatch = el("span", "an-swatch");
  swatch.style.background = color;
  swatch.setAttribute("aria-hidden", "true");
  return swatch;
}

function anLegend(series) {
  const list = el("ul", "an-legend");
  list.append(...series.map((s) => anItem("an-key", anSwatch(s.color), el("span", "", s.label))));
  return list;
}

function anNiceTop(max) {
  const size = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 4, 6, 8, 10].find((step) => step * size >= max) * size;
}

function anPointTotal(point, series) {
  return anSum(series.map((s) => point.values[s.key]));
}

function anColumn(point, series, top) {
  const column = el("div", "an-col");
  const total = anPointTotal(point, series);
  column.style.height = `${(total / top) * 100}%`;
  for (const s of series.filter((item) => point.values[item.key] > 0)) {
    const segment = el("span", "an-seg");
    segment.style.flex = `${(point.values[s.key] / total) * 100} 1 0px`;
    segment.style.background = s.color;
    column.append(segment);
  }
  return column;
}

function anTipLine(label, text, color) {
  const line = el("div", "an-tip-line");
  if (color) line.append(anSwatch(color));
  line.append(el("span", "", label), el("b", "", text));
  return line;
}

function anTipLines(point, spec) {
  const lines = spec.series.map((s) => anTipLine(s.label, spec.format(point.values[s.key]), s.color));
  if (spec.series.length > 1) lines.push(anTipLine("Total", spec.format(anPointTotal(point, spec.series))));
  return [el("p", "an-tip-head", point.tip), ...lines];
}

function anPlaceTip(plot, slot, tip) {
  const half = tip.offsetWidth / 2;
  const center = slot.offsetLeft + slot.offsetWidth / 2;
  tip.style.left = `${Math.min(plot.clientWidth - half, Math.max(half, center))}px`;
}

function anTipControl(plot, slots, tip, spec) {
  const control = { current: slots.length - 1 };
  control.hide = () => {
    tip.hidden = true;
    for (const slot of slots) slot.classList.remove("on");
  };
  control.show = (index) => {
    control.hide();
    control.current = index;
    slots[index].classList.add("on");
    tip.replaceChildren(...anTipLines(spec.points[index], spec));
    tip.hidden = false;
    anPlaceTip(plot, slots[index], tip);
  };
  return control;
}

function anStepTip(event, control, last) {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!step) return;
  event.preventDefault();
  control.show(Math.min(last, Math.max(0, control.current + step)));
}

function anBindPlot(plot, slots, control) {
  slots.forEach((slot, i) => slot.addEventListener("pointerenter", () => control.show(i)));
  plot.addEventListener("pointerleave", control.hide);
  plot.addEventListener("blur", control.hide);
  plot.addEventListener("focus", () => control.show(control.current));
  plot.addEventListener("keydown", (event) => anStepTip(event, control, slots.length - 1));
}

function anPlot(spec, top) {
  const plot = el("div", "an-plot");
  const tip = el("div", "an-tip");
  tip.hidden = true;
  tip.setAttribute("role", "status");
  const slots = spec.points.map((point) => anRow("an-slot", anColumn(point, spec.series, top)));
  anBindPlot(plot, slots, anTipControl(plot, slots, tip, spec));
  plot.tabIndex = 0;
  plot.setAttribute("role", "group");
  plot.setAttribute("aria-label", `${spec.title}. Use left and right arrows to read each column.`);
  plot.append(...slots, tip);
  return plot;
}

function anScaleMarks(spec, top) {
  const whole = spec.whole && top < 2;
  return whole ? [top, 0] : [top, top / 2, 0];
}

function anScale(spec, top) {
  const scale = el("div", "an-scale");
  for (const mark of anScaleMarks(spec, top)) {
    const label = el("span", "", spec.format(mark));
    label.style.bottom = `${(mark / top) * 100}%`;
    scale.append(label);
  }
  return scale;
}

function anSeriousText(category) {
  return category.serious ? `${category.count} (${category.serious} serious)` : String(category.count);
}

function anAxisPicks(points) {
  const all = points.map((_, i) => i);
  if (points.length <= 6) return all;
  return [0, Math.floor((points.length - 1) / 2), points.length - 1];
}

function anAxisLabel(points, index) {
  const label = el("span", "", points[index].label);
  if (points.length > 6 && index === points.length - 1) {
    label.className = "last";
    label.style.right = "0";
    return label;
  }
  label.style.left = `${((index + 0.5) / points.length) * 100}%`;
  return label;
}

function anAxis(points) {
  const axis = el("div", "an-axis");
  axis.append(...anAxisPicks(points).map((index) => anAxisLabel(points, index)));
  return axis;
}

function anChartTable(spec) {
  const several = spec.series.length > 1;
  const headers = [spec.pointName, ...spec.series.map((s) => s.label)];
  if (several) headers.push("Total");
  const rows = spec.points.map((point) => {
    const cells = [point.tip, ...spec.series.map((s) => spec.format(point.values[s.key]))];
    if (several) cells.push(spec.format(anPointTotal(point, spec.series)));
    return cells;
  });
  return anDetails(headers, rows);
}

function anColumnChart(spec) {
  const figure = el("figure", "an-chart");
  figure.append(el("figcaption", "", spec.title));
  const max = Math.max(0, ...spec.points.map((p) => anPointTotal(p, spec.series)));
  if (max <= 0) {
    figure.append(anEmpty(spec.empty));
    return figure;
  }
  const top = anNiceTop(max);
  if (spec.series.length > 1 && !spec.countsAbove) figure.append(anLegend(spec.series));
  figure.append(anRow("an-frame", anScale(spec, top), anPlot(spec, top)), anAxis(spec.points), anChartTable(spec));
  return figure;
}

function anTimePoints(buckets, bucket, valuesOf) {
  return buckets.map((b) => {
    const label = dayName(b.day);
    const tip = bucket === "week" ? `Week of ${label}` : label;
    return { label, tip, values: valuesOf(b) };
  });
}

function anTimeChart(title, buckets, data, series, options) {
  return anColumnChart({
    title,
    series,
    points: anTimePoints(buckets, data.bucket, options.valuesOf),
    pointName: data.bucket === "week" ? "Week (UTC)" : "Day (UTC)",
    format: options.format || String,
    whole: !options.format,
    empty: options.empty,
    countsAbove: options.countsAbove,
  });
}

function anBar(item, max) {
  const fill = el("span", "an-fill");
  fill.style.width = `${max > 0 ? (item.value / max) * 100 : 0}%`;
  if (item.color) fill.style.background = item.color;
  const top = anRow("an-bar-top", el("span", "an-bar-label", item.label), el("span", "an-bar-text", item.text));
  const row = el("li", "an-bar");
  row.append(top, anRow("an-track", fill));
  return row;
}

function anBars(items, emptyText, name) {
  if (!items.some((item) => item.value > 0)) return [anEmpty(emptyText)];
  const max = Math.max(...items.map((item) => item.value));
  const list = el("ul", "an-bars");
  list.append(...items.map((item) => anBar(item, max)));
  return [list, anDetails([name, "Value"], items.map((item) => [item.label, item.text]))];
}

function anCounts(series, counts) {
  const total = anSum(series.map((s) => counts[s.key]));
  const list = el("dl", "an-counts");
  list.append(...series.map((s) => {
    const term = el("dt");
    term.append(anSwatch(s.color), s.label);
    const share = anRatio(counts[s.key], total);
    return anRow("an-count", term, el("dd", "an-value", counts[s.key]), el("dd", "an-note", anShow(share, percent)));
  }));
  return list;
}

function anSeverityChart(title, data, series) {
  return anTimeChart(title, data.reviews.buckets, data, series, {
    valuesOf: (b) => b.severity,
    empty: "No comments in this period.",
    countsAbove: true,
  });
}

function anNoHistory(coverage) {
  const box = el("div", "an-nodata");
  const why = coverage.prsKnown ? "Foreman loads older pull requests a few at a time. Check back soon." : "Numbers appear once a pull request is opened.";
  box.append(el("strong", "", "No GitHub history yet"), el("span", "", why));
  return box;
}

function anReviewSummary(reviews) {
  return anFacts([
    ["All comments", reviews.total],
    ["Resolved", reviews.resolved],
    ["Open", reviews.open],
    ["Outdated", reviews.outdated],
    ["Resolved share", anShare(reviews.resolvedShare)],
  ]);
}

function anRabbitPanel(data) {
  const rabbit = data.reviews.coderabbit;
  const note = `${many(rabbit.comments, "comment")} on ${many(rabbit.prs, "pull request")}, ${anShow(rabbit.perPr, (n) => n.toFixed(1))} per pull request.`;
  return anPanel("CodeRabbit comments", el("p", "an-note", note), anCounts(AN_CODERABBIT, rabbit.severity), anSeverityChart("CodeRabbit comments over time", data, AN_CODERABBIT));
}

function anOthersPanel(data) {
  return anPanel("Other reviewers", anCounts(AN_OTHERS, data.reviews.severity), anSeverityChart("Other comments over time", data, AN_OTHERS));
}

function anReviewerPanel(reviewers) {
  const headers = ["Reviewer", "Comments", ...AN_SEVERITIES.map((s) => s.label), "Resolved", "PRs"];
  const rows = reviewers.map((r) => [r.login, r.comments, ...AN_SEVERITIES.map((s) => r.severity[s.key]), anShare(r.resolvedShare), r.prs]);
  return anPanel("By reviewer", anListTable(headers, rows, "No reviewers in this period."));
}

function anCategoryPanel(categories) {
  const items = categories.map((c) => ({ label: c.name, value: c.count, text: anSeriousText(c) }));
  return anPanel("What CodeRabbit complains about", ...anBars(items, "No CodeRabbit comments in this period.", "Category"));
}

function anRepoPanel(repos) {
  const headers = ["Repo", "PRs", "Comments", "Per PR", ...AN_SEVERITIES.map((s) => s.label)];
  const rows = repos.map((r) => [anShortRepo(r.repo), r.prs, r.comments, anShow(r.perPr, (n) => n.toFixed(1)), ...AN_SEVERITIES.map((s) => r.severity[s.key])]);
  return anPanel("By repo", anListTable(headers, rows, "No comments in this period."));
}

function anFilePanel(files) {
  const rows = files.map((f) => [el("span", "an-path", f.path), anShortRepo(f.repo), f.comments, f.serious]);
  return anPanel("Files with the most comments", anListTable(["File", "Repo", "Comments", "Serious"], rows, "No file comments in this period.", 2));
}

function anRenderReviews(data) {
  const body = $("an-reviews");
  if (!data.coverage.prsSynced) {
    body.replaceChildren(anNoHistory(data.coverage));
    return;
  }
  const reviews = data.reviews;
  body.replaceChildren(
    anReviewSummary(reviews),
    anRow("an-cols", anRabbitPanel(data), anOthersPanel(data)),
    anReviewerPanel(reviews.reviewers),
    anRepoPanel(reviews.repos),
    anRow("an-half", anCategoryPanel(reviews.coderabbit.categories), anFilePanel(reviews.files)),
  );
}

function anVerdictPanel(github) {
  const v = github.verdicts;
  const counts = anFacts([["Approved", v.approved], ["Changes requested", v.changesRequested], ["Commented", v.commented], ["Dismissed", v.dismissed]]);
  const rows = github.reviewers.map((r) => [r.login, r.approved, r.changesRequested, r.commented]);
  return anPanel("Reviews by verdict", counts, anListTable(["Reviewer", "Approved", "Changes requested", "Commented"], rows, "No reviews in this period."));
}

function anCheckPanel(data) {
  const github = data.github;
  const summary = anFacts([["Check runs", github.checkRuns], ["Passed", anShare(github.checkPassShare)]]);
  const chart = anTimeChart("Checks over time", github.checkBuckets, data, AN_CHECK_SERIES, {
    valuesOf: (b) => b,
    empty: "No checks in this period.",
  });
  const rows = github.checks.map((c) => [c.name, c.runs, c.failed, anShare(c.passShare), anShow(c.medianSeconds, anSecondsText)]);
  return anPanel("Checks", summary, chart, anListTable(["Check", "Runs", "Failed", "Passed", "Typical time"], rows, "No checks in this period."));
}

function anPrPanel(github) {
  const prs = github.prs;
  return anPanel("Pull requests", anFacts([
    ["Opened", prs.opened],
    ["Merged", prs.merged],
    ["Closed", prs.closed],
    ["Time to first review", anHours(prs.medianHoursToFirstReview)],
    ["Time to merge", anHours(prs.medianHoursToMerge)],
    ["Typical size", anShow(prs.medianLinesChanged, (n) => `${Math.round(n)} lines`)],
    ["First push passed all checks", anShare(github.firstPushPassShare)],
  ]));
}

function anRenderGithub(data) {
  const body = $("an-github");
  if (!data.coverage.prsSynced) {
    body.replaceChildren(anNoHistory(data.coverage));
    return;
  }
  body.replaceChildren(anRow("an-half", anVerdictPanel(data.github), anPrPanel(data.github)), anCheckPanel(data));
}

function anKindLabel(key) {
  const kind = AN_KINDS.find((k) => k.key === key);
  return kind ? kind.label : anTidy(key);
}

function anKindPanel(kinds) {
  const rows = kinds.map((k) => [anKindLabel(k.kind), k.runs, k.done, k.failed, k.stopped, k.other, money(k.costUsd), anShow(k.medianMinutes, anMinutesText)]);
  return anPanel("Outcomes by kind", anListTable(["Kind", "Runs", "Done", "Failed", "Stopped", "Other", "Cost", "Typical time"], rows, "No runs in this period."));
}

function anSpendItems(rows, labelOf) {
  return rows.map((row) => ({ label: labelOf(row), value: row.costUsd, text: `${money(row.costUsd)}, ${many(row.calls, "call")}` }));
}

function anStepItems(phases) {
  const steps = new Map();
  for (const p of phases) {
    const step = steps.get(p.phase) || { phase: p.phase, costUsd: 0, calls: 0, models: [] };
    step.costUsd += p.costUsd;
    step.calls += p.calls;
    step.models.push(p.model);
    steps.set(p.phase, step);
  }
  const rows = [...steps.values()].sort((a, b) => b.costUsd - a.costUsd);
  return anSpendItems(rows, (s) => `${anTidy(s.phase)} (${s.models.join(", ")})`);
}

function anSpendPanels(agent) {
  const models = anSpendItems(agent.models, (m) => m.model);
  const steps = anStepItems(agent.phases);
  return anRow(
    "an-half",
    anRow(
      "an-stack",
      anPanel("Spend by model", ...anBars(models, "No model spend in this period.", "Model")),
      anTriggerPanel(agent.triggers),
    ),
    anPanel("Spend by step", ...anBars(steps, "No step spend in this period.", "Step")),
  );
}

function anToolPanel(tools) {
  const rows = tools.map((t) => [t.tool, t.calls, t.errors, percent(t.errors / t.calls)]);
  return anPanel("Tools used", anListTable(["Tool", "Calls", "Errors", "Error rate"], rows, "No tool calls in this period."));
}

function anTriggerPanel(triggers) {
  const items = triggers.map((t) => ({ label: AN_TRIGGERS[t.kind] || anTidy(t.kind), value: t.count, text: String(t.count) }));
  return anPanel("Why fix rounds started", ...anBars(items, "No fix rounds in this period.", "Reason"));
}

function anSupervisorPanel(agent) {
  const v = agent.verdicts;
  const s = agent.signals;
  return anPanel(
    "Supervisor",
    el("p", "an-note", "How it judged runs"),
    anFacts([["Good", v.good], ["Mixed", v.mixed], ["Poor", v.poor]]),
    el("p", "an-note", "Signals it raised"),
    anFacts([["Info", s.info], ["Watch", s.watch], ["Warn", s.warn], ["Stop", s.stop], ["Runs it stopped", s.stoppedRuns]]),
  );
}

function anFailure(failure) {
  const item = el("li", "an-item");
  const meta = [failure.ticket, failure.at ? dayName(failure.at.slice(0, 10)) : null].filter(Boolean).join(", ");
  const text = el("div", "an-item-text");
  text.append(el("p", "", failure.detail), el("p", "an-note", meta));
  item.append(el("span", "an-times", many(failure.count, "time")), text);
  if (failure.lastRun) item.append(anButton("Open run", "ghost small", () => openRun(failure.lastRun)));
  return item;
}

function anFailurePanel(failures) {
  if (!failures.length) return anPanel("Why runs failed", anEmpty("No failed runs in this period."));
  const list = el("ul", "an-list");
  list.append(...failures.map(anFailure));
  return anPanel("Why runs failed", list);
}

function anGuardPanel(blocks) {
  if (!blocks.length) return anPanel("Blocked by a limit", anEmpty("Nothing was blocked in this period."));
  const list = el("ul", "an-list");
  list.append(...blocks.map((b) => anItem("an-item", el("span", "an-times", many(b.count, "time")), el("span", "an-item-text", anTidy(b.kind)))));
  return anPanel("Blocked by a limit", list);
}

function anRenderAgent(agent) {
  const data = analytics.data;
  const summary = anFacts([
    ["Runs", agent.runs],
    ["Spend", money(agent.costUsd)],
    ["Succeeded", anShare(agent.successShare)],
    ["Typical run", anShow(agent.medianMinutes, anMinutesText)],
  ]);
  const runs = anTimeChart("Runs over time", agent.buckets, data, AN_KINDS, {
    valuesOf: (b) => b,
    empty: "No runs in this period.",
  });
  const spend = anTimeChart("Spend over time", agent.costBuckets, data, AN_KINDS, {
    valuesOf: (b) => b,
    format: money,
    empty: "No spend in this period.",
  });
  $("an-agent").replaceChildren(
    summary,
    anRow("an-half", anPanel("Runs", runs), anPanel("Spend", spend)),
    anKindPanel(agent.kinds),
    anSpendPanels(agent),
    anRow("an-half", anToolPanel(agent.tools), anRow("an-stack", anSupervisorPanel(agent), anGuardPanel(agent.guardBlocks))),
    anFailurePanel(agent.failures),
  );
}

function anFunnelPanel(funnel) {
  const steps = [["Started", funnel.started], ["PR opened", funnel.prOpened], ["Merged", funnel.merged]];
  const items = steps.map(([label, value]) => ({ label, value, text: `${value}, ${anShare(anRatio(value, funnel.started))}` }));
  return anPanel("From start to merge", ...anBars(items, "No tickets started in this period.", "Step"));
}

function anTimesPanel(flow) {
  return anPanel("Typical times", anFacts([
    ["Start to PR", anHours(flow.medianHoursToPr)],
    ["PR to merge", anHours(flow.medianHoursPrToMerge)],
    ["Start to merge", anHours(flow.medianHoursToMerge)],
  ]));
}

function anRoundsPanel(rounds) {
  const points = rounds.map((r) => ({
    label: r.rounds,
    tip: r.rounds === "1" ? "1 fix round" : `${r.rounds} fix rounds`,
    values: { tickets: r.tickets },
  }));
  const chart = anColumnChart({
    title: "Merged tickets by number of fix rounds",
    series: [{ key: "tickets", label: "Tickets", color: "var(--c-ticket)" }],
    points,
    pointName: "Fix rounds",
    format: String,
    whole: true,
    empty: "No merged tickets in this period.",
  });
  return anPanel("Fix rounds per merged ticket", chart);
}

function anQuestionPanel(questions) {
  return anPanel("Questions", anFacts([
    ["Asked", questions.asked],
    ["Answered", questions.answered],
    ["Waiting", questions.waiting],
    ["Typical time to answer", anHours(questions.medianHoursToAnswer)],
  ]));
}

function anStagingPanel(staging) {
  const rows = [["Before merge", staging.beforeMerge], ["After merge", staging.afterMerge]].map(([when, s]) => [when, s.passed, s.failed, s.skipped]);
  return anPanel("Staging checks", anTable(["When", "Passed", "Failed", "Skipped"], rows));
}

function anRenderProcess(flow) {
  $("an-process").replaceChildren(
    anRow("an-half", anFunnelPanel(flow.funnel), anRoundsPanel(flow.rounds)),
    anRow("an-thirds", anTimesPanel(flow), anQuestionPanel(flow.questions), anStagingPanel(flow.staging)),
  );
}

function anCompare(a, b, direction) {
  if (anMissing(a) || anMissing(b)) return Number(anMissing(a)) - Number(anMissing(b));
  if (typeof a === "number") return (a - b) * direction;
  return String(a).localeCompare(String(b), undefined, { numeric: true }) * direction;
}

function anSortedTickets() {
  const rows = [...analytics.data.tickets];
  if (!analytics.sort) return rows;
  const column = AN_TICKET_COLUMNS.find((c) => c.key === analytics.sort.key);
  return rows.sort((a, b) => anCompare(column.value(a), column.value(b), analytics.sort.direction));
}

function anSortBy(column) {
  const same = analytics.sort && analytics.sort.key === column.key;
  const first = column.left ? 1 : -1;
  analytics.sort = { key: column.key, direction: same ? -analytics.sort.direction : first };
  anMarkSort();
  anRenderTicketRows();
}

function anSortState(key) {
  if (!analytics.sort || analytics.sort.key !== key) return "none";
  return analytics.sort.direction > 0 ? "ascending" : "descending";
}

function anMarkSort() {
  for (const th of $("an-tickets").querySelectorAll("th[data-key]")) th.setAttribute("aria-sort", anSortState(th.dataset.key));
}

function anSortHeader(column) {
  const th = el("th", column.left ? "" : "num");
  th.dataset.key = column.key;
  th.scope = "col";
  th.append(anButton(column.label, "an-sort", () => anSortBy(column)));
  return th;
}

function anTicketName(ticket) {
  const box = el(ticket.runId ? "button" : "div", ticket.runId ? "an-ticket" : "an-ticket plain");
  if (ticket.runId) {
    box.type = "button";
    box.addEventListener("click", () => openRun(ticket.runId));
  }
  box.append(el("span", "an-ticket-id", ticket.ticket), el("span", "an-ticket-title", ticket.title));
  return box;
}

function anTicketCells(t) {
  return [
    anTicketName(t),
    AN_STATES[t.state] || anTidy(t.state),
    money(t.costUsd),
    t.rounds,
    t.comments,
    t.serious,
    t.failedChecks,
    AN_STAGING[t.staging] || AN_NONE,
    anHours(t.hoursToMerge),
  ];
}

function anRenderTicketRows() {
  const all = anSortedTickets();
  const shown = analytics.showAll ? all : all.slice(0, AN_PAGE_ROWS);
  $("an-ticket-rows").replaceChildren(...shown.map((t) => {
    const tr = el("tr");
    tr.append(...anTicketCells(t).map((content, i) => anCell("td", content, AN_TICKET_COLUMNS[i].left ? "" : "num")));
    return tr;
  }));
}

function anShowAll(event) {
  analytics.showAll = true;
  event.currentTarget.hidden = true;
  anRenderTicketRows();
}

function anTicketTable() {
  const table = el("table", "an-table an-tickets");
  const head = el("thead");
  const row = el("tr");
  row.append(...AN_TICKET_COLUMNS.map(anSortHeader));
  head.append(row);
  const body = el("tbody");
  body.id = "an-ticket-rows";
  table.append(head, body);
  return anRow("an-scroll", table);
}

function anRenderTickets() {
  const count = analytics.data.tickets.length;
  const box = $("an-tickets");
  $("an-csv").hidden = !count;
  $("an-csv").onclick = anDownload;
  if (!count) {
    box.replaceChildren(anEmpty("No tickets in this period."));
    return;
  }
  const more = anButton(`Show all ${count}`, "ghost small an-more", anShowAll);
  more.hidden = analytics.showAll || count <= AN_PAGE_ROWS;
  box.replaceChildren(anRow("panel an-panel", anTicketTable(), more));
  anMarkSort();
  anRenderTicketRows();
}

function anCsvCell(value) {
  let text = anMissing(value) ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function anCsvText(tickets) {
  const headers = ["Ticket", "Title", "State", "Cost USD", "Rounds", "Comments", "Serious", "Failed checks", "Staging", "Hours to merge", "Repos", "Pull requests"];
  const rows = tickets.map((t) => [t.ticket, t.title, AN_STATES[t.state], t.costUsd, t.rounds, t.comments, t.serious, t.failedChecks, AN_STAGING[t.staging], t.hoursToMerge, t.repos.join(" "), t.prs.join(" ")]);
  return [headers, ...rows].map((row) => row.map(anCsvCell).join(",")).join("\r\n");
}

function anDownload() {
  const url = URL.createObjectURL(new Blob([anCsvText(anSortedTickets())], { type: "text/csv;charset=utf-8" }));
  const link = el("a");
  link.href = url;
  link.download = "foreman-tickets.csv";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
