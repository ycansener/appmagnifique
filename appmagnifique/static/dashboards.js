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

function resetDashboards() {
  dashboardPage = null;
  editingPanel = null;
  dashboardRequest++;
  editorRequest++;
  $("panel-dialog").close();
  dashboardPages = [];
  dashboardFolders = [];
  selectedDashboardId = "";
  selectedFolderId = null;
  collapsedFolders.clear();
  $("dashboard-tree").replaceChildren();
  $("folder-target").replaceChildren(new Option("All dashboards", ""));
  $("dashboard-page-name").textContent = "Dashboard pages";
  $("dashboard-page-path").textContent = "Choose a page or create one in the explorer.";
  updateFolderControls();
  updateDashboardControls();
  $("dashboard-panels").replaceChildren();
  $("folder-form").reset();
  $("page-form").reset();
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
  if (next && (next.id !== selectedDashboardId || preferred)) selectedFolderId = next.folder_id;
  if (!folders.some((folder) => folder.id === selectedFolderId)) selectedFolderId = null;
  selectedDashboardId = next?.id || "";
  renderDashboardTree();
  await loadDashboardPage();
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
  for (const id of ["rename-folder", "move-folder", "delete-folder"]) $(id).disabled = !selectedFolderId;
  $("move-page").disabled = !selectedDashboardId;
  for (const summary of $("dashboard-tree").querySelectorAll("[data-folder-id]")) {
    summary.classList.toggle("selected-folder", summary.dataset.folderId === selectedFolderId);
  }
}

function renderDashboardTree() {
  const focusedPage = document.activeElement?.dataset.pageId;
  const focusedFolder = document.activeElement?.dataset.folderId;
  const destination = $("folder-target").value;
  $("folder-target").replaceChildren(new Option("All dashboards", ""));
  const sortedFolders = [...dashboardFolders].sort((a, b) => folderPath(a.id).localeCompare(folderPath(b.id)));
  for (const folder of sortedFolders) $("folder-target").add(new Option(folderPath(folder.id), folder.id));
  if (dashboardFolders.some((folder) => folder.id === destination)) $("folder-target").value = destination;
  const ancestors = new Set();
  let parent = dashboardPages.find((page) => page.id === selectedDashboardId)?.folder_id;
  while (parent) {
    ancestors.add(parent);
    parent = dashboardFolders.find((folder) => folder.id === parent)?.parent_id;
  }
  function branch(parentId, depth = 0) {
    const list = element("ul", "", `explorer-list${depth >= 5 ? " explorer-deep" : ""}`);
    for (const folder of sortedFolders.filter((item) => item.parent_id === parentId)) {
      const item = element("li", "");
      const details = element("details", "", "explorer-folder");
      details.open = ancestors.has(folder.id) || !collapsedFolders.has(folder.id);
      const summary = element("summary", folder.name);
      summary.dataset.folderId = folder.id;
      summary.addEventListener("click", () => { selectedFolderId = folder.id; updateFolderControls(); });
      details.addEventListener("toggle", () => {
        if (details.open) collapsedFolders.delete(folder.id);
        else collapsedFolders.add(folder.id);
      });
      details.append(summary, branch(folder.id, depth + 1));
      item.append(details);
      list.append(item);
    }
    for (const page of dashboardPages.filter((item) => item.folder_id === parentId)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
      const item = element("li", "");
      const link = element("a", page.name, "explorer-page");
      link.href = `#dashboard=${page.id}`;
      link.dataset.pageId = page.id;
      link.title = `${page.name} (${page.panel_count} graphs)`;
      if (page.id === selectedDashboardId) link.setAttribute("aria-current", "page");
      link.addEventListener("click", () => {
        selectedFolderId = page.folder_id;
        updateFolderControls();
        if (innerWidth < 992 && document.body.classList.contains("sidebar-open")) $("sidebar-toggle").click();
      });
      item.append(link);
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
}

window.addEventListener("hashchange", () => {
  if (csrf && portalPage === "dashboards") run(loadDashboards);
});

function updateDashboardControls() {
  for (const id of ["rename-page", "delete-page"]) $(id).disabled = !dashboardPage;
  $("add-panel").disabled = !dashboardPage || !projectList.length;
}

async function loadDashboardPage() {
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
    title.append(element("h3", panel.title), element("p", `${projectList.find((project) => project.id === panel.project_id)?.name || "Project"} · ${panel.event_type} · ${panel.aggregation} ${panel.metric}`));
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
  $("graph-group-metric").disabled = $("graph-group-by").value !== "metric";
  $("save-panel").disabled = !type;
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
  for (const type of editorTypes) $("graph-event-type").add(new Option(type.type, type.type));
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

$("page-form").addEventListener("submit", (event) => {
  event.preventDefault();
  run(async () => {
    const page = await api("/api/dashboards", "POST", { name: $("page-name").value, folder_id: selectedFolderId });
    event.target.reset();
    await loadDashboards(page.id);
  }, event.submitter);
});
$("folder-form").addEventListener("submit", (event) => {
  event.preventDefault();
  run(async () => {
    const folder = await api("/api/dashboard-folders", "POST", { name: $("folder-name").value, parent_id: selectedFolderId });
    event.target.reset();
    selectedFolderId = folder.id;
    await loadDashboards();
  }, event.submitter);
});
$("dashboard-root").addEventListener("click", () => { selectedFolderId = null; updateFolderControls(); });
$("rename-folder").addEventListener("click", () => run(async () => {
  const folder = dashboardFolders.find((item) => item.id === selectedFolderId);
  const name = prompt("Folder name", folder.name);
  if (name === null) return;
  await api(`/api/dashboard-folders/${folder.id}`, "PATCH", { name });
  await loadDashboards();
}, $("rename-folder")).finally(updateFolderControls));
$("move-folder").addEventListener("click", () => run(async () => {
  await api(`/api/dashboard-folders/${selectedFolderId}`, "PATCH", { parent_id: $("folder-target").value || null });
  await loadDashboards();
}, $("move-folder")).finally(updateFolderControls));
$("move-page").addEventListener("click", () => run(async () => {
  await api(`/api/dashboards/${selectedDashboardId}`, "PATCH", { folder_id: $("folder-target").value || null });
  await loadDashboards(selectedDashboardId);
}, $("move-page")).finally(updateFolderControls));
$("delete-folder").addEventListener("click", () => run(async () => {
  const folder = dashboardFolders.find((item) => item.id === selectedFolderId);
  if (!confirm(`Delete folder "${folder.name}"? Only empty folders can be deleted.`)) return;
  await api(`/api/dashboard-folders/${folder.id}`, "DELETE");
  selectedFolderId = folder.parent_id;
  collapsedFolders.delete(folder.id);
  await loadDashboards();
}, $("delete-folder")).finally(updateFolderControls));
$("add-panel").addEventListener("click", () => run(() => openPanelEditor(), $("add-panel")));
$("rename-page").addEventListener("click", () => run(async () => {
  const name = prompt("Dashboard page name", dashboardPage.name);
  if (name === null) return;
  await api(`/api/dashboards/${dashboardPage.id}`, "PATCH", { name });
  await loadDashboards(dashboardPage.id);
}, $("rename-page")).finally(updateDashboardControls));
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
$("graph-event-type").addEventListener("change", updateEditorMetrics);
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
