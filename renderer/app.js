"use strict";

const api = window.releaseBoard;

const state = {
  board: null,
  config: null,
  view: "overview",
  taskRoot: "",
  tasks: {},
  compareRoot: "",
  compareOrigin: "main",
  compareData: null,
  compareLoading: false,
  compareError: "",
  pipelineData: null,
  pipelineLoading: false,
  stoppedPipelines: new Set(),
  repairPreviewing: false,
  repairPrompted: new Set(),
  resignPreviewing: false,
  tagStatus: {},
  tagStatusLoading: {},
  stateUsage: null,
  stateLoading: false,
  gitRefreshing: false,
  userNavigated: false,
  loading: [],
  loadingTimer: null,
  timer: null,
  gitTimer: null,
  pipelineTimer: null,
  compareTimer: null,
};

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text instanceof Node) node.append(text);
  else if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function pill(text, kind = "") {
  return h("span", `pill ${kind}`.trim(), text);
}

function statusKind(value) {
  const text = String(value || "").toLowerCase();
  if (["published", "built", "clean", "ok", "pass", "true"].includes(text)) return "good";
  if (["building", "pending", "uploaded", "warning", "warn"].includes(text)) return "warn";
  if (["failed", "error", "blocked", "missing", "deleted"].includes(text)) return "bad";
  return "";
}

function launchpadLabel(value) {
  return String(value || "").toLowerCase() === "missing" ? "unpublished" : value;
}

function worktreeHealth(root) {
  if (!root || !root.isGit) return "bad";
  return root.clean ? "good" : "warn";
}

function syncHealth(root) {
  if (!root || !root.isGit) return "bad";
  if (!root.upstream) return "warn";
  if (root.ahead || root.behind) return "warn";
  if (root.branches?.diverged?.includes(root.branch)) return "warn";
  return "good";
}

function syncBadge(root) {
  if (!root?.isGit) return null;
  if (!root.upstream) return { text: "no upstream", kind: "warn" };
  const parts = [];
  if (root.ahead) parts.push(`ahead ${root.ahead}`);
  if (root.behind) parts.push(`behind ${root.behind}`);
  if (!parts.length) return null;
  return { text: parts.join(" · "), kind: "warn" };
}

let noticeTimer = null;

function notice(message, error = false) {
  const node = document.getElementById("notice");
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  node.textContent = message || "";
  node.classList.toggle("hidden", !message);
  node.classList.toggle("error", Boolean(error));
  if (message) {
    noticeTimer = setTimeout(
      () => {
        node.classList.add("hidden");
        node.textContent = "";
        noticeTimer = null;
      },
      error ? 6500 : 4000
    );
  }
}

function renderLoading() {
  const node = document.getElementById("loading");
  if (!node) return;
  const active = state.loading.length > 0;
  node.classList.toggle("hidden", !active);
  node.setAttribute("aria-busy", String(active));
  const main = document.querySelector(".main");
  if (main) main.setAttribute("aria-busy", String(active));
  const text = document.getElementById("loading-text");
  if (text) text.textContent = state.loading[state.loading.length - 1] || "Loading…";
}

function beginLoading(message = "Loading…") {
  state.loading.push(message);
  if (state.loading.length === 1) {
    state.loadingTimer = setTimeout(() => {
      state.loadingTimer = null;
      renderLoading();
    }, 150);
  } else {
    renderLoading();
  }
}

function endLoading() {
  if (!state.loading.length) return;
  state.loading.pop();
  if (!state.loading.length && state.loadingTimer) {
    clearTimeout(state.loadingTimer);
    state.loadingTimer = null;
  }
  renderLoading();
}

const STALE_TAG_RE = /release tag v\S+ does not point at HEAD/;
const TAG_MESSAGE_RE = /release tag v\S+/;

let dialogState = null;

function dialogOpen() {
  const root = document.getElementById("dialog-root");
  return Boolean(root && root.firstChild);
}

function closeDialog() {
  const root = document.getElementById("dialog-root");
  if (!root || !root.firstChild) return;
  if (dialogState?.onKey) document.removeEventListener("keydown", dialogState.onKey);
  const previousFocus = dialogState?.previousFocus;
  root.replaceChildren();
  dialogState = null;
  if (previousFocus && typeof previousFocus.focus === "function") previousFocus.focus();
}

function openDialog({ title, message, items = [], itemsLabel = "Changed files", confirmLabel = "Continue", onConfirm }) {
  closeDialog();
  const root = document.getElementById("dialog-root");
  if (!root) return;
  const backdrop = h("div", "dialog-backdrop");
  const dialog = h("div", "dialog");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute("aria-labelledby", "dialog-title");

  const heading = h("h2", "", title);
  heading.id = "dialog-title";
  dialog.append(heading);
  if (message) dialog.append(h("p", "dialog-message", message));
  if (items.length) {
    dialog.append(h("div", "dialog-list-title", itemsLabel));
    const list = h("ul", "dialog-list");
    for (const item of items) list.append(h("li", "", item));
    dialog.append(list);
  }

  const actions = h("div", "dialog-actions");
  const cancel = button("Cancel", "ghost", closeDialog);
  const confirm = button(confirmLabel, "primary", () => {
    closeDialog();
    onConfirm?.();
  });
  actions.append(cancel, confirm);
  dialog.append(actions);
  backdrop.append(dialog);

  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) closeDialog();
  });
  const onKey = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeDialog();
    }
  };
  document.addEventListener("keydown", onKey);
  dialogState = { onKey, previousFocus: document.activeElement };
  root.replaceChildren(backdrop);
  requestAnimationFrame(() => cancel.focus());
}

function setView(view, fromUser = false) {
  state.view = view;
  if (fromUser) state.userNavigated = true;
  document.querySelectorAll(".nav-item").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  document.querySelectorAll(".view").forEach((section) => {
    section.classList.toggle("hidden", section.id !== `view-${view}`);
  });
  renderView(view);
  if (view === "tasks") loadPipelineStatus();
  if (view === "compare" && state.compareRoot) loadCompare(state.compareRoot, true);
}

function renderSidebar() {
  const footer = document.getElementById("app-about");
  if (!footer) return;
  const version = state.config?.version || "";
  const link = h("a", "about-version", version);
  link.href = "https://github.com/scripting-drafts/Release-Board";
  link.title = version ? `About Release Board ${version}` : "About Release Board";
  link.addEventListener("click", async (event) => {
    event.preventDefault();
    const result = await api.about();
    if (!result.ok) notice(result.error || "could not open the project page", true);
  });
  clear(footer);
  footer.append(link);
}

function kv(rows) {
  const list = h("dl", "kv");
  for (const [key, value] of rows) {
    list.append(h("dt", "", key));
    const dd = h("dd", "");
    if (value instanceof Node) dd.append(value);
    else dd.textContent = value ?? "—";
    list.append(dd);
  }
  return list;
}

function button(label, className, onClick) {
  const node = h("button", className, label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function clickable(node, handler, title = "") {
  node.classList.add("clickable");
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  if (title) node.title = title;
  node.addEventListener("click", handler);
  node.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handler(event);
    }
  });
  return node;
}

function externalLink(label, url) {
  const node = h("span", "link", label);
  node.addEventListener("click", () => {
    if (url) api.openUrl(url);
  });
  return node;
}

function addIssues(parent, errors, warnings) {
  for (const error of errors || []) parent.append(h("div", "issue bad", `ERROR · ${error}`));
  for (const warning of warnings || []) parent.append(h("div", "issue warn", `WARN · ${warning}`));
}

