"use strict";
let moderationRequest = 0;
let moderationOffset = 0;
let moderationLimit = 50;

function resetModeration() {
  moderationRequest++;
  moderationOffset = 0;
  for (const id of ["moderation-clients", "moderation-distribution", "moderation-chart", "moderation-client-actions"]) {
    $(id).replaceChildren();
  }
  for (const id of ["moderation-client-id", "moderation-client-summary", "moderation-ban-note", "moderation-range"]) {
    $(id).textContent = "";
  }
  $("moderation-search").value = "";
  $("moderation-project").replaceChildren(new Option("All projects", ""));
  for (const id of ["moderation-list", "moderation-detail", "moderation-loading"]) $(id).hidden = true;
}

function moderationBanButton(client) {
  const label = `${client.banned ? "Unban" : "Ban"} client ${client.client_id}`;
  return iconAction(label, client.banned ? "person-check" : "person-fill-slash", async () => {
    const banned = !client.banned;
    if (banned && !confirm(`Ban client "${client.client_id}" across ALL projects? New events will be rejected. Existing telemetry will not be deleted.`)) return;
    await api("/api/moderation/client", "PATCH", { client_id: client.client_id, banned });
    if (!banned && !client.event_count && new URLSearchParams(location.search).has("client_id")) {
      const target = new URL(location.href);
      target.searchParams.delete("client_id");
      history.replaceState(null, "", target.pathname + target.search);
    }
    await loadModeration();
    message(banned ? "Client banned across all projects." : "Client unbanned. New telemetry is allowed again.", "success");
  }, client.banned ? "" : "danger");
}

function moderationTime(value) {
  return value ? new Date(value).toLocaleString() : "Never";
}

async function loadModeration() {
  const request = ++moderationRequest;
  const query = new URLSearchParams(location.search);
  const clientId = query.get("client_id");
  $("moderation-project").replaceChildren(new Option("All projects", ""));
  for (const project of projectList) $("moderation-project").add(new Option(project.name, project.id));
  $("moderation-project").value = query.get("project_id") || "";
  $("moderation-search").value = query.get("search") || "";
  $("moderation-search-field").hidden = clientId !== null;
  $("moderation-list").hidden = true;
  $("moderation-detail").hidden = true;
  $("moderation-loading").hidden = false;
  hideHints();
  try {
    const result = await api(`/api/moderation/${clientId !== null ? "client" : "clients"}?${query}`);
    if (request !== moderationRequest || !csrf || portalPage !== "moderation") return;
    if (clientId !== null) renderModerationClient(result, query);
    else renderModerationClients(result, query);
  } finally {
    if (request === moderationRequest) $("moderation-loading").hidden = true;
  }
}

function renderModerationClients(result, query) {
  moderationOffset = result.offset;
  moderationLimit = result.limit;
  $("moderation-search").value = query.get("search") || "";
  $("moderation-clients").replaceChildren();
  for (const client of result.clients) {
    const row = element("tr", "");
    const id = element("td", "");
    const link = element("a", client.client_id);
    const target = new URLSearchParams(query);
    target.set("client_id", client.client_id);
    link.href = `/moderation?${target}`;
    id.append(link);
    const projects = element("td", "");
    for (const project of client.projects) {
      const projectLink = element("a", project.name, "d-block");
      const filter = new URLSearchParams(query);
      filter.set("project_id", project.id);
      filter.delete("offset");
      projectLink.href = `/moderation?${filter}`;
      projects.append(projectLink);
    }
    if (!client.projects.length) projects.textContent = "No retained events";
    const status = element("td", "");
    status.append(element("span", client.banned ? "Banned" : "Allowed", `badge${client.banned ? " off" : ""}`));
    const controls = element("td", "");
    controls.append(moderationBanButton(client));
    row.append(id, projects, element("td", client.event_count.toLocaleString()),
      element("td", moderationTime(client.last_received_at)), status, controls);
    $("moderation-clients").append(row);
  }
  $("moderation-empty").hidden = result.clients.length > 0;
  $("moderation-range").textContent = result.clients.length
    ? `${result.offset + 1}-${result.offset + result.clients.length} of ${result.total.toLocaleString()} clients`
    : `${result.total.toLocaleString()} clients`;
  $("moderation-previous").disabled = result.offset === 0;
  $("moderation-next").disabled = result.offset + result.limit >= result.total;
  $("moderation-list").hidden = false;
}

function renderModerationClient(client, query) {
  const back = new URLSearchParams(query);
  back.delete("client_id");
  $("moderation-back").href = `/moderation${back.size ? `?${back}` : ""}`;
  $("moderation-client-id").textContent = client.client_id;
  const scope = client.project_id
    ? `in ${projectList.find((project) => project.id === client.project_id)?.name || "the selected project"}`
    : "across all projects";
  $("moderation-client-summary").textContent = `${client.event_count.toLocaleString()} accepted events ${scope}. First received: ${moderationTime(client.first_received_at)}. Last received: ${moderationTime(client.last_received_at)}.`;
  $("moderation-client-actions").replaceChildren(moderationBanButton(client));
  $("moderation-ban-note").hidden = !client.banned;
  $("moderation-ban-note").textContent = client.banned
    ? `Banned since ${moderationTime(client.banned_at)}. New events with this client ID are rejected across all projects.` : "";
  $("moderation-distribution").replaceChildren();
  for (const type of client.event_types) {
    const row = element("tr", "");
    row.append(element("td", type.type), element("td", type.event_count.toLocaleString()),
      element("td", `${(type.event_count / client.event_count * 100).toFixed(1)}%`));
    $("moderation-distribution").append(row);
  }
  ChartRenderer.render($("moderation-chart"), {
    title: "Events by type", chart_type: "bar", group_by: "metric", color: "#086f68",
  }, { points: client.event_types.slice(0, 10).map((type) => ({ label: type.type, value: type.event_count })) });
  $("moderation-detail").hidden = false;
}

function filterModeration(offset = 0) {
  const query = new URLSearchParams();
  const clientId = new URLSearchParams(location.search).get("client_id");
  if (clientId !== null) query.set("client_id", clientId);
  if ($("moderation-project").value) query.set("project_id", $("moderation-project").value);
  const search = $("moderation-search").value;
  if (search) query.set("search", search);
  if (offset) query.set("offset", offset);
  query.set("limit", moderationLimit);
  history.replaceState(null, "", `/moderation?${query}`);
  return loadModeration();
}

$("moderation-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  run(() => filterModeration(), event.submitter);
});
$("moderation-project").addEventListener("change", () => run(() => filterModeration()));
$("moderation-previous").addEventListener("click", () =>
  run(() => filterModeration(Math.max(0, moderationOffset - moderationLimit))));
$("moderation-next").addEventListener("click", () =>
  run(() => filterModeration(moderationOffset + moderationLimit)));
