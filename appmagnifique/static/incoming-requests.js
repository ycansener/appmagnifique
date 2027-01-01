"use strict";
let incomingRequest = 0;
let incomingOffset = 0;
let incomingLimit = 50;

function resetIncomingRequests() {
  incomingRequest++;
  incomingOffset = 0;
  for (const id of ["incoming-rows", "incoming-chart"]) $(id).replaceChildren();
  for (const id of ["incoming-range", "incoming-chart-summary"]) $(id).textContent = "";
  setFilterOptions("incoming-project", [], []);
  setFilterOptions("incoming-status", [], []);
  $("incoming-time-range").value = "86400";
  $("incoming-limit").value = "50";
  $("incoming-results").hidden = true;
  $("incoming-loading").hidden = true;
}

async function loadIncomingRequests(reset = false) {
  const request = ++incomingRequest;
  const query = new URLSearchParams(location.search);
  if (reset) for (const key of ["until", "snapshot", "offset"]) query.delete(key);
  $("incoming-time-range").value = query.get("range") || "86400";
  $("incoming-limit").value = query.get("limit") || "50";
  $("incoming-results").hidden = true;
  $("incoming-loading").hidden = false;
  try {
    const choices = await api("/api/filter-options");
    if (request !== incomingRequest || !csrf || portalPage !== "incoming-requests") return;
    const projects = new Map([...choices.incoming_projects, ...projectList].map((project) => [project.id, project.name]));
    setFilterOptions("incoming-project", [{ value: "none", label: "N/A" },
      ...[...projects].map(([value, label]) => ({ value, label }))], query.getAll("project_id"));
    setFilterOptions("incoming-status", choices.statuses.map((status) => ({ value: status, label: String(status) })),
      query.getAll("status"));
    const result = await api(`/api/incoming-requests?${query}`);
    if (request !== incomingRequest || !csrf || portalPage !== "incoming-requests") return;
    incomingOffset = result.offset;
    incomingLimit = result.limit;
    for (const key of ["until", "snapshot", "range", "limit", "offset"]) query.set(key, result[key]);
    history.replaceState(null, "", `/incoming-requests?${query}`);
    $("incoming-rows").replaceChildren();
    for (const entry of result.requests) {
      const row = element("tr", "");
      for (const value of [new Date(entry.received_at).toLocaleString(), entry.path, entry.method,
        entry.status, entry.project_name, entry.error_message || "\u2014"]) row.append(element("td", value));
      $("incoming-rows").append(row);
    }
    ChartRenderer.render($("incoming-chart"), {
      title: "Incoming requests by project and HTTP status", chart_type: "line", group_by: "time", color: "#086f68",
    }, { series: result.chart.series.map((series) => ({
      name: `${series.project_name} \u00b7 HTTP ${series.status}`,
      points: result.chart.labels.map((label, index) => ({ label, value: series.values[index] })),
    })) });
    $("incoming-chart-summary").textContent = `${result.total.toLocaleString()} requests in ${result.bucket / 60}-minute buckets. Each line is a project/status pair; empty buckets are zero. Times are UTC.`;
    $("incoming-range").textContent = result.requests.length
      ? `${result.offset + 1}-${result.offset + result.requests.length} of ${result.total.toLocaleString()} requests`
      : `${result.total.toLocaleString()} requests`;
    $("incoming-empty").hidden = result.requests.length > 0;
    $("incoming-previous").disabled = result.offset === 0;
    $("incoming-next").disabled = result.offset + result.limit >= result.total;
    $("incoming-results").hidden = false;
  } finally {
    if (request === incomingRequest) $("incoming-loading").hidden = true;
  }
}

function filterIncomingRequests(offset = 0, paging = false) {
  const query = paging ? new URLSearchParams(location.search) : new URLSearchParams();
  writeFilterQuery(query, "project_id", "incoming-project");
  writeFilterQuery(query, "status", "incoming-status");
  for (const [key, value] of [
    ["range", $("incoming-time-range").value], ["limit", $("incoming-limit").value],
  ]) {
    if (value) query.set(key, value);
    else query.delete(key);
  }
  query.set("offset", offset);
  history.replaceState(null, "", `/incoming-requests?${query}`);
  return loadIncomingRequests();
}

$("incoming-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  run(() => filterIncomingRequests(), event.submitter);
});
$("incoming-previous").addEventListener("click", () =>
  run(() => filterIncomingRequests(Math.max(0, incomingOffset - incomingLimit), true)));
$("incoming-next").addEventListener("click", () =>
  run(() => filterIncomingRequests(incomingOffset + incomingLimit, true)));