function renderOverview() {
  const node = document.getElementById("view-overview");
  clear(node);
  const board = state.board;
  if (!board) {
    if (!state.loading.length) {
      node.append(h("div", "card muted", "No release data yet."));
    }
    return;
  }

  const rootGrid = h("div", "grid two");
  for (const root of board.roots || []) {
    const card = h("div", "card");
    const head = h("div", "card-head");
    const left = h("div");
    left.append(h("h3", "", root.configuredName || root.name));
    left.append(h("div", "card-sub", root.path));
    const badges = h("div", "split");
    const rootState = !root.isGit
      ? "missing"
      : root.statusError
        ? "status error"
        : root.clean
          ? "clean"
          : `${root.dirty} dirty`;
    badges.append(pill(rootState, worktreeHealth(root)));
    const sync = syncBadge(root);
    if (sync) badges.append(pill(sync.text, sync.kind));
    head.append(left, badges);
    card.append(head);
    if (root.isGit) {
      const headNode = root.head || {};
      card.append(
        kv([
          ["Version", root.package?.version || "not packaged"],
          ["Branch", root.branch],
          ["Sync", `ahead ${root.ahead || 0} · behind ${root.behind || 0}`],
          ["HEAD", `${headNode.short || ""} ${headNode.subject || ""}`],
          ["Tags", (root.headTags || []).join(", ") || "—"],
        ])
      );
    } else {
      card.append(h("div", "issue bad", root.error || "not a Git repository"));
    }
    rootGrid.append(card);
  }
  node.append(rootGrid);

  const card = h("div", "card scroll-x");
  const table = h("table");
  const thead = h("thead");
  const hr = h("tr");
  for (const label of ["Package", "Series", "Expected", "Published", "Upload", "Build", "Commit", "Tag"]) {
    hr.append(h("th", "", label));
  }
  thead.append(hr);
  table.append(thead);
  const tbody = h("tbody");
  for (const row of board.rows || []) {
    const tr = h("tr");
    tr.append(h("td", "mono nowrap", row.package));
    const seriesCell = h("td", "nowrap");
    const seriesWrap = h("span", "split");
    seriesWrap.append(h("span", "", row.series));
    if (row.untested) seriesWrap.append(pill("untested", "warn"));
    seriesCell.append(seriesWrap);
    tr.append(seriesCell);
    tr.append(h("td", "mono nowrap", row.expectedVersion));
    tr.append(h("td", "mono nowrap", row.publishedVersion || "—"));
    tr.append(h("td", "nowrap", pill(row.uploadState, statusKind(row.uploadState))));
    tr.append(h("td", "nowrap", pill(row.buildState || row.state, statusKind(row.buildState || row.state))));
    const commitCell = h("td", "nowrap");
    if (row.traceOk) {
      commitCell.append(h("span", "mono", row.commitShort));
      if (!row.traceMatchesExpected && row.traceVersion) {
        commitCell.append(h("div", "small muted", `prev ${row.traceVersion}`));
      }
      commitCell.title = `${row.traceEvent || "release"} · ${row.traceVersion || ""} · recorded in the release ledger`;
    } else {
      commitCell.append(h("span", "mono muted", row.headShort || "—"));
      commitCell.append(h("div", "small muted", "unverified"));
      commitCell.title = "Local HEAD only; no release evidence";
    }
    tr.append(commitCell);
    tr.append(h("td", "mono nowrap", row.tag));
    tbody.append(tr);
  }
  table.append(tbody);
  card.append(table);
  node.append(card);
}

function renderGit() {
  const node = document.getElementById("view-git");
  clear(node);
  const board = state.board;
  if (!board) return;
  const toolbar = h("div", "toolbar");
  toolbar.append(
    button("Fetch remotes", "ghost", async () => {
      notice("Fetching remotes…");
      const result = await api.git({ fetch: true });
      if (!result.ok) notice(result.error || "fetch failed", true);
      else notice("");
      await refresh(false);
    })
  );
  toolbar.append(h("span", "muted small", "Fetches all remotes; inspection is read-only."));
  node.append(toolbar);

  const grid = h("div", "grid");
  for (const root of board.roots || []) {
    const card = h("div", "card scroll-x");
    const head = h("div", "card-head");
    const left = h("div");
    left.append(h("h3", "", root.configuredName || root.name));
    left.append(h("div", "card-sub", root.path));
    const badges = h("div", "split");
    badges.append(pill(root.isGit ? root.branch : "missing", syncHealth(root)));
    if (root.isGit) {
      badges.append(pill(root.clean ? "clean" : `${root.dirty} dirty`, worktreeHealth(root)));
    }
    head.append(left, badges);
    card.append(head);
    if (!root.isGit) {
      card.append(h("div", "issue bad", root.error || "not a Git repository"));
      grid.append(card);
      continue;
    }
    const branches = root.branches || {};
    const headNode = root.head || {};
    card.append(
      kv([
        ["Version", root.package?.version || "not packaged"],
        ["Remote", root.remote || "—"],
        ["Branch", `${root.branch} → ${root.upstream || "no upstream"}`],
        ["Ahead / behind", `+${root.ahead || 0} / -${root.behind || 0}`],
        ["HEAD", `${headNode.short || ""} · ${headNode.subject || ""}`],
        ["Tags at HEAD", (root.headTags || []).join(", ") || "—"],
      ])
    );
    const lists = h("div", "stack");
    if (branches.localOnly?.length) lists.append(h("div", "issue warn", `Local only: ${branches.localOnly.join(", ")}`));
    if (branches.remoteOnly?.length) lists.append(h("div", "issue", `Remote only: ${branches.remoteOnly.join(", ")}`));
    if (branches.diverged?.length) lists.append(h("div", "issue warn", `Diverged: ${branches.diverged.join(", ")}`));
    if (!lists.childElementCount) lists.append(h("div", "muted small", "All local branches match origin."));
    if (branches.details?.length) {
      const table = h("table");
      const thead = h("thead");
      const hr = h("tr");
      for (const label of ["Branch", "Local", "Remote", "Ahead", "Behind", "State"]) hr.append(h("th", "", label));
      thead.append(hr);
      table.append(thead);
      const tbody = h("tbody");
      for (const detail of branches.details) {
        const tr = h("tr");
        tr.append(h("td", "nowrap", detail.name));
        tr.append(h("td", "mono", detail.localSha || "—"));
        tr.append(h("td", "mono", detail.remoteSha || "—"));
        tr.append(h("td", "mono", detail.ahead ?? "—"));
        tr.append(h("td", "mono", detail.behind ?? "—"));
        tr.append(h("td", "", pill(detail.status, detail.status === "in-sync" ? "good" : detail.status === "diverged" ? "warn" : "")));
        tbody.append(tr);
      }
      table.append(tbody);
      lists.append(table);
    }
    card.append(lists);
    grid.append(card);
  }
  node.append(grid);
}

function compareStatusKind(status) {
  if (status === "A" || status === "C") return "good";
  if (status === "M" || status === "T" || status === "U") return "warn";
  if (status === "D") return "bad";
  if (status === "R") return "info";
  return "";
}

function fileLabel(count) {
  return count === 1 ? "1 file" : `${count} files`;
}

function countTreeFiles(nodes) {
  return (nodes || []).reduce((total, node) => {
    return total + (node.type === "dir" ? countTreeFiles(node.children) : 1);
  }, 0);
}

function renderFileTree(nodes, depth = 0, onFile = null) {
  const box = h("div", "file-tree");
  for (const node of nodes || []) {
    if (node.type === "dir") {
      const details = h("details", "tree-dir");
      if (depth < 1) details.open = true;
      const summary = h("summary", "tree-dir-row");
      summary.append(h("span", "mono tree-name", `${node.name}/`));
      summary.append(h("span", "muted small", fileLabel(countTreeFiles(node.children))));
      summary.addEventListener("click", (event) => event.stopPropagation());
      details.append(summary, renderFileTree(node.children, depth + 1, onFile));
      box.append(details);
    } else {
      const row = h("div", "tree-file");
      row.append(pill(node.status, compareStatusKind(node.status)));
      const name = h("span", "mono tree-name", node.name);
      name.title = node.path;
      row.append(name);
      if (node.oldPath) row.append(h("span", "muted small", `← ${node.oldPath}`));
      row.append(h("span", "muted small tree-path", node.path));
      if (onFile) {
        clickable(
          row,
          (event) => {
            event.stopPropagation();
            onFile(node.path);
          },
          `Open ${node.path} diff in Zed`
        );
      }
      box.append(row);
    }
  }
  return box;
}

function compareRefCard(label, ref, extra, onOpen = null) {
  const card = h("div", "card");
  const head = h("div", "card-head");
  const left = h("div");
  left.append(h("h3", "", label));
  left.append(h("div", "card-sub", ref?.ref || "not available"));
  head.append(left);
  if (ref?.available === false || !ref?.sha) {
    head.append(pill("unavailable", ""));
    card.append(head);
    card.append(h("div", "card-sub", ref?.warning || "No release tag for this repository."));
  } else {
    if (extra) head.append(extra);
    else head.append(pill(ref.short, "info"));
    card.append(head);
    card.append(
      kv([
        ["Commit", ref.short],
        ["Subject", ref.subject || "—"],
        ["Date", ref.date || "—"],
      ])
    );
  }
  if (onOpen) {
    clickable(card, (event) => {
      event.stopPropagation();
      onOpen();
    }, "Open the three source trees in Zed");
  }
  return card;
}

