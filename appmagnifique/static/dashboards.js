"use strict";
let dashboardPage = null;
let editingPanel = null;
let editorTypes = [];
let editorRequest = 0;
let dashboardRequest = 0;
let dashboardPages = [];
let dashboardFolders = [];
let selectedDashboardId = "";
let selectedFolderId = null;
const collapsedFolders = new Set();
const panelForm = $("panel-form");
let libraryEditor = null;
let libraryBusy = false;
let arrangingLibrary = false;
let libraryOrderBusy = false;
let libraryDrag = null;

function setDashboardMenuExpanded(expanded) {
  $("dashboard-explorer").hidden = !expanded;
  $("dashboard-menu-toggle").setAttribute("aria-expanded", String(expanded));
}

$("dashboard-menu-toggle").addEventListener("click", () => {
  const expanded = $("dashboard-explorer").hidden;
  setDashboardMenuExpanded(expanded);
  if (expanded) run(loadDashboards);
});

function resetDashboards() {
  dashboardPage = null;
  editingPanel = null;
  dashboardRequest++;
  editorRequest++;
  $("panel-dialog").close();
  closeLibrary();
  dashboardPages = [];
  dashboardFolders = [];
  selectedDashboardId = "";
  selectedFolderId = null;
  collapsedFolders.clear();
  arrangingLibrary = false;
  libraryOrderBusy = false;
  libraryDrag = null;
  $("dashboard-tree").replaceChildren();
  $("dashboard-page-name").textContent = "Dashboard pages";
  $("dashboard-page-path").textContent = "Choose a page or create one in the explorer.";
  updateFolderControls();
  updateDashboardControls();
  $("dashboard-panels").replaceChildren();
  panelForm.reset();
}

async function loadDashboards(preferred) {
  const request = ++dashboardRequest;
  const { dashboards, folders } = await api("/api/dashboards");
  if (request !== dashboardRequest) return;
  const selected = preferred || new URLSearchParams(location.hash.slice(1)).get("dashboard") || selectedDashboardId;
  dashboardPages = dashboards;
  dashboardFolders = folders;
  const next = dashboards.find((page) => page.id === selected) || dashboards[0];
  if (next && (portalPage === "dashboards" || preferred)
    && (next.id !== selectedDashboardId || preferred)) selectedFolderId = next.folder_id;
  if (!folders.some((folder) => folder.id === selectedFolderId)) selectedFolderId = null;
  selectedDashboardId = next?.id || "";
  renderDashboardTree();
  if (portalPage === "dashboards") await loadDashboardPage();
}

function folderPath(folderId) {
  const names = [];
  while (folderId) {
    const folder = dashboardFolders.find((item) => item.id === folderId);
    if (!folder) break;
    names.unshift(folder.name);
    folderId = folder.parent_id;
  }
  return ["All dashboards", ...names].join(" / ");
}

function updateFolderControls() {
  $("folder-location").textContent = `New items in: ${folderPath(selectedFolderId)}`;
  $("dashboard-root").classList.toggle("selected-folder", selectedFolderId === null);
  for (const summary of $("dashboard-tree").querySelectorAll("[data-folder-id]")) {
    summary.classList.toggle("selected-folder", summary.dataset.folderId === selectedFolderId);
  }
  $("reorder-library").setAttribute("aria-pressed", String(arrangingLibrary));
  $("reorder-library").disabled = libraryOrderBusy;
  iconControl($("reorder-library"), arrangingLibrary ? "check-lg" : "arrow-down-up",
    arrangingLibrary ? "Finish reordering pages and folders" : "Reorder pages and folders");
  $("library-order-help").hidden = !arrangingLibrary;
  $("dashboard-tree").classList.toggle("reordering", arrangingLibrary);
}

