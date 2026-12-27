"use strict";
let dashboardPage = null;
let editingPanel = null;
let editorTypes = [];
let editorRequest = 0;
let dashboardRequest = 0;
const panelForm = $("panel-form");

function resetDashboards() {
  dashboardPage = null;
  editingPanel = null;
  dashboardRequest++;
  editorRequest++;
  $("panel-dialog").close();
  $("dashboard-select").replaceChildren(new Option("Choose a page", ""));
  $("dashboard-panels").replaceChildren();
  panelForm.reset();
}

async function loadDashboards(preferred) {
  const request = ++dashboardRequest;
  const { dashboards } = await api("/api/dashboards");
  if (request !== dashboardRequest) return;
  const selected = preferred || new URLSearchParams(location.hash.slice(1)).get("dashboard") || $("dashboard-select").value;
  $("dashboard-select").replaceChildren(new Option("Choose a page", ""));
  for (const page of dashboards) $("dashboard-select").add(new Option(`${page.name} (${page.panel_count})`, page.id));
  $("dashboard-select").value = dashboards.some((page) => page.id === selected) ? selected : dashboards[0]?.id || "";
  await loadDashboardPage();
}

window.addEventListener("hashchange", () => {
  if (csrf && portalPage === "dashboards") run(loadDashboards);
});

async function loadDashboardPage() {
  const selected = $("dashboard-select").value;
  const request = ++dashboardRequest;
  $("dashboard-panels").replaceChildren();
  for (const id of ["rename-page", "delete-page", "add-panel"]) $(id).disabled = !selected;
  if (!selected) {
    dashboardPage = null;
    $("dashboard-panels").append(element("p", "Create a dashboard page to start adding graphs.", "empty"));
    history.replaceState(null, "", location.pathname + location.search);
    return;
  }
  const page = await api(`/api/dashboards/${selected}`);
  if (request !== dashboardRequest) return;
  dashboardPage = page;
  $("add-panel").disabled = !projectList.length;
  history.replaceState(null, "", `#dashboard=${selected}`);
  if (!page.panels.length) {
    $("dashboard-panels").append(element("p", "This page is empty. Add a graph to visualize an event metric.", "empty"));
  }
  await Promise.all(page.panels.map(async (panel, index) => {
    const card = element("article", "", `graph-panel ${panel.width === "full" ? "full" : ""}`);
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
    const page = await api("/api/dashboards", "POST", { name: $("page-name").value });
    event.target.reset();
    await loadDashboards(page.id);
  }, event.submitter);
});
$("dashboard-select").addEventListener("change", () => run(loadDashboardPage));
$("add-panel").addEventListener("click", () => run(() => openPanelEditor(), $("add-panel")));
$("rename-page").addEventListener("click", () => run(async () => {
  const name = prompt("Dashboard page name", dashboardPage.name);
  if (name === null) return;
  await api(`/api/dashboards/${dashboardPage.id}`, "PATCH", { name });
  await loadDashboards(dashboardPage.id);
}, $("rename-page")));
$("delete-page").addEventListener("click", () => run(async () => {
  if (!confirm(`Delete page "${dashboardPage.name}" and its graphs? Telemetry will not be deleted.`)) return;
  await api(`/api/dashboards/${dashboardPage.id}`, "DELETE");
  await loadDashboards();
}, $("delete-page")));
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
