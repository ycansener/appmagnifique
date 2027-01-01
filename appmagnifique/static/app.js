"use strict";
let csrf = "";
let nextBefore = null;
let activeFilters = new URLSearchParams();
let projectList = [];
let portalPage = "projects";
const portalPages = {
  projects: ["Projects", "Manage your projects and ingestion secrets."],
  dashboards: ["Dashboards", "Build and explore your saved telemetry dashboards."],
  events: ["Events", "Inspect and filter the telemetry arriving from your projects."],
  "incoming-requests": ["Incoming Requests", "Inspect HTTP traffic, failures, and request volume across projects."],
  moderation: ["Moderation", "Inspect client activity and control telemetry access."],
};
const $ = (id) => document.getElementById(id);

function message(text = "", kind = "warning") {
  $("message").textContent = text;
  $("message").className = `alert alert-${kind}`;
  $("message").hidden = !text;
}

function showLogin() {
  csrf = "";
  $("portal").hidden = true;
  $("logout").hidden = true;
  $("login").hidden = false;
  $("app-sidebar").hidden = true;
  $("sidebar-toggle").hidden = true;
  $("sidebar-open").hidden = true;
  setDashboardMenuExpanded(false);
  document.body.classList.add("auth-screen");
  document.body.classList.remove("sidebar-open", "sidebar-collapse");
  document.title = "Sign in \u00b7 appmagnifique";
  clearSecret();
  $("projects").replaceChildren();
  $("events").replaceChildren();
  closeFilters();
  for (const id of filterControls.keys()) setFilterOptions(id, [], []);
  resetDashboards();
  resetModeration();
  resetIncomingRequests();
}

async function api(path, method = "GET", body) {
  const headers = { "X-CSRF-Token": csrf };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method, headers, credentials: "same-origin",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/login") showLogin();
    throw new Error(data.error || "Request failed.");
  }
  return data;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  styleControl(node);
  return node;
}

function styleControl(node) {
  if (node.matches('input:not([type="checkbox"]), textarea')) node.classList.add("form-control");
  if (node.matches("select")) node.classList.add("form-select");
  if (node.matches("button") && !node.classList.contains("btn")) {
    node.classList.add("btn", node.classList.contains("primary") ? "btn-primary"
      : node.classList.contains("danger") ? "btn-outline-danger" : "btn-outline-secondary");
  }
  if (node.matches("button[data-icon]")) {
    iconControl(node, node.dataset.icon, node.getAttribute("aria-label") || node.textContent.trim());
  }
}

function iconControl(button, icon, label) {
  const image = document.createElement("i");
  image.className = `bi bi-${icon}`;
  image.setAttribute("aria-hidden", "true");
  button.replaceChildren(image);
  button.classList.add("icon-button");
  button.dataset.hint = "";
  button.setAttribute("aria-label", label);
  button.removeAttribute("title");
}

let activeHint = null;
function hideHints() {
  if (activeHint) { activeHint.dispose(); activeHint = null; }
}
function showHint(event) {
  const control = event.target.closest("[data-hint]");
  if (!control || control.contains(event.relatedTarget)) return;
  hideHints();
  activeHint = new bootstrap.Tooltip(control, {
    title: () => control.getAttribute("aria-label"),
    container: control.closest("dialog") || document.body,
    trigger: "manual", animation: false, placement: "top",
  });
  activeHint.show();
}
document.addEventListener("pointerover", showHint);
document.addEventListener("focusin", showHint);
for (const event of ["pointerout", "focusout"]) document.addEventListener(event, (event) => {
  const control = event.target.closest("[data-hint]");
  if (control && !control.contains(event.relatedTarget)) hideHints();
});
for (const event of ["click", "scroll", "pointerdown"]) document.addEventListener(event, hideHints, true);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") hideHints(); });

function iconAction(label, icon, callback, className = "") {
  const button = element("button", "", className);
  iconControl(button, icon, label);
  button.type = "button";
  button.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); run(callback, button); });
  return button;
}

function action(label, callback, className) {
  const icons = { Rename: "pencil", Pause: "pause", Enable: "play", "Rotate secret": "key",
    Delete: "trash", Edit: "pencil-square", "Move up": "arrow-up", "Move down": "arrow-down",
    "Half width": "layout-split", "Full width": "arrows-fullscreen", Remove: "trash" };
  return iconAction(label, icons[label], callback, className);
}

async function run(callback, button) {
  hideHints();
  if (button) button.disabled = true;
  message();
  try { await callback(); } catch (error) { message(error.message); }
  finally { if (button) button.disabled = false; }
}

function clearSecret() {
  $("credential").hidden = true;
  $("new-secret").value = "";
}