function renderCompare() {
  const node = document.getElementById("view-compare");
  clear(node);
  const roots = state.config?.roots || [];
  if (!roots.length) {
    node.append(h("div", "card muted", "No roots configured."));
    return;
  }
  if (!state.compareRoot || !roots.some((root) => root.path === state.compareRoot)) {
    state.compareRoot = roots[0].path;
    state.compareData = null;
    state.compareError = "";
  }

  const toolbar = h("div", "toolbar");
  const label = h("label", "field");
  label.append(h("span", "", "Project root"));
  const select = h("select");
  for (const root of roots) {
    const option = h("option", "", `${root.name} · ${root.path}`);
    option.value = root.path;
    select.append(option);
  }
  select.value = state.compareRoot;
  select.addEventListener("change", () => {
    state.compareRoot = select.value;
    state.compareData = null;
    state.compareError = "";
    renderCompare();
  });
  label.append(select);
  toolbar.append(label);

  const originLabel = h("label", "field");
  originLabel.append(h("span", "", "Origin branch"));
  const originSelect = h("select");
  const remoteRoot = (state.board?.roots || []).find((root) => root.path === state.compareRoot);
  const branches = new Set(["main"]);
  for (const branch of remoteRoot?.branches?.remote || []) {
    if (branch.name) branches.add(branch.name);
  }
  for (const branch of [...branches].sort()) {
    const option = h("option", "", branch);
    option.value = branch;
    originSelect.append(option);
  }
  if (!branches.has(state.compareOrigin)) state.compareOrigin = "main";
  originSelect.value = state.compareOrigin;
  originSelect.addEventListener("change", () => {
    state.compareOrigin = originSelect.value;
    state.compareData = null;
    state.compareError = "";
    renderCompare();
  });
  originLabel.append(originSelect);
  toolbar.append(originLabel);

  node.append(toolbar);

  if (state.compareLoading) {
    node.append(h("div", "card muted", "Comparing local, origin and released trees…"));
    return;
  }
  if (state.compareError) {
    node.append(h("div", "card issue bad", state.compareError));
    return;
  }
  if (!state.compareData) {
    loadCompare(state.compareRoot);
    return;
  }

  const data = state.compareData;
  if (data.warnings?.length) {
    const noticeCard = h("div", "card");
    for (const warning of data.warnings) noticeCard.append(h("div", "issue warn", warning));
    node.append(noticeCard);
  }

  const openSources = () => openCompareSources();
  const chain = h("div", "grid cards");
  chain.append(compareRefCard("Local Sources", data.refs.local, data.dirty ? pill("dirty", "warn") : null, openSources));
  chain.append(compareRefCard("Origin", data.refs.origin, null, openSources));
  chain.append(compareRefCard("Released Sources", data.refs.released, null, openSources));
  node.append(chain);

  data.comparisons.forEach((comparison, index) => {
    const card = h("div", "card");
    const head = h("div", "card-head");
    const left = h("div");
    left.append(h("h3", "", comparison.label));
    left.append(
      h(
        "div",
        "card-sub",
        `${comparison.from.ref} is ${comparison.ahead} ahead / ${comparison.behind} behind ${comparison.to.ref}`
      )
    );
    head.append(left, pill(fileLabel(comparison.fileCount), comparison.fileCount ? "info" : "good"));
    card.append(head);
    if (!comparison.files?.length) {
      card.append(h("div", "card-sub", "No differences."));
    } else {
      card.append(renderFileTree(comparison.tree, 0, (path) => openCompareFile(index, path)));
    }
    clickable(card, () => openCompareComparison(index), `Open ${comparison.label} in Zed`);
    node.append(card);
  });
}

async function openCompareSources() {
  const result = await api.compareSources({ root: state.compareRoot });
  if (!result.ok || !result.data) {
    notice(result.error || "could not open source trees", true);
    return;
  }
  const zed = result.data.zed || {};
  notice(zed.opened ? "Opened the three source trees in Zed." : zed.message || "No source trees to open.");
}

async function openCompareComparison(index) {
  const result = await api.compareComparison({ root: state.compareRoot, index });
  if (!result.ok || !result.data) {
    notice(result.error || "could not open comparison", true);
    return;
  }
  const zed = result.data.zed || {};
  notice(zed.opened ? "Opened comparison in Zed." : zed.message || "No differences to open.");
}

async function openCompareFile(index, path) {
  const result = await api.compareFile({ root: state.compareRoot, index, path });
  if (!result.ok || !result.data) {
    notice(result.error || "could not open file diff", true);
    return;
  }
  const zed = result.data.zed || {};
  notice(zed.opened ? `Opened ${path} in Zed.` : zed.message || "No file diff to open.");
}

function compareSignature(data) {
  if (!data) return "";
  return JSON.stringify({
    refs: Object.fromEntries(
      Object.entries(data.refs || {}).map(([key, ref]) => [key, [ref?.ref, ref?.sha, ref?.available]])
    ),
    comparisons: (data.comparisons || []).map((item) => [
      item.label,
      item.from?.sha,
      item.to?.sha,
      item.fileCount,
      item.ahead,
      item.behind,
      (item.files || []).map((file) => [file.path, file.status]),
    ]),
  });
}

async function loadCompare(root, silent = false) {
  if (!root || state.compareLoading) return;
  const origin = state.compareOrigin || "main";
  let shouldRender = !silent;
  if (!silent) {
    state.compareLoading = true;
    state.compareError = "";
    beginLoading();
    renderCompare();
  }
  try {
    const result = await api.compare({ root, origin });
    if (state.compareRoot !== root) return;
    if (!result.ok || !result.data) {
      if (silent) {
        notice(result.error || "comparison refresh failed", true);
        return;
      }
      state.compareError = result.error || "comparison failed";
      state.compareData = null;
      shouldRender = true;
      return;
    }
    const before = compareSignature(state.compareData);
    state.compareData = result.data;
    if (silent && before !== compareSignature(state.compareData)) shouldRender = true;
  } finally {
    if (!silent) {
      state.compareLoading = false;
      endLoading();
    }
    if (shouldRender) renderCompare();
  }
}

function renderPackaging() {
  const node = document.getElementById("view-packaging");
  clear(node);
  const board = state.board;
  if (!board) return;
  const grid = h("div", "grid two");
  for (const pkg of board.packages || []) {
    const card = h("div", "card");
    const head = h("div", "card-head");
    const left = h("div");
    left.append(h("h3", "", pkg.source));
    left.append(h("div", "card-sub", `${pkg.version} · ${pkg.distribution}`));
    head.append(left, pill(pkg.ok ? "metadata ok" : "blocked", pkg.ok ? "good" : "bad"));
    card.append(head);
    const tag = pkg.tag || {};
    const series = pkg.series || [];
    card.append(
      kv([
        ["PPA", pkg.ppa || pkg.series?.[0]?.ppa || "—"],
        ["Series", series.map((row) => row.series).join(", ") || "—"],
        ["Tag", `${tag.name || "—"} · ${tag.present ? (tag.signed ? "signed" : "unsigned") : "missing"}`],
        ["Tag at HEAD", tag.pointsAtHead ? "yes" : "no"],
        ["Source format", pkg.sourceFormat || "—"],
        ["Binaries", (pkg.control?.binaries || []).map((item) => `${item.package} (${item.architecture})`).join(", ") || "—"],
      ])
    );
    const files = pkg.versionFiles || [];
    if (files.length) {
      const block = h("div", "card-section");
      block.append(h("div", "card-section-title", "Version files"));
      const chips = h("div", "chips");
      for (const file of files) {
        const chip = pill(`${file.file} ${file.matches ? "✓" : "✗"}`, file.matches ? "good" : "bad");
        if (file.exists) {
          clickable(chip, () => openVersionFile(pkg.path, file.file), `Open ${file.file}`);
        } else {
          chip.title = `${file.file} is missing`;
        }
        chips.append(chip);
      }
      block.append(chips);
      card.append(block);
    }
    addIssues(card, pkg.errors, pkg.warnings);
    grid.append(card);
  }
  node.append(grid);
}

async function openVersionFile(root, file) {
  const result = await api.openVersionFile({ root, file });
  if (!result.ok) {
    notice(result.error || `could not open ${file}`, true);
    return;
  }
  notice(result.opened === "zed" ? `Opened ${file} in Zed.` : `Opened ${file}.`);
}

function renderLaunchpad() {
  const node = document.getElementById("view-launchpad");
  clear(node);
  const board = state.board;
  if (!board) return;
  const toolbar = h("div", "toolbar");
  toolbar.append(
    button("Refresh Launchpad", "ghost", async () => {
      notice("Refreshing Launchpad…");
      const result = await api.launchpad({ refresh: true });
      if (!result.ok) notice(result.error || "Launchpad refresh failed", true);
      else notice("");
      await refresh(false);
    })
  );
  toolbar.append(
    h("span", "muted small", `Snapshot ${board.summary?.launchpadFetchedAt || "—"}${board.summary?.launchpadCached ? " (cached)" : ""}`)
  );
  node.append(toolbar);

  const grid = h("div", "grid");
  for (const pkg of board.packages || []) {
    const card = h("div", "card scroll-x");
    const head = h("div", "card-head");
    const left = h("div");
    left.append(h("h3", "", pkg.source));
    left.append(
      h(
        "div",
        "card-sub",
        `${pkg.ppa || (pkg.series || [])[0]?.ppa || ""} · ${pkg.environment || "launchpad"} · ${pkg.baseVersion}`
      )
    );
    head.append(left);
    card.append(head);
    const table = h("table");
    const thead = h("thead");
    const hr = h("tr");
    for (const label of ["Series", "Published", "Upload", "Build", "State", "Links"]) hr.append(h("th", "", label));
    thead.append(hr);
    table.append(thead);
    const tbody = h("tbody");
    for (const row of pkg.series || []) {
      const tr = h("tr");
      const seriesCell = h("td", "nowrap");
      const seriesWrap = h("span", "split");
      seriesWrap.append(h("span", "", row.series));
      if (row.untested) seriesWrap.append(pill("untested", "warn"));
      seriesCell.append(seriesWrap);
      tr.append(seriesCell);
      tr.append(h("td", "mono nowrap", row.publishedVersion || "—"));
      tr.append(h("td", "nowrap", pill(launchpadLabel(row.uploadState), statusKind(row.uploadState))));
      const buildPill = pill(row.buildState || "—", statusKind(row.buildState));
      if (row.builds?.length) {
        buildPill.title = row.builds.map((item) => `${item.arch}: ${item.state}`).join("\n");
      }
      tr.append(h("td", "nowrap", buildPill));
      tr.append(h("td", "nowrap", pill(launchpadLabel(row.state), statusKind(row.state))));
      const links = h("td", "split nowrap");
      if (row.dscUrl) links.append(externalLink("dsc", row.dscUrl));
      if (row.sourceUrl) links.append(externalLink("PPA", row.sourceUrl));
      if (row.buildUrl) links.append(externalLink("build", row.buildUrl));
      if (row.logUrl && row.state === "failed") links.append(externalLink("log", row.logUrl));
      tr.append(links);
      tbody.append(tr);
    }
    table.append(tbody);
    card.append(table);
    grid.append(card);
  }
  node.append(grid);
}