function libraryChildren(parentId) {
  return [
    ...dashboardFolders.filter((item) => item.parent_id === parentId).map((item) => ({ ...item, kind: "folder" })),
    ...dashboardPages.filter((item) => item.folder_id === parentId).map((item) => ({ ...item, kind: "page" })),
  ].sort((a, b) => a.position - b.position || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

async function saveLibraryOrder(parentId, items, focused = document.activeElement?.dataset.orderFocus) {
  if (libraryOrderBusy) return;
  libraryOrderBusy = true;
  libraryDrag = null;
  renderDashboardTree();
  try {
    await api("/api/dashboards/order", "PATCH", {
      parent_id: parentId, items: items.map(({ kind, id }) => ({ kind, id })),
    });
    items.forEach((item, position) => {
      const saved = (item.kind === "folder" ? dashboardFolders : dashboardPages).find((entry) => entry.id === item.id);
      if (saved) saved.position = position;
    });
    message("Dashboard library order saved.", "success");
  } catch (error) {
    await loadDashboards();
    throw error;
  } finally {
    libraryOrderBusy = false;
    renderDashboardTree(focused);
  }
}

function clearLibraryDrop() {
  for (const row of $("dashboard-tree").querySelectorAll(".drop-before, .drop-after")) {
    row.classList.remove("drop-before", "drop-after");
  }
}

function libraryOrderControls(row, item, parentId, siblings) {
  const index = siblings.findIndex((entry) => entry.id === item.id && entry.kind === item.kind);
  const grip = iconAction(`Drag ${item.kind} ${item.name} to reorder`, "grip-vertical",
    () => message("Drag the handle to a sibling, or use the up and down arrows.", "success"), "order-grip");
  grip.draggable = !libraryOrderBusy;
  grip.disabled = libraryOrderBusy;
  grip.dataset.orderFocus = `${item.kind}-${item.id}-grip`;
  grip.setAttribute("aria-describedby", "library-order-help");
  grip.addEventListener("dragstart", (event) => {
    if (libraryOrderBusy) { event.preventDefault(); return; }
    libraryDrag = { ...item, parentId };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", item.id);
    hideHints();
  });
  grip.addEventListener("dragend", () => { libraryDrag = null; clearLibraryDrop(); });
  row.append(grip);
  for (const [direction, offset] of [["up", -1], ["down", 1]]) {
    const button = iconAction(`Move ${item.kind} ${item.name} ${direction}`, `arrow-${direction}`, async () => {
      const reordered = [...siblings];
      [reordered[index], reordered[index + offset]] = [reordered[index + offset], reordered[index]];
      await saveLibraryOrder(parentId, reordered, `${item.kind}-${item.id}-${direction}`);
    });
    button.disabled = libraryOrderBusy || index + offset < 0 || index + offset >= siblings.length;
    button.dataset.orderFocus = `${item.kind}-${item.id}-${direction}`;
    row.append(button);
  }
  const validDrop = () => libraryDrag && !libraryOrderBusy && libraryDrag.parentId === parentId
    && (libraryDrag.id !== item.id || libraryDrag.kind !== item.kind);
  row.addEventListener("dragover", (event) => {
    clearLibraryDrop();
    if (!validDrop()) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    row.classList.add(event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2
      ? "drop-before" : "drop-after");
  });
  row.addEventListener("dragleave", (event) => {
    if (!row.contains(event.relatedTarget)) row.classList.remove("drop-before", "drop-after");
  });
  row.addEventListener("drop", (event) => {
    if (!validDrop()) return;
    event.preventDefault();
    event.stopPropagation();
    const after = event.clientY >= row.getBoundingClientRect().top + row.offsetHeight / 2;
    const reordered = siblings.filter((entry) => entry.id !== libraryDrag.id || entry.kind !== libraryDrag.kind);
    const target = reordered.findIndex((entry) => entry.id === item.id && entry.kind === item.kind);
    reordered.splice(target + Number(after), 0, libraryDrag);
    libraryDrag = null;
    clearLibraryDrop();
    if (reordered.some((entry, position) => entry.id !== siblings[position].id || entry.kind !== siblings[position].kind)) {
      run(() => saveLibraryOrder(parentId, reordered));
    }
  });
}

function renderDashboardTree(focusedOrder = document.activeElement?.dataset.orderFocus) {
  const focusedPage = document.activeElement?.dataset.pageId;
  const focusedFolder = document.activeElement?.dataset.folderId;
  hideHints();
  const ancestors = new Set();
  let parent = dashboardPages.find((page) => page.id === selectedDashboardId)?.folder_id;
  while (parent) {
    ancestors.add(parent);
    parent = dashboardFolders.find((folder) => folder.id === parent)?.parent_id;
  }
  function branch(parentId, depth = 0) {
    const list = element("ul", "", `explorer-list${depth >= 5 ? " explorer-deep" : ""}`);
    const siblings = libraryChildren(parentId);
    for (const entry of siblings) {
      if (entry.kind === "folder") {
        const folder = entry;
        const item = element("li", "");
        const details = element("details", "", "explorer-folder");
        details.open = ancestors.has(folder.id) || !collapsedFolders.has(folder.id);
        const summary = element("summary", "");
        const name = element("span", folder.name, "explorer-name");
        const icon = element("i", "", "bi bi-folder2");
        icon.setAttribute("aria-hidden", "true");
        summary.append(icon, name);
        if (arrangingLibrary) libraryOrderControls(summary, folder, parentId, siblings);
        else summary.append(iconAction(`Edit folder ${folder.name}`, "sliders", () => openLibrary("folder-edit", folder)));
        summary.dataset.folderId = folder.id;
        summary.addEventListener("click", () => { selectedFolderId = folder.id; updateFolderControls(); });
        details.addEventListener("toggle", () => {
          if (details.open) collapsedFolders.delete(folder.id);
          else collapsedFolders.add(folder.id);
        });
        details.append(summary, branch(folder.id, depth + 1));
        item.append(details);
        list.append(item);
        continue;
      }
      const page = entry;
      const item = element("li", "", "explorer-page-row");
      const link = element("a", page.name, "explorer-page");
      const icon = element("i", "", "bi bi-globe2");
      icon.setAttribute("aria-hidden", "true");
      link.prepend(icon);
      link.href = `/dashboards#dashboard=${page.id}`;
      link.dataset.pageId = page.id;
      link.title = `${page.name} (${page.panel_count} graphs)`;
      if (portalPage === "dashboards" && page.id === selectedDashboardId) link.setAttribute("aria-current", "page");
      link.addEventListener("click", () => {
        selectedFolderId = page.folder_id;
        updateFolderControls();
        if (innerWidth < 992 && document.body.classList.contains("sidebar-open")) $("sidebar-toggle").click();
      });
      item.append(link);
      if (arrangingLibrary) libraryOrderControls(item, page, parentId, siblings);
      else item.append(iconAction(`Move page ${page.name}`, "folder-symlink", () => openLibrary("page-move", page)));
      list.append(item);
    }
    return list;
  }
  $("dashboard-tree").replaceChildren(branch(null));
  if (!dashboardPages.length && !dashboardFolders.length) {
    $("dashboard-tree").append(element("p", "No pages or folders yet.", "muted"));
  }
  updateFolderControls();
  if (focusedPage) $("dashboard-tree").querySelector(`[data-page-id="${focusedPage}"]`)?.focus({ preventScroll: true });
  if (focusedFolder) $("dashboard-tree").querySelector(`[data-folder-id="${focusedFolder}"]`)?.focus({ preventScroll: true });
  if (focusedOrder) {
    const control = $("dashboard-tree").querySelector(`[data-order-focus="${focusedOrder}"]`);
    const fallback = $("dashboard-tree").querySelector(`[data-order-focus="${focusedOrder.replace(/-(up|down)$/, "-grip")}"]`);
    (control?.disabled ? fallback : control)?.focus({ preventScroll: true });
  }
}

$("reorder-library").addEventListener("click", () => {
  arrangingLibrary = !arrangingLibrary;
  libraryDrag = null;
  renderDashboardTree();
});

window.addEventListener("hashchange", () => {
  if (csrf && portalPage === "dashboards") run(loadDashboards);
});

function updateDashboardControls() {
  for (const id of ["rename-page", "delete-page", "move-page"]) $(id).disabled = !dashboardPage;
  $("add-panel").disabled = !dashboardPage || !projectList.length;
}

async function loadDashboardPage() {
  hideHints();
  const selected = selectedDashboardId;
  const request = ++dashboardRequest;
  dashboardPage = null;
  updateDashboardControls();
  $("dashboard-panels").replaceChildren();
  if (!selected) {
    dashboardPage = null;
    $("dashboard-page-name").textContent = "Dashboard pages";
    $("dashboard-page-path").textContent = "Choose a page or create one in the explorer.";
    $("dashboard-panels").append(element("p", "Create a dashboard page to start adding graphs.", "empty"));
    history.replaceState(null, "", location.pathname + location.search);
    return;
  }
  const page = await api(`/api/dashboards/${selected}`);
  if (request !== dashboardRequest) return;
  dashboardPage = page;
  $("dashboard-page-name").textContent = page.name;
  $("dashboard-page-path").textContent = folderPath(page.folder_id);
  updateDashboardControls();
  history.replaceState(null, "", `#dashboard=${selected}`);
  if (!page.panels.length) {
    $("dashboard-panels").append(element("p", "This page is empty. Add a graph to visualize an event metric.", "empty"));
  }
  await Promise.all(page.panels.map(async (panel, index) => {
    const card = element("article", "", `graph-panel card ${panel.width === "full" ? "full" : ""}`);
    card.dataset.panelId = panel.id;
    const heading = element("div", "", "heading");
    const title = element("div", "");
    title.append(element("h3", panel.title), element("p", `${projectList.find((project) => project.id === panel.project_id)?.name || "Project"} · ${panel.event_type === "*" ? "All events (*)" : panel.event_type} · ${panel.aggregation} ${panel.metric}`));
    const controls = element("div", "", "actions");
    const move = async (offset) => {
      const order = dashboardPage.panels.map((item) => item.id);
      [order[index], order[index + offset]] = [order[index + offset], order[index]];
      await api(`/api/dashboards/${page.id}`, "PATCH", { panel_order: order });
      await loadDashboardPage();
    };
    const up = action("Move up", () => move(-1)); up.disabled = index === 0;
    const down = action("Move down", () => move(1)); down.disabled = index === page.panels.length - 1;
    controls.append(action("Edit", () => openPanelEditor(panel)), up, down,
      action(panel.width === "full" ? "Half width" : "Full width", async () => {
        await api(`/api/dashboards/${page.id}/panels/${panel.id}`, "PATCH", { width: panel.width === "full" ? "half" : "full" });
        await loadDashboardPage();
      }), action("Remove", async () => {
        if (!confirm(`Remove graph "${panel.title}"? Telemetry will not be deleted.`)) return;
        await api(`/api/dashboards/${page.id}/panels/${panel.id}`, "DELETE");
        await loadDashboards(page.id);
      }, "danger"));
    heading.append(title, controls);
    const chart = element("div", "Loading graph…", "graph-content");
    card.append(heading, chart);
    $("dashboard-panels").append(card);
    try {
      const result = await api(`/api/dashboards/${page.id}/panels/${panel.id}/data`);
      if (request !== dashboardRequest) return;
      ChartRenderer.render(chart, panel, result);
      card.append(element("p", `${result.scanned.toLocaleString()} events scanned · ${result.skipped.toLocaleString()} missing/invalid values skipped`, "graph-note"));
    } catch (error) {
      if (request === dashboardRequest) chart.textContent = error.message;
    }
  }));
}

function panelError(text = "") {
  $("panel-error").textContent = text;
  $("panel-error").hidden = !text;
}

function updateEditorMetrics() {
  const type = editorTypes.find((item) => item.type === $("graph-event-type").value);
  const metric = $("graph-metric").value || editingPanel?.metric;
  const grouping = $("graph-group-metric").value || editingPanel?.group_metric;
  for (const id of ["graph-metric", "graph-group-metric"]) {
    $(id).replaceChildren();
    for (const field of type?.metrics || []) {
      $(id).add(new Option(`${field.path === "$events" ? "Event count ($events)" : field.path} · ${field.kinds.join("/")}`, field.path));
    }
  }
  if (type?.metrics.some((field) => field.path === metric)) $("graph-metric").value = metric;
  if (type?.metrics.some((field) => field.path === grouping)) $("graph-group-metric").value = grouping;
  if (type?.type === "*" && $("graph-metric").value === "$events" && metric !== "$events") {
    panelForm.elements.aggregation.value = "count";
  }
  $("graph-event-help").textContent = type?.type === "*"
    ? type.metrics.length > 1
      ? "Only fields shared by all received event types are available. Choose Event count ($events) to count events without a payload field."
      : "No payload fields are shared by all received event types. Use Event count ($events) to count events without a payload field."
    : "Fields include all metrics received for the selected event type.";
  updateCountLabel();
  $("graph-group-metric").disabled = $("graph-group-by").value !== "metric";
  $("save-panel").disabled = !type;
}

function updateCountLabel() {
  panelForm.elements.aggregation.querySelector('option[value="count"]').textContent =
    $("graph-metric").value === "$events" ? "Count events" : "Count non-null values";
}

function selectEventCount() {
  if ($("graph-event-type").value === "*" && $("graph-metric").value === "$events") {
    panelForm.elements.aggregation.value = "count";
  }
  updateCountLabel();
}

async function loadEditorTypes() {
  const projectId = $("graph-project").value;
  const request = ++editorRequest;
  $("save-panel").disabled = true;
  $("graph-event-type").replaceChildren(new Option("Loading event types…", ""));
  $("graph-metric").replaceChildren();
  $("graph-group-metric").replaceChildren();
  if (!projectId) return;
  const result = await api(`/api/projects/${projectId}/event-types`);
  if (request !== editorRequest || !$("panel-dialog").open) return;
  editorTypes = result.event_types;
  $("graph-event-type").replaceChildren();
  for (const type of editorTypes) {
    $("graph-event-type").add(new Option(type.type === "*" ? "* \u2014 All events" : type.type, type.type));
  }
  if (editingPanel?.project_id === projectId && editorTypes.some((item) => item.type === editingPanel.event_type)) {
    $("graph-event-type").value = editingPanel.event_type;
  }
  if (!editorTypes.length) {
    $("graph-event-type").add(new Option("No events received yet", ""));
    panelError("Send telemetry to this project first so event types and metrics can be discovered.");
  } else panelError();
  updateEditorMetrics();
}

async function openPanelEditor(panel = null) {
  editingPanel = panel;
  panelForm.reset();
  panelError();
  $("panel-editor-title").textContent = panel ? "Edit graph" : "Add graph";
  $("graph-project").replaceChildren();
  for (const project of projectList) $("graph-project").add(new Option(project.name, project.id));
  if (panel) {
    for (const [field, value] of Object.entries(panel)) {
      const input = panelForm.elements.namedItem(field);
      if (input && !["event_type", "metric", "group_metric"].includes(field)) input.value = value;
    }
  }
  $("panel-dialog").showModal();
  try { await loadEditorTypes(); } catch (error) { panelError(error.message); }
}

function closeLibrary() {
  hideHints();
  $("library-dialog").close();
  libraryEditor = null;
  libraryBusy = false;
}

function openLibrary(mode, item = null) {
  hideHints();
  const folder = mode.startsWith("folder");
  const creating = mode.endsWith("create");
  const moving = mode === "page-move";
  const current = creating ? selectedFolderId : folder ? item.parent_id : item.folder_id;
  libraryEditor = { mode, item, current };
  libraryBusy = false;
  $("library-form").reset();
  $("library-error").hidden = true;
  $("library-title").textContent = creating ? `New ${folder ? "folder" : "page"}`
    : moving ? `Move page "${item.name}"` : folder ? `Folder settings: ${item.name}` : `Page settings: ${item.name}`;
  $("library-description").textContent = `Currently in: ${folderPath(current)}. ${moving
    ? "Choose where this page should appear. Its graphs and bookmark stay the same."
    : creating ? "Give it a name and choose its folder." : "Rename it or choose a new destination folder."}`;
  $("library-name-field").hidden = moving;
  $("library-name").hidden = moving;
  $("library-name").required = !moving;
  $("library-name").value = creating ? "" : item.name;
  $("library-target").replaceChildren(new Option("All dashboards", ""));
  for (const destination of [...dashboardFolders].sort((a, b) => folderPath(a.id).localeCompare(folderPath(b.id)))) {
    let parent = destination.id;
    while (parent && !(folder && item && parent === item.id)) {
      parent = dashboardFolders.find((entry) => entry.id === parent)?.parent_id;
    }
    if (!parent) $("library-target").add(new Option(folderPath(destination.id), destination.id));
  }
  $("library-target").value = current || "";
  const occupied = folder && item && (dashboardFolders.some((entry) => entry.parent_id === item.id)
    || dashboardPages.some((entry) => entry.folder_id === item.id));
  $("library-delete").hidden = mode !== "folder-edit";
  $("library-delete").disabled = Boolean(occupied);
  $("library-help").textContent = folder ? (occupied ? "This folder is not empty. Move its contents before deleting it."
    : "Moving a folder also moves its contents. Only empty folders can be deleted.")
    : "Choose All dashboards to place this page at the top level.";
  iconControl($("library-save"), moving ? "folder-check" : "check-lg",
    creating ? `Create ${folder ? "folder" : "page"}` : moving ? "Move page" : `Save ${folder ? "folder" : "page"}`);
  updateLibrarySave();
  $("library-dialog").showModal();
  (moving ? $("library-target") : $("library-name")).focus();
}

function updateLibrarySave() {
  $("library-save").disabled = libraryBusy || !libraryEditor || (libraryEditor.mode === "page-move"
    && ($("library-target").value || null) === libraryEditor.current);
  $("library-name").disabled = libraryBusy;
  $("library-target").disabled = libraryBusy;
  $("library-delete").disabled = libraryBusy || !libraryEditor?.item
    || dashboardFolders.some((item) => item.parent_id === libraryEditor.item.id)
    || dashboardPages.some((item) => item.folder_id === libraryEditor.item.id);
}

$("new-page").addEventListener("click", () => openLibrary("page-create"));
$("new-folder").addEventListener("click", () => openLibrary("folder-create"));
$("library-cancel").addEventListener("click", closeLibrary);
$("library-dialog").addEventListener("cancel", () => { libraryEditor = null; hideHints(); });
$("library-target").addEventListener("change", updateLibrarySave);
$("library-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const editor = libraryEditor;
  if (!editor || libraryBusy) return;
  hideHints();
  libraryBusy = true;
  updateLibrarySave();
  $("library-error").hidden = true;
  try {
    const folder = editor.mode.startsWith("folder");
    const creating = editor.mode.endsWith("create");
    const destination = $("library-target").value || null;
    const data = { [folder ? "parent_id" : "folder_id"]: destination };
    if (editor.mode !== "page-move") data.name = $("library-name").value;
    const result = await api(`/api/${folder ? "dashboard-folders" : "dashboards"}${creating ? "" : "/" + editor.item.id}`,
      creating ? "POST" : "PATCH", data);
    if (!csrf) return;
    if (folder) selectedFolderId = result.id;
    if (!folder && creating && portalPage !== "dashboards") {
      closeLibrary();
      location.assign(`/dashboards#dashboard=${result.id}`);
      return;
    }
    await loadDashboards(folder ? undefined : result.id);
    if (libraryEditor === editor) {
      closeLibrary();
      $(portalPage === "dashboards" ? "dashboard-page-name" : "dashboard-menu-toggle").focus({ preventScroll: true });
      message(editor.mode === "page-move" ? `Page moved to ${folderPath(destination)}.`
        : `${folder ? "Folder" : "Page"} saved in ${folderPath(destination)}.`, "success");
    }
  } catch (error) {
    if (libraryEditor === editor) {
      $("library-error").textContent = error.message;
      $("library-error").hidden = false;
    }
  } finally {
    if (libraryEditor === editor) {
      libraryBusy = false;
      updateLibrarySave();
    }
  }
});
$("library-delete").addEventListener("click", async () => {
  const editor = libraryEditor;
  if (!editor?.item || editor.mode !== "folder-edit") return;
  if (!confirm(`Delete folder "${editor.item.name}"? Only empty folders can be deleted.`)) return;
  libraryBusy = true;
  updateLibrarySave();
  try {
    await api(`/api/dashboard-folders/${editor.item.id}`, "DELETE");
    if (!csrf) return;
    selectedFolderId = editor.item.parent_id;
    collapsedFolders.delete(editor.item.id);
    await loadDashboards();
    if (libraryEditor === editor) closeLibrary();
  } catch (error) {
    if (libraryEditor === editor) {
      $("library-error").textContent = error.message;
      $("library-error").hidden = false;
      libraryBusy = false;
      updateLibrarySave();
    }
  }
});
$("dashboard-root").addEventListener("click", () => { selectedFolderId = null; updateFolderControls(); });
$("move-page").addEventListener("click", () => openLibrary("page-move", dashboardPage));
$("add-panel").addEventListener("click", () => run(() => openPanelEditor(), $("add-panel")));
$("rename-page").addEventListener("click", () => openLibrary("page-edit", dashboardPage));
$("delete-page").addEventListener("click", () => run(async () => {
  if (!confirm(`Delete page "${dashboardPage.name}" and its graphs? Telemetry will not be deleted.`)) return;
  await api(`/api/dashboards/${dashboardPage.id}`, "DELETE");
  await loadDashboards();
}, $("delete-page")).finally(updateDashboardControls));
$("close-panel").addEventListener("click", () => { editorRequest++; $("panel-dialog").close(); });
$("panel-dialog").addEventListener("cancel", () => { editorRequest++; });
$("graph-project").addEventListener("change", () => {
  loadEditorTypes().catch((error) => panelError(error.message));
});
$("graph-event-type").addEventListener("change", () => { updateEditorMetrics(); selectEventCount(); });
$("graph-metric").addEventListener("change", selectEventCount);
$("graph-group-by").addEventListener("change", updateEditorMetrics);
panelForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  $("save-panel").disabled = true;
  panelError();
  try {
    const data = Object.fromEntries(new FormData(panelForm));
    if (!data.group_metric) data.group_metric = "";
    data.bucket = Number(data.bucket); data.time_range = Number(data.time_range);
    const path = `/api/dashboards/${dashboardPage.id}/panels${editingPanel ? "/" + editingPanel.id : ""}`;
    await api(path, editingPanel ? "PATCH" : "POST", data);
    $("panel-dialog").close();
    await loadDashboards(dashboardPage.id);
  } catch (error) { panelError(error.message); }
  finally { $("save-panel").disabled = !editorTypes.length; }
});