function revealSecret(secret) {
  $("new-secret").value = secret;
  $("credential").hidden = false;
  $("credential").scrollIntoView({ behavior: "smooth", block: "center" });
}

async function loadProjects() {
  const { projects, management } = await api("/api/projects");
  const managed = management === "environment";
  $("project-form").hidden = managed;
  $("project-management-note").textContent = managed
    ? "Projects and secrets are managed through APPMAGNIFIQUE_PROJECTS. Update the environment variable and restart to apply changes."
    : "Web-managed projects. Enter a name to generate a secret; only its SHA-256 hash is stored.";
  if (managed) clearSecret();
  projectList = projects;
  $("total").textContent = projects.reduce((sum, p) => sum + p.event_count, 0).toLocaleString();
  $("today").textContent = projects.reduce((sum, p) => sum + p.events_today, 0).toLocaleString();
  $("active").textContent = projects.filter((p) => p.enabled).length;
  hideHints();
  $("projects").replaceChildren();
  for (const project of projects) {
    const row = element("article", "", "project card");
    const info = element("div", "");
    const title = element("strong", project.name);
    title.append(element("span", project.enabled ? "Active" : "Paused", `badge${project.enabled ? "" : " off"}`));
    info.append(title, element("p", `${project.event_count.toLocaleString()} events · ${project.last_received_at ? "Last received " + new Date(project.last_received_at).toLocaleString() : "Waiting for first event"}`));
    info.append(element("p", project.allowed_event_types.length
      ? `Accepted event types: ${project.allowed_event_types.join(", ")}`
      : "No accepted event types. Configure project settings before sending telemetry."));
    const actions = element("div", "", "actions");
    if (managed) {
      actions.append(element("span", project.enabled ? "Environment-managed" : "Not configured · history retained", "muted"));
    } else actions.append(
      action("Rename", async () => {
        const name = prompt("Project name", project.name);
        if (name === null) return;
        await api(`/api/projects/${project.id}`, "PATCH", { name });
        await refresh();
      }),
      action(project.enabled ? "Pause" : "Enable", async () => {
        await api(`/api/projects/${project.id}`, "PATCH", { enabled: !project.enabled });
        await refresh();
      }),
      action("Rotate secret", async () => {
        if (!confirm(`Replace the secret for ${project.name}? The old secret will stop working immediately.`)) return;
        const { secret } = await api(`/api/projects/${project.id}/secret`, "POST", {});
        revealSecret(secret);
      }),
      action("Delete", async () => {
        if (!confirm(`Permanently delete ${project.name} and ALL of its telemetry? This cannot be undone.`)) return;
        await api(`/api/projects/${project.id}`, "DELETE");
        clearSecret();
        await refresh();
      }, "danger"),
    );
    const settings = element("details", "", "project-settings");
    settings.append(element("summary", "Project settings"));
    const form = element("form", "");
    const label = element("label", `Accepted event types for ${project.name}`);
    const input = element("textarea", "");
    input.rows = 4;
    input.value = project.allowed_event_types.join("\n");
    input.placeholder = "request.completed\nuser.signed_up";
    label.append(input);
    const save = element("button", "Save accepted events", "primary");
    iconControl(save, "check-lg", "Save accepted events");
    save.type = "submit";
    form.append(label, element("p", "One exact, case-sensitive event name per line (up to 100). An empty list rejects all events. Changes apply immediately; existing telemetry is retained."), save);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      run(async () => {
        const allowed_event_types = input.value.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
        await api(`/api/projects/${project.id}`, "PATCH", { allowed_event_types });
        await refresh();
      }, save);
    });
    settings.append(form);
    info.append(settings);
    row.append(info, actions);
    $("projects").append(row);
  }
  if (!projects.length) $("projects").append(element("p", managed
    ? "No projects configured. Add name/secret pairs to APPMAGNIFIQUE_PROJECTS and restart."
    : "No projects yet. Create one above to start ingesting.", "empty"));
  setFilterOptions("project-filter", projects.map((project) => ({ value: project.id, label: project.name })));
}

async function loadEvents(older = false) {
  const query = new URLSearchParams(activeFilters);
  if (older && nextBefore) query.set("before", nextBefore);
  const { events, next_before } = await api(`/api/telemetry?${query}`);
  if (!older) $("events").replaceChildren();
  for (const event of events) {
    const details = element("details", "", "event-item");
    const summary = element("summary", "");
    const time = element("time", new Date(event.received_at).toLocaleString());
    time.dateTime = event.received_at;
    summary.append(element("strong", event.type), element("span", event.project_name), time);
    details.append(summary, element("p", `Event #${event.id} · Occurred ${event.occurred_at}`));
    if (event.distro_id !== null) details.append(element("p", `Distro: ${event.distro_id}`));
    if (event.client_id !== null) details.append(element("p", `Client: ${event.client_id}`));
    if (event.client_public_key !== null) {
      details.append(element("p", "Client public key"), element("pre", event.client_public_key));
    }
    details.append(element("pre", JSON.stringify(event.payload, null, 2)));
    $("events").append(details);
  }
  if (!older && !events.length) $("events").append(element("p", "No telemetry matches these filters.", "empty"));
  nextBefore = next_before;
  $("more").hidden = !nextBefore;
}