function renderTrace() {
  const node = document.getElementById("view-trace");
  clear(node);
  const board = state.board;
  if (!board) return;
  const toolbar = h("div", "toolbar");
  toolbar.append(
    button("Verify evidence", "ghost", async () => {
      notice("Verifying tags, hashes and Launchpad state…");
      const result = await api.verifyTrace();
      notice("");
      renderVerifyResult(result.data);
    })
  );
  toolbar.append(h("span", "muted small", `Ledger ${board.config?.ledger || ""} · ${board.ledger?.entries ?? 0} entries`));
  node.append(toolbar);
  const result = h("div", "stack hidden");
  result.id = "verify-result";
  node.append(result);

  const entries = board.ledger?.latest || [];
  const card = h("div", "card");
  card.append(h("h3", "", "Recent ledger events"));
  if (!entries.length) {
    card.append(h("div", "card-sub", "No release events recorded yet. Build and upload a package to start the chain."));
  } else {
    const table = h("table");
    const thead = h("thead");
    const hr = h("tr");
    for (const label of ["Event", "Package", "Version", "Series", "Evidence", "Commit", "Recorded"]) hr.append(h("th", "", label));
    thead.append(hr);
    table.append(thead);
    const tbody = h("tbody");
    for (const entry of entries.slice().reverse()) {
      const tr = h("tr");
      tr.append(h("td", "", pill(entry.event, statusKind(entry.event))));
      tr.append(h("td", "mono", entry.package || "—"));
      tr.append(h("td", "mono", entry.version || "—"));
      tr.append(h("td", "", entry.series || "—"));
      tr.append(h("td", "", entry.slsa?.standard ? pill("SLSA", "good") : pill("legacy", "warn")));
      tr.append(h("td", "mono", (entry.commit || "").slice(0, 12) || "—"));
      tr.append(h("td", "small muted", entry.recordedAt || "—"));
      tbody.append(tr);
    }
    table.append(tbody);
    card.append(table);
  }
  node.append(card);
}

function renderVerifyResult(data) {
  const node = document.getElementById("verify-result");
  if (!node) return;
  clear(node);
  if (!data) {
    node.classList.add("hidden");
    return;
  }
  node.classList.remove("hidden");
  const card = h("div", "card");
  const head = h("div", "card-head");
  head.append(h("h3", "", "Evidence verification"));
  head.append(
    pill(!data.latest ? "empty" : data.ok ? "pass" : "fail", !data.latest ? "" : data.ok ? "good" : "bad")
  );
  card.append(head);
  if (!data.results?.length) {
    card.append(h("div", "muted small", "No ledger entries to verify."));
  }
  for (const result of data.results || []) {
    const block = h("div", "stack");
    block.append(h("h3", "", `${result.package} ${result.version} · ${result.series}`));
    for (const check of result.checks || []) {
      block.append(h("div", `issue ${check.ok ? "" : "bad"}`, `${check.ok ? "PASS" : "FAIL"} · ${check.name} · ${check.detail || ""}`));
    }
    card.append(block);
  }
  node.append(card);
}

function taskFor(root = state.taskRoot) {
  return state.tasks[root] || null;
}

function activeTask(root = state.taskRoot) {
  const task = taskFor(root);
  return task && task.id ? task : null;
}

function resumableFailure(pipeline) {
  if (!pipeline || pipeline.status !== "failed" || !pipeline.currentStep) return false;
  const step = (pipeline.steps || {})[pipeline.currentStep];
  return Boolean(step && step.ok === false);
}

function appendConsole(text, stream, root = state.taskRoot) {
  const task = taskFor(root);
  if (!task) return;
  task.log.push({ text: String(text), stream });
  if (root !== state.taskRoot || state.view !== "tasks") return;
  const consoleNode = document.getElementById("task-console");
  if (!consoleNode) return;
  const line = h("div", stream === "stderr" ? "issue bad" : "", String(text).replace(/\n$/, ""));
  consoleNode.append(line);
  consoleNode.scrollTop = consoleNode.scrollHeight;
}

function pipelineBlockers(pipeline) {
  const blockers = new Set();
  for (const [name, step] of Object.entries(pipeline.steps || {})) {
    if (step && step.ok === false && step.error) blockers.add(`${name}: ${step.error}`);
  }
  if (!blockers.size && pipeline.error) blockers.add(pipeline.error);
  return [...blockers];
}

function packageForRoot(root) {
  return (state.board?.packages || []).find((pkg) => pkg.path === root) || null;
}