async function refresh(restoreFilters = false) {
  await loadProjects();
  if (portalPage === "events") {
    const filterOptions = await api("/api/filter-options");
    const queryFilters = restoreFilters ? new URLSearchParams(location.search) : null;
    setFilterOptions("project-filter", projectList.map((project) => ({ value: project.id, label: project.name })),
      queryFilters ? queryFilters.getAll("project_id") : filterValues("project-filter"));
    setFilterOptions("type-filter", filterOptions.event_types.map((type) => ({ value: type, label: type })),
      queryFilters ? queryFilters.getAll("type") : filterValues("type-filter"));
    activeFilters = new URLSearchParams();
    writeFilterQuery(activeFilters, "project_id", "project-filter");
    writeFilterQuery(activeFilters, "type", "type-filter");
    const query = activeFilters.toString();
    history.replaceState(null, "", `/events${query ? `?${query}` : ""}`);
    await loadEvents();
  } else if (portalPage === "dashboards") await loadDashboards();
  else if (portalPage === "incoming-requests") await loadIncomingRequests(!restoreFilters);
  else if (portalPage === "moderation") await loadModeration();
}

async function showPortal() {
  clearSecret();
  const requested = location.pathname.slice(1);
  portalPage = Object.hasOwn(portalPages, requested) ? requested
    : new URLSearchParams(location.hash.slice(1)).has("dashboard") ? "dashboards" : "projects";
  if (location.pathname === "/") {
    history.replaceState(null, "", `/${portalPage}${location.search}${location.hash}`);
  }
  const [title, description] = portalPages[portalPage];
  $("page-title").textContent = title;
  $("page-description").textContent = description;
  document.title = `${title} \u00b7 appmagnifique`;
  for (const page of Object.keys(portalPages)) $(`${page}-page`).hidden = page !== portalPage;
  for (const link of $("portal-nav").querySelectorAll(".nav-link")) {
    link.classList.toggle("active", link.pathname === `/${portalPage}`);
    if (link.pathname === `/${portalPage}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  const endpoint = new URL("/v1/telemetry", location.origin);
  endpoint.protocol = "https:";
  $("ingestion-endpoint").value = endpoint.href;
  $("login").hidden = true;
  $("portal").hidden = false;
  $("logout").hidden = false;
  $("app-sidebar").hidden = false;
  $("sidebar-toggle").hidden = false;
  $("sidebar-open").hidden = false;
  if (portalPage === "dashboards") setDashboardMenuExpanded(true);
  document.body.classList.remove("auth-screen");
  adminlte.PushMenu.getOrCreateInstance($("app-sidebar")).init();
  await refresh(true);
}

$("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  run(async () => {
    const result = await api("/api/login", "POST", { password: new FormData(event.target).get("password") });
    csrf = result.csrf;
    event.target.reset();
    await showPortal();
  }, event.submitter);
});
$("project-form").addEventListener("submit", (event) => {
  event.preventDefault();
  run(async () => {
    const form = new FormData(event.target);
    const data = { name: form.get("name") };
    const project = await api("/api/projects", "POST", data);
    event.target.reset();
    revealSecret(project.secret);
    await refresh();
  }, event.submitter);
});
$("filter-form").addEventListener("submit", (event) => {
  event.preventDefault();
  run(refresh, event.submitter);
});
$("refresh").addEventListener("click", () => run(refresh, $("refresh")));
$("more").addEventListener("click", () => run(() => loadEvents(true), $("more")));
$("dismiss-secret").addEventListener("click", clearSecret);
$("logout").addEventListener("click", () => run(async () => {
  await api("/api/logout", "POST");
  showLogin();
}, $("logout")));
async function restoreSession() {
  try { csrf = (await api("/api/session")).csrf; }
  catch { showLogin(); return; }
  await showPortal();
}
document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll("input, textarea, select, button").forEach(styleControl);
  run(restoreSession);
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) run(restoreSession);
});
window.addEventListener("pagehide", () => {
  hideHints();
  clearSecret();
  $("panel-dialog").close();
  $("library-dialog").close();
  $("portal").hidden = true;
  $("logout").hidden = true;
  $("app-sidebar").hidden = true;
  $("sidebar-toggle").hidden = true;
  $("sidebar-open").hidden = true;
});