function compareVersions(a, b) {
  return String(a || "").localeCompare(String(b || ""), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function sourceBumpedBeyondPipeline(pipeline, root = state.taskRoot) {
  const pkg = packageForRoot(root);
  if (!pkg?.baseVersion || !pipeline?.version) return false;
  return compareVersions(pkg.baseVersion, pipeline.version) > 0;
}

function shortCommit(value) {
  return String(value || "").slice(0, 12) || "—";
}

function tagStatusText(root = state.taskRoot) {
  if (state.tagStatusLoading[root]) return "checking…";
  const cache = state.tagStatus[root];
  const data = cache?.data;
  if (!data) return cache?.error ? "unknown · status check failed" : "unknown";
  const labels = {
    missing: "missing",
    stale: data.signed ? "signed · not at HEAD" : "unsigned · not at HEAD",
    unsigned: "unsigned",
    unpushed: "signed · at HEAD · not pushed",
    current: "signed · at HEAD · pushed",
    unknown: "unknown",
  };
  return `${data.name || "tag"} · ${labels[data.state] || data.state || "unknown"}`;
}

function tagStatusKind(root = state.taskRoot) {
  const data = state.tagStatus[root]?.data;
  if (!data) return "";
  if (data.state === "current") return "good";
  if (data.state === "stale" || data.state === "unsigned") return "bad";
  return "warn";
}

async function loadTagStatus(root = state.taskRoot, { force = false } = {}) {
  if (!root) return;
  const cached = state.tagStatus[root];
  const fresh = cached && Date.now() - Number(cached.at || 0) < 15000;
  if (!force && (fresh || state.tagStatusLoading[root])) return;
  const token = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.tagStatusLoading[root] = token;
  if (state.view === "tasks" && state.taskRoot === root) renderTasks();
  let result;
  try {
    result = await api.tagStatus({ root });
  } catch (error) {
    result = { ok: false, error: String(error?.message || error) };
  }
  if (state.tagStatusLoading[root] !== token) return;
  delete state.tagStatusLoading[root];
  state.tagStatus[root] = {
    data: result?.data || null,
    error: result?.ok ? "" : result?.error || result?.data?.message || "tag status failed",
    at: Date.now(),
  };
  if (state.view === "tasks" && state.taskRoot === root) renderTasks();
}

function tagActionFor(root = state.taskRoot) {
  const busy = Boolean(activeTask(root));
  const loading = Boolean(state.tagStatusLoading[root]);
  const cache = state.tagStatus[root];
  const data = cache?.data || null;
  const action = window.tagActions.tagActionState(data, {
    busy,
    loading,
    error: cache?.error || "",
  });
  const runners = {
    retry: () => loadTagStatus(root, { force: true }),
    missing: () => runTask("tagCreate"),
    stale: () => previewRepair({ root }),
    unsigned: () => previewResign(root),
    unpushed: () => runTask("tagPush"),
  };
  return { ...action, run: runners[action.action] };
}

async function previewResign(root) {
  if (!root || state.resignPreviewing || activeTask(root)) return;
  state.resignPreviewing = true;
  beginLoading();
  notice("Checking tag re-sign…");
  try {
    let preview;
    try {
      preview = await api.tagResignPreview({ root });
    } catch (error) {
      preview = { ok: false, error: String(error?.message || error) };
    }
    const data = preview?.data || {};
    if (!preview?.ok || data.ok === false) {
      notice(data.error || preview?.error || "tag re-sign preview failed", true);
      return;
    }
    if (data.action !== "resigned") {
      notice(data.message || data.error || "tag cannot be re-signed", true);
      return;
    }
    if (state.view !== "tasks" || state.taskRoot !== root) return;
    openDialog({
      title: `Re-sign ${data.tag || "release tag"}`,
      message: data.remote
        ? "Replace the unsigned tag with a signed tag at HEAD and replace the remote tag."
        : "Replace the unsigned tag with a signed tag at HEAD.",
      items: [
        `Tag: ${data.tag || "—"}`,
        `Target commit: ${shortCommit(data.head)}${data.subject ? ` · ${data.subject}` : ""}`,
        `Previous tag commit: ${shortCommit(data.previous)}`,
        `Remote: ${data.remoteName || "origin"} · ${data.remote ? "tag will be replaced" : "no tag"}`,
      ],
      itemsLabel: "Re-sign details",
      confirmLabel: "Re-sign tag",
      onConfirm: async () => {
        state.taskRoot = root;
        await runTask("tagResign");
      },
    });
  } finally {
    state.resignPreviewing = false;
    endLoading();
  }
}

function repairDialogContent(data) {
  const changed = Array.isArray(data.changed) ? data.changed : [];
  if (data.action === "bumped") {
    return {
      title: `Bump release ${data.from} to ${data.to}`,
      message: `Release ${data.from} is already built or published, so its tag is not moved. Repair bumps the base version to ${data.to}, updates ${changed.length} file(s), and creates a signed commit. Resume the pipeline afterwards to rerun preflight.`,
      items: changed,
      confirmLabel: `Bump to ${data.to}`,
    };
  }
  if (data.action === "replaced") {
    return {
      title: `Repair ${data.tag || "release tag"}`,
      message: data.remote
        ? `${data.tag} does not point at HEAD and has no build, upload or publish record. Repair deletes it locally and on the remote, then recreates the signed tag at HEAD.`
        : `${data.tag} does not point at HEAD and has no build, upload or publish record. Repair replaces the local tag with a signed tag at HEAD.`,
      items: [],
      confirmLabel: "Replace tag",
    };
  }
  return {
    title: "Repair release tag",
    message: `Repair action: ${data.action || "unknown"}. Continue?`,
    items: [],
    confirmLabel: "Continue",
  };
}

async function previewRepair({ root = state.taskRoot, auto = false } = {}) {
  if (!root || state.repairPreviewing || activeTask(root)) return;
  if (auto && dialogOpen()) return;
  state.repairPreviewing = true;
  beginLoading();
  if (!auto) notice("Previewing tag repair…");
  try {
    const preview = await api.repairPreview({ root });
    const data = preview?.data || {};
    if (!preview?.ok || data.ok === false) {
      if (auto) return;
      const reasons = Array.isArray(data.reasons) && data.reasons.length
        ? ` (${data.reasons.join("; ")})`
        : "";
      notice(`${data.error || preview?.error || "repair preview failed"}${reasons}`, true);
      return;
    }
    if (data.action === "none") {
      if (!auto) notice(data.message || "Release tag is already current.");
      return;
    }
    if (state.view !== "tasks" || state.taskRoot !== root) return;
    openDialog({
      ...repairDialogContent(data),
      onConfirm: async () => {
        state.taskRoot = root;
        await runTask("repair");
        loadPipelineStatus();
      },
    });
  } finally {
    state.repairPreviewing = false;
    endLoading();
  }
}

function maybePromptStaleTag(blockers, pipelineStatus, taskActive) {
  if (state.view !== "tasks" || taskActive) return;
  if (!["failed", "blocked"].includes(pipelineStatus)) return;
  if (dialogOpen() || state.repairPreviewing) return;
  const blocker = blockers.find((message) => STALE_TAG_RE.test(message));
  if (!blocker) return;
  const key = `${state.taskRoot}|${blocker}`;
  if (state.repairPrompted.has(key)) return;
  state.repairPrompted.add(key);
  previewRepair({ root: state.taskRoot, auto: true });
}

function renderTasks() {
  const node = document.getElementById("view-tasks");
  clear(node);
  const config = state.config;
  if (!config) return;
  const roots = config.roots || [];
  const toolbar = h("div", "toolbar");
  const label = h("label", "field");
  label.append(h("span", "", "Project root"));
  const select = h("select");
  for (const root of roots) {
    const option = h("option", "", `${root.name} · ${root.path}`);
    option.value = root.path;
    select.append(option);
  }
  select.value = state.taskRoot || roots[0]?.path || "";
  state.taskRoot = select.value;
  select.addEventListener("change", () => {
    state.taskRoot = select.value;
    state.pipelineData = null;
    loadTagStatus(select.value, { force: true });
    renderTasks();
    loadPipelineStatus();
  });
  label.append(select);
  toolbar.append(label);
  node.append(toolbar);

  const active = Object.entries(state.tasks).filter(([, task]) => task.id);
  if (active.length) {
    const activeRow = h("div", "toolbar card-block");
    for (const [rootPath, task] of active) {
      const rootName = roots.find((root) => root.path === rootPath)?.name || rootPath;
      const projectButton = button(
        `${rootName} · ${task.name}${task.paused ? " · paused" : ""}`,
        "subtle",
        () => {
          state.taskRoot = rootPath;
          state.pipelineData = null;
          loadTagStatus(rootPath, { force: true });
          renderTasks();
          loadPipelineStatus();
        }
      );
      activeRow.append(projectButton);
    }
    node.append(activeRow);
  }

  const selectedTask = taskFor();
  const taskActive = Boolean(selectedTask?.id);
  const paused = Boolean(selectedTask?.paused);
  const pipeline = state.pipelineData?.state || {};
  const pipelineStatus = paused
    ? "paused"
    : taskActive && pipeline.status === "running"
      ? "running"
      : pipeline.status || "idle";
  const sourceBumped = sourceBumpedBeyondPipeline(pipeline);
  const panel = h("div", "card pipeline-panel");
  const panelHead = h("div", "card-head");
  const panelTitle = h("div");
  panelTitle.append(h("h3", "", "Release pipeline"));
  panelTitle.append(h("div", "card-sub", "Start/stop and pause/resume the pipeline, repair a stale tag, or resolve a blocked step."));
  panelHead.append(panelTitle, pill(pipelineStatus, statusKind(pipelineStatus)));
  panel.append(panelHead);
  panel.append(
    kv([
      ["Package", pipeline.package ? `${pipeline.package} ${pipeline.version || ""}` : "—"],
      ["Step", pipeline.currentStep || "—"],
      ["Updated", pipeline.updatedAt || "—"],
      ["Tag", pill(tagStatusText(state.taskRoot), tagStatusKind(state.taskRoot))],
    ])
  );
  if (pipeline.conflicts?.length) {
    const conflicts = h("div", "card-section");
    conflicts.append(h("div", "card-section-title", "Conflicts"));
    for (const file of pipeline.conflicts) conflicts.append(h("div", "issue bad", file));
    panel.append(conflicts);
  }
  const blockers = pipelineBlockers(pipeline).filter(
    (message) => !(sourceBumped && STALE_TAG_RE.test(message))
  );
  if (blockers.length) {
    const errors = h("div", "card-section");
    errors.append(h("div", "card-section-title", "Blockers"));
    for (const message of blockers) {
      const row = h("div", "issue bad blocker-row");
      row.append(h("span", "blocker-text", message));
      if (TAG_MESSAGE_RE.test(message)) {
        const inlineTagAction = tagActionFor(state.taskRoot);
        if (inlineTagAction.run) {
          const fix = button(inlineTagAction.label, "subtle", inlineTagAction.run);
          fix.title = inlineTagAction.title || "Fix the release tag";
          fix.disabled = inlineTagAction.disabled;
          row.append(fix);
        }
      }
      errors.append(row);
    }
    panel.append(errors);
  }
  const actions = h("div", "toolbar card-actions");
  if (pipeline.status === "completed") state.stoppedPipelines.delete(state.taskRoot);
  const stopped = state.stoppedPipelines.has(state.taskRoot);
  const pipelineTask = ["pipeline", "pipelineResume"].includes(selectedTask?.name);
  const stopping = taskActive && stopped && pipelineTask;
  const resumablePipeline = ["stopped", "blocked"].includes(pipeline.status);
  const failedResumable = resumableFailure(pipeline);
  const canPause = taskActive && !paused && !stopping;
  const canResume = paused ||
    (!taskActive && (stopped || resumablePipeline || failedResumable));
  const pauseResumeLabel = canResume || stopping || !taskActive ? "Resume" : "Pause";
  const startStop = button(
    taskActive ? "Stop" : "Start",
    taskActive ? "danger" : "primary",
    async () => {
      if (taskActive) {
        const result = await api.cancelTask(selectedTask.id);
        if (!result.ok) {
          notice(result.error || "could not stop task", true);
          return;
        }
        if (selectedTask.name === "pipeline" || selectedTask.name === "pipelineResume") {
          state.stoppedPipelines.add(state.taskRoot);
        }
        selectedTask.paused = false;
        notice("Stopping pipeline…");
        renderTasks();
        loadPipelineStatus();
        return;
      }
      state.stoppedPipelines.delete(state.taskRoot);
      await runTask("pipeline");
      loadPipelineStatus();
    }
  );
  startStop.setAttribute("aria-pressed", taskActive ? "true" : "false");
  const pauseResume = button(
    pauseResumeLabel,
    "ghost",
    async () => {
      if (taskActive && paused) {
        const result = await api.resumeTask(selectedTask.id);
        if (!result.ok) {
          notice(result.error || "could not resume task", true);
          return;
        }
        selectedTask.paused = false;
        state.stoppedPipelines.delete(state.taskRoot);
        notice("Pipeline resumed.");
        renderTasks();
        return;
      }
      if (!taskActive && canResume) {
        state.stoppedPipelines.delete(state.taskRoot);
        await runTask("pipelineResume");
        loadPipelineStatus();
        return;
      }
      if (!canPause) return;
      const result = await api.pauseTask(selectedTask.id);
      if (!result.ok) {
        notice(result.error || "could not pause task", true);
        return;
      }
      selectedTask.paused = true;
      notice("Pipeline paused.");
      renderTasks();
    }
  );
  pauseResume.setAttribute("aria-pressed", canResume ? "true" : "false");
  const tagAction = tagActionFor(state.taskRoot);
  const tagButton = button(tagAction.label, "ghost", tagAction.run || (() => {}));
  tagButton.title = tagAction.title || "Release tag action";
  const resolve = button("Resolve conflicts", "ghost", async () => {
    const result = await api.resolveConflicts({ root: state.taskRoot });
    if (!result.ok) {
      notice(result.error || "could not open conflicts", true);
      return;
    }
    notice(result.conflicts?.length ? "Opened conflicted files in Zed." : "Opened the repository in Zed.");
  });
  startStop.disabled = stopping;
  pauseResume.disabled = !canPause && !canResume;
  tagButton.disabled = tagAction.disabled;
  resolve.disabled = !pipeline.conflicts?.length && pipeline.status !== "blocked";
  actions.append(startStop, pauseResume, tagButton, resolve);
  panel.append(actions);
  node.append(panel);
  maybePromptStaleTag(blockers, pipelineStatus, taskActive);
  loadTagStatus(state.taskRoot);

  const manualTitle = h("div", "section-title");
  manualTitle.append(h("h2", "", "Manual tasks"));
  node.append(manualTitle);
  const grid = h("div", "task-grid");
  const tasks = [
    ["check", "Run preflight", "Clean tree, signing and Launchpad drift."],
    ["test", "Run tests", "Execute the profile test command in the selected root."],
    ["binary", "Build local .deb", "Build a testable binary package in a temporary source tree."],
    ["build", "Build source", "Create the signed tag automatically and build source packages for every configured series."],
    ["push", "Push main + tag", "Push the release branch and signed tag to the configured remote."],
    ["upload", "Upload latest", "Upload built source changes files after confirmation."],
    ["watch", "Check publication", "Read the current Launchpad publication state once."],
  ];
  for (const [name, title, description] of tasks) {
    const card = h("button", "task-card");
    card.type = "button";
    card.append(h("strong", "", title));
    card.append(h("span", "", description));
    card.addEventListener("click", () => runTask(name));
    grid.append(card);
  }
  node.append(grid);

  const header = h("div", "section-title");
  header.append(h("h2", "", "Output"));
  node.append(header);
  const consoleNode = h("div", "console");
  consoleNode.id = "task-console";
  const output = selectedTask?.log || [];
  if (!output.length) {
    consoleNode.append(h("div", "muted", "Task output appears here."));
  } else {
    for (const entry of output) {
      consoleNode.append(h("div", entry.stream === "stderr" ? "issue bad" : "", entry.text.replace(/\n$/, "")));
    }
  }
  node.append(consoleNode);
}

function fillSelect(select, names, fallback) {
  const current = select.value || select.dataset.value || "";
  const list = names.filter(Boolean);
  if (!list.length) list.push(fallback);
  if (current && !list.includes(current)) list.push(current);
  clear(select);
  for (const name of list) {
    const option = h("option", "", names.includes(name) ? name : `${name} (missing)`);
    option.value = name;
    select.append(option);
  }
  const selected = list.includes(current) ? current : list[0];
  select.value = selected;
  select.dataset.value = selected;
}

function choiceNames(container, selector) {
  return [
    ...new Set(
      [...container.querySelectorAll(selector)]
        .map((input) => input.value.trim())
        .filter(Boolean)
    ),
  ];
}

function refreshRootChoices() {
  const rootBox = document.getElementById("settings-roots");
  const hostBox = document.getElementById("settings-hosts");
  const deploymentBox = document.getElementById("settings-deployments");
  if (!rootBox || !hostBox || !deploymentBox) return;
  const hosts = choiceNames(hostBox, ".host-name");
  const deployments = choiceNames(deploymentBox, ".deployment-name");
  for (const row of rootBox.querySelectorAll(".root-edit")) {
    fillSelect(row.querySelector(".root-host"), hosts, "github");
    fillSelect(row.querySelector(".root-deployment"), deployments, "launchpad");
  }
}

function renameRootChoice(input, selector) {
  const previous = input.dataset.lastName || "";
  const next = input.value.trim();
  if (previous && next && previous !== next) {
    const rootBox = document.getElementById("settings-roots");
    for (const select of rootBox?.querySelectorAll(selector) || []) {
      if (select.value === previous) {
        select.value = "";
        select.dataset.value = next;
      }
    }
  }
  input.dataset.lastName = next;
  refreshRootChoices();
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(String(value).replace(/\{[^}]+\}/g, "user"));
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatBytes(value) {
  let amount = Math.max(0, Number(value) || 0);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return index === 0 ? `${Math.round(amount)} B` : `${amount.toFixed(1)} ${units[index]}`;
}

function stateUsageView(usage) {
  const wrap = h("div", "stack");
  wrap.append(h("div", "mono small", usage.stateDir));
  wrap.append(
    kv(
      (usage.categories || []).map((category) => [
        category.name,
        `${formatBytes(category.bytes)} · ${category.files} files`,
      ])
    )
  );
  wrap.append(h("div", "muted small", `Total ${formatBytes(usage.totalBytes)} in ${usage.totalFiles} files`));
  return wrap;
}

async function loadStateUsage() {
  if (state.stateLoading) return;
  if (!document.getElementById("settings-state")) return;
  state.stateLoading = true;
  try {
    const result = await api.stateUsage();
    const box = document.getElementById("settings-state");
    if (!box) return;
    if (!result.ok || !result.data) {
      clear(box);
      box.append(h("div", "issue bad", result.error || "could not read local state"));
      return;
    }
    state.stateUsage = result.data;
    clear(box);
    box.append(stateUsageView(result.data));
  } finally {
    state.stateLoading = false;
  }
}

function flushLocalState(keepPending) {
  const directory = state.stateUsage?.stateDir || "~/.local/state/release-board";
  const message = keepPending
    ? `Deletes uploaded build trees, diff exports and completed pipeline snapshots under ${directory}. Builds that were not uploaded yet are kept.`
    : `Deletes every build tree, diff export and pipeline snapshot under ${directory}, including builds that were not uploaded yet. The ledger and signed attestations stay in the repository.`;
  openDialog({
    title: "Flush local state?",
    message,
    confirmLabel: keepPending ? "Flush uploaded builds" : "Flush everything",
    onConfirm: async () => {
      const result = await api.flushState({ keepPending });
      if (!result.ok || !result.data) {
        notice(result.error || "could not flush local state", true);
        return;
      }
      notice(`Flushed ${formatBytes(result.data.removedBytes)} of local state.`);
      await loadStateUsage();
    },
  });
}

function renderSettings() {
  const node = document.getElementById("view-settings");
  clear(node);
  const config = state.config;
  if (!config) return;

  const hostCard = h("div", "card");
  hostCard.append(h("h3", "", "Repository hosts"));
  hostCard.append(
    h("div", "card-sub", "Named Git host base URLs. Each project root selects one of these hosts.")
  );
  const hostBox = h("div", "stack card-block");
  hostBox.id = "settings-hosts";
  const hostEntries = config.repoHosts && Object.keys(config.repoHosts).length ? config.repoHosts : { github: "https://github.com" };
  for (const [name, url] of Object.entries(hostEntries)) hostBox.append(hostEditRow(name, url));
  hostBox.addEventListener("input", (event) => {
    if (event.target.classList.contains("host-name")) renameRootChoice(event.target, ".root-host");
  });
  hostCard.append(hostBox);
  const hostActions = h("div", "toolbar card-block");
  hostActions.append(
    button("Add host", "ghost", () => {
      hostBox.append(hostEditRow("", ""));
      refreshRootChoices();
    })
  );
  hostCard.append(hostActions);

  const deploymentCard = h("div", "card");
  deploymentCard.append(h("h3", "", "Deployment environments"));
  deploymentCard.append(
    h("div", "card-sub", "Monitoring endpoints and external links. {user} expands to the environment user.")
  );
  const deploymentBox = h("div", "stack card-block");
  deploymentBox.id = "settings-deployments";
  const deploymentEntries =
    config.deployments && Object.keys(config.deployments).length ? config.deployments : { launchpad: {} };
  for (const [name, deployment] of Object.entries(deploymentEntries)) {
    deploymentBox.append(deploymentEditRow(name, deployment || {}, config.launchpadUser || ""));
  }
  deploymentBox.addEventListener("input", (event) => {
    if (event.target.classList.contains("deployment-name")) renameRootChoice(event.target, ".root-deployment");
  });
  deploymentCard.append(deploymentBox);
  const deploymentActions = h("div", "toolbar card-block");
  deploymentActions.append(
    button("Add environment", "ghost", () => {
      deploymentBox.append(deploymentEditRow("", {}, config.launchpadUser || ""));
      refreshRootChoices();
    })
  );
  deploymentCard.append(deploymentActions);

  const rootCard = h("div", "card");
  rootCard.append(h("h3", "", "Project roots"));
  rootCard.append(h("div", "card-sub", "Each root is opened as a separate project in one Zed window."));
  const rootBox = h("div", "stack card-block");
  rootBox.id = "settings-roots";
  for (const root of config.roots || []) {
    rootBox.append(
      rootEditRow(root.name, root.path, root.remote || "origin", root.host || "github", root.deployment || "launchpad")
    );
  }
  rootCard.append(rootBox);
  const rootActions = h("div", "toolbar card-block");
  rootActions.append(
    button("Add root", "ghost", () => {
      rootBox.append(rootEditRow("", "", "origin", "github", "launchpad"));
      refreshRootChoices();
    })
  );
  rootCard.append(rootActions);

  const identityCard = h("div", "card");
  identityCard.append(h("h3", "", "Release identity"));
  identityCard.append(
    h("div", "card-sub", "Fallback identity and refresh interval for every configured root.")
  );
  const form = h("div", "form-grid card-block");
  const userLabel = h("label", "field");
  userLabel.append(h("span", "", "Fallback Launchpad user"));
  const userInput = h("input");
  userInput.type = "text";
  userInput.placeholder = "toomanypatterns";
  userInput.value = config.launchpadUser || "";
  userLabel.append(userInput);
  const keyLabel = h("label", "field");
  keyLabel.append(h("span", "", "Signing key"));
  const keyInput = h("input");
  keyInput.type = "text";
  keyInput.value = config.signKey || "";
  keyLabel.append(keyInput);
  const refreshLabel = h("label", "field");
  refreshLabel.append(h("span", "", "Refresh seconds"));
  const refreshInput = h("input");
  refreshInput.type = "number";
  refreshInput.min = "15";
  refreshInput.value = config.refreshSeconds || 60;
  refreshLabel.append(refreshInput);
  form.append(userLabel, keyLabel, refreshLabel);
  identityCard.append(form);
  if (config.path) identityCard.append(h("div", "card-sub", `Configuration file · ${config.path}`));

  const save = button("Save settings", "primary", async () => {
    const hosts = {};
    for (const row of hostBox.querySelectorAll(".host-edit")) {
      const name = row.querySelector(".host-name").value.trim();
      const url = row.querySelector(".host-url").value.trim();
      if (!name && !url) continue;
      if (!name || !url) {
        notice("Each repository host needs a name and a base URL.", true);
        return;
      }
      if (Object.prototype.hasOwnProperty.call(hosts, name)) {
        notice(`Duplicate repository host: ${name}`, true);
        return;
      }
      if (!isHttpUrl(url)) {
        notice(`Repository host ${name} needs an http(s) base URL.`, true);
        return;
      }
      hosts[name] = url;
    }
    if (!Object.keys(hosts).length) {
      notice("Configure at least one repository host.", true);
      return;
    }

    const deployments = {};
    for (const row of deploymentBox.querySelectorAll(".deployment-edit")) {
      const name = row.querySelector(".deployment-name").value.trim();
      const deployment = {
        kind: row.querySelector(".deployment-kind").value.trim() || "launchpad",
        user: row.querySelector(".deployment-user").value.trim(),
        api: row.querySelector(".deployment-api").value.trim(),
        archive: row.querySelector(".deployment-archive").value.trim(),
        web: row.querySelector(".deployment-web").value.trim(),
      };
      if (!name) {
        if (Object.values(deployment).some(Boolean)) {
          notice("Each deployment environment needs a name.", true);
          return;
        }
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(deployments, name)) {
        notice(`Duplicate deployment environment: ${name}`, true);
        return;
      }
      for (const key of ["api", "archive", "web"]) {
        if (deployment[key] && !isHttpUrl(deployment[key])) {
          notice(`${name}: ${key} needs an http(s) URL.`, true);
          return;
        }
      }
      deployments[name] = deployment;
    }
    if (!Object.keys(deployments).length) {
      notice("Configure at least one deployment environment.", true);
      return;
    }

    const roots = [...rootBox.querySelectorAll(".root-edit")].map((row) => ({
      name: row.querySelector(".root-name").value.trim(),
      path: row.querySelector(".root-path").value.trim(),
      remote: row.querySelector(".root-remote").value.trim() || "origin",
      host: row.querySelector(".root-host").value.trim() || "github",
      deployment: row.querySelector(".root-deployment").value.trim() || "launchpad",
    }));
    if (!roots.length) {
      notice("Configure at least one project root.", true);
      return;
    }
    for (const root of roots) {
      if (!root.name || !root.path) {
        notice("Each project root needs a name and an absolute path.", true);
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(hosts, root.host)) {
        notice(`Root "${root.name}" references undefined host "${root.host}".`, true);
        return;
      }
      if (!Object.prototype.hasOwnProperty.call(deployments, root.deployment)) {
        notice(`Root "${root.name}" references undefined environment "${root.deployment}".`, true);
        return;
      }
    }

    const patch = {
      roots,
      repoHosts: hosts,
      deployments,
      launchpadUser: userInput.value.trim(),
      signKey: keyInput.value.trim(),
      refreshSeconds: Number(refreshInput.value) || 60,
    };
    const result = await api.saveConfig(patch);
    if (!result.ok) {
      notice(result.error || "failed to save settings", true);
      return;
    }
    notice("Settings saved.");
    await refresh(false, true);
    setView("settings");
  });
  const actions = h("div", "toolbar card-actions");
  actions.append(save);
  actions.append(
    button("Reload", "ghost", async () => {
      await refresh(false, true);
      renderSettings();
    })
  );
  identityCard.append(actions);

  const stateCard = h("div", "card");
  stateCard.append(h("h3", "", "Local state"));
  stateCard.append(
    h(
      "div",
      "card-sub",
      "Build trees, diff exports and pipeline snapshots. The ledger and signed attestations are kept in the repository."
    )
  );
  const stateBox = h("div", "stack card-block");
  stateBox.id = "settings-state";
  stateBox.append(h("div", "muted small", "Calculating local state…"));
  stateCard.append(stateBox);
  const stateActions = h("div", "toolbar card-block");
  stateActions.append(
    button("Flush uploaded builds", "ghost", () => flushLocalState(true)),
    button("Flush everything", "danger", () => flushLocalState(false))
  );
  stateCard.append(stateActions);

  node.append(rootCard, hostCard, deploymentCard, identityCard, stateCard);
  refreshRootChoices();
  loadStateUsage();
}

function rootEditRow(name, path, remote = "origin", host = "github", deployment = "launchpad") {
  const row = h("div", "root-edit");
  const nameInput = h("input");
  nameInput.type = "text";
  nameInput.className = "root-name";
  nameInput.placeholder = "Name";
  nameInput.value = name || "";
  const pathInput = h("input");
  pathInput.type = "text";
  pathInput.className = "root-path";
  pathInput.placeholder = "/home/you/Project";
  pathInput.value = path || "";
  const remoteInput = h("input");
  remoteInput.type = "text";
  remoteInput.className = "root-remote";
  remoteInput.placeholder = "origin";
  remoteInput.value = remote || "origin";
  const hostSelect = h("select");
  hostSelect.className = "root-host";
  hostSelect.dataset.value = host || "github";
  const deploymentSelect = h("select");
  deploymentSelect.className = "root-deployment";
  deploymentSelect.dataset.value = deployment || "launchpad";
  const remove = button("Remove", "subtle", () => {
    row.remove();
    refreshRootChoices();
  });
  row.append(nameInput, pathInput, remoteInput, hostSelect, deploymentSelect, remove);
  return row;
}

function hostEditRow(name, url) {
  const row = h("div", "host-edit");
  const nameInput = h("input");
  nameInput.type = "text";
  nameInput.className = "host-name";
  nameInput.placeholder = "github";
  nameInput.value = name || "";
  nameInput.dataset.lastName = name || "";
  const urlInput = h("input");
  urlInput.type = "text";
  urlInput.className = "host-url";
  urlInput.placeholder = "https://github.com";
  urlInput.value = url || "";
  const remove = button("Remove", "subtle", () => {
    row.remove();
    refreshRootChoices();
  });
  row.append(nameInput, urlInput, remove);
  return row;
}

function deploymentEditRow(name, deployment = {}, fallbackUser = "") {
  const row = h("div", "deployment-edit");
  const head = h("div", "deployment-head");
  const nameField = h("label", "field");
  nameField.append(h("span", "", "Environment"));
  const nameInput = h("input");
  nameInput.type = "text";
  nameInput.className = "deployment-name";
  nameInput.placeholder = "launchpad";
  nameInput.value = name || "";
  nameInput.dataset.lastName = name || "";
  nameField.append(nameInput);
  const kindField = h("label", "field");
  kindField.append(h("span", "", "Kind"));
  const kindSelect = h("select");
  kindSelect.className = "deployment-kind";
  const kinds = ["launchpad"];
  const currentKind = deployment.kind || "launchpad";
  if (!kinds.includes(currentKind)) kinds.push(currentKind);
  for (const kind of kinds) {
    const option = h("option", "", kind);
    option.value = kind;
    kindSelect.append(option);
  }
  kindSelect.value = currentKind;
  kindField.append(kindSelect);
  const remove = button("Remove", "subtle", () => {
    row.remove();
    refreshRootChoices();
  });
  head.append(nameField, kindField, remove);

  const grid = h("div", "form-grid");
  const fields = [
    ["User", "deployment-user", fallbackUser || "user", deployment.user ?? fallbackUser],
    ["API base", "deployment-api", "https://api.launchpad.net/1.0", deployment.api || "https://api.launchpad.net/1.0"],
    [
      "Archive base",
      "deployment-archive",
      "https://ppa.launchpadcontent.net/{user}",
      deployment.archive || "https://ppa.launchpadcontent.net/{user}",
    ],
    [
      "Web base",
      "deployment-web",
      "https://launchpad.net/~{user}/+archive/ubuntu",
      deployment.web || "https://launchpad.net/~{user}/+archive/ubuntu",
    ],
  ];
  for (const [labelText, className, placeholder, value] of fields) {
    const field = h("label", "field");
    field.append(h("span", "", labelText));
    const input = h("input");
    input.type = "text";
    input.className = className;
    input.placeholder = placeholder;
    input.value = value == null ? "" : String(value);
    field.append(input);
    grid.append(field);
  }
  row.append(head, grid);
  return row;
}

function renderView(view) {
  if (view === "overview") renderOverview();
  else if (view === "git") renderGit();
  else if (view === "compare") renderCompare();
  else if (view === "packaging") renderPackaging();
  else if (view === "launchpad") renderLaunchpad();
  else if (view === "trace") renderTrace();
  else if (view === "tasks") renderTasks();
  else if (view === "settings") renderSettings();
}

async function refreshGitStatus() {
  if (state.gitRefreshing || !state.board) return;
  state.gitRefreshing = true;
  try {
    const before = JSON.stringify(
      (state.board.roots || []).map((root) => [root.clean, root.dirty, root.ahead, root.behind, root.head?.sha])
    );
    const result = await api.git({ fetch: false });
    if (!result.ok || !result.data) return;
    const byPath = new Map((result.data.roots || []).map((root) => [root.path, root]));
    state.board.roots = (state.board.roots || []).map((root) => byPath.get(root.path) || root);
    state.board.summary = state.board.summary || {};
    state.board.summary.dirtyRoots = result.data.summary.dirty;
    const after = JSON.stringify(
      state.board.roots.map((root) => [root.clean, root.dirty, root.ahead, root.behind, root.head?.sha])
    );
    if (before !== after && (state.view === "overview" || state.view === "git")) {
      renderView(state.view);
    }
  } finally {
    state.gitRefreshing = false;
  }
}

async function refresh(withLaunchpad = false, forceConfig = false, { loading = true } = {}) {
  if (loading) beginLoading();
  try {
    const [boardResult, configResult] = await Promise.all([
      api.board({ refresh: withLaunchpad }),
      forceConfig ? api.config() : Promise.resolve({ ok: true, data: state.config }),
    ]);
    if (!boardResult.ok || !boardResult.data) {
      notice(boardResult.error || "failed to load release state", true);
      return;
    }
    state.board = boardResult.data;
    if (configResult?.ok && configResult.data) state.config = configResult.data;
    renderSidebar();
    // Keep the Settings form intact while it is being edited. Navigating back
    // to Settings, saving, or pressing Reload re-renders it explicitly.
    if (state.view !== "settings") renderView(state.view);
  } finally {
    if (loading) endLoading();
  }
}

async function loadPipelineStatus(rerender = true) {
  if (state.pipelineLoading || !state.taskRoot) return;
  state.pipelineLoading = true;
  try {
    const before = JSON.stringify(state.pipelineData?.state || null);
    const result = await api.pipelineStatus({ root: state.taskRoot });
    if (result.ok && result.data) {
      state.pipelineData = result.data;
      const after = JSON.stringify(state.pipelineData?.state || null);
      if (rerender && state.view === "tasks" && before !== after) renderTasks();
    }
  } finally {
    state.pipelineLoading = false;
  }
}

async function runTask(name) {
  const root = state.taskRoot;
  if (!root) {
    notice("Select a project root first.", true);
    return;
  }
  if (activeTask(root)) {
    notice("A task is already running for this project.", true);
    return;
  }
  const command = { tagCreate: "tag", tagResign: "resign-tag", tagPush: "push-tag" }[name] || name;
  const task = {
    id: null,
    name,
    paused: false,
    status: "starting",
    log: [{ text: `$ release-board ${command} · ${root}`, stream: "stdout" }],
  };
  state.tasks[root] = task;
  renderTasks();
  const result = await api.runTask({ name, root });
  if (!result.ok) {
    task.status = "failed";
    appendConsole(result.error || "task failed to start", "stderr", root);
    notice(result.error || "task failed to start", true);
    renderTasks();
    return;
  }
  task.id = result.id;
  task.status = "running";
  notice("");
  if (name === "pipeline" || name === "pipelineResume") loadPipelineStatus();
}

async function main() {
  document.querySelectorAll(".nav-item").forEach((button) => {
    button.addEventListener("click", () => setView(button.dataset.view, true));
  });
  api.onTaskOutput((payload) => {
    const entry = Object.entries(state.tasks).find(([, task]) => task.id === payload.id);
    if (!entry) return;
    appendConsole(payload.chunk, payload.stream, entry[0]);
  });
  api.onTaskDone((payload) => {
    const entry = Object.entries(state.tasks).find(([, task]) => task.id === payload.id);
    if (!entry) return;
    const [root, task] = entry;
    task.id = null;
    task.paused = false;
    task.status = payload.code === 0 ? "completed" : `exit ${payload.code}`;
    appendConsole(
      `\n[task finished: ${payload.code === 0 ? "success" : `exit ${payload.code}`}]\n`,
      payload.code === 0 ? "stdout" : "stderr",
      root
    );
    const rootName = state.config?.roots?.find((item) => item.path === root)?.name || root;
    if (payload.code === 0 && task.name === "repair") {
      notice(`${rootName}: repair finished. Resume the pipeline to rerun preflight.`);
    } else if (payload.code === 0 && task.name === "tagCreate") {
      notice(`${rootName}: signed tag created. Push it when the release is ready.`);
    } else if (payload.code === 0 && task.name === "tagResign") {
      notice(`${rootName}: tag re-signed.`);
    } else if (payload.code === 0 && task.name === "tagPush") {
      notice(`${rootName}: tag pushed.`);
    } else {
      notice(
        payload.code === 0 ? `${rootName}: task finished.` : `${rootName}: task exited with ${payload.code}.`,
        payload.code !== 0
      );
    }
    if (
      ["repair", "tagCreate", "tagResign", "tagPush", "build", "push", "pipeline", "pipelineResume"].includes(
        task.name
      )
    ) {
      loadTagStatus(root, { force: true });
    }
    refresh(false);
    loadPipelineStatus();
  });

  beginLoading("Initializing");
  renderLoading();
  setView(state.userNavigated ? state.view : "overview");
  try {
    const configResult = await api.config();
    if (configResult.ok) state.config = configResult.data;
    await refresh(false, false, { loading: false });
  } finally {
    endLoading();
  }
  state.timer = setInterval(() => {
    if (!Object.values(state.tasks).some((task) => task.id)) {
      refresh(false, false, { loading: false });
    }
  }, Math.max(15, Number(state.config?.refreshSeconds || 60)) * 1000);
  state.gitTimer = setInterval(refreshGitStatus, 5000);
  state.pipelineTimer = setInterval(() => {
    if (state.view === "tasks") loadPipelineStatus();
  }, 3000);
  state.compareTimer = setInterval(() => {
    if (state.view === "compare" && state.compareRoot) loadCompare(state.compareRoot, true);
  }, 10000);
  window.addEventListener("focus", () => {
    refreshGitStatus();
    if (state.view === "compare" && state.compareRoot) loadCompare(state.compareRoot, true);
  });
  // Do not overwrite a menu choice made while the initial data was loading.
  setView(state.userNavigated ? state.view : "overview");
}

main();
