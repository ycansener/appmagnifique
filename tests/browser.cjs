// Optional browser regression test; requires Playwright and an installed Chromium browser.
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

async function main() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "appmagnifique-browser-"));
  const root = path.resolve(__dirname, "..");
  const password = "browser-test-admin-password";
  const projectSecret = "browser-project-environment-secret";
  let server;
  let browser;
  let page;
  try {
    const cert = path.join(temp, "cert.pem");
    const key = path.join(temp, "key.pem");
    const windowsOpenSSL = path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
    const openssl = process.env.OPENSSL_BIN || (process.platform === "win32" && existsSync(windowsOpenSSL) ? windowsOpenSSL : "openssl");
    const generated = spawnSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], { timeout: 30000 });
    if (generated.error) throw generated.error;
    assert.equal(generated.status, 0, generated.stderr.toString());
    const code = [
      "import sys,ssl",
      `sys.path.insert(0, ${JSON.stringify(root)})`,
      "from appmagnifique.server import Server, Store",
      "context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)",
      `context.load_cert_chain(${JSON.stringify(cert)}, ${JSON.stringify(key)})`,
      `s = Server(('127.0.0.1', 0), Store(${JSON.stringify(path.join(temp, "db.sqlite3"))}), '${password}', tls_context=context, projects={'Browser project': '${projectSecret}', 'Other project': 'other-project-environment-secret'})`,
      "print(s.server_port, flush=True)",
      "s.serve_forever()",
    ].join("; ");
    server = spawn(process.env.PYTHON_BIN || "python", ["-c", code], { stdio: ["ignore", "pipe", "pipe"] });
    const request = (url, options = {}) => new Promise((resolve, reject) => {
      const { body, ...config } = options;
      const outgoing = https.request(url, { ...config, ca: readFileSync(cert) }, (response) => {
        response.resume();
        response.on("end", () => resolve(response));
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
    const port = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Server startup timed out")), 10000);
      server.stdout.on("data", (chunk) => {
        output += chunk.toString();
        if (output.includes("\n")) { clearTimeout(timer); resolve(Number(output.trim())); }
      });
      server.once("error", (error) => { clearTimeout(timer); reject(error); });
      server.once("exit", (status) => { clearTimeout(timer); reject(new Error(`Server exited: ${status}`)); });
      server.stderr.on("data", (chunk) => process.stderr.write(chunk));
    });
    const base = `https://127.0.0.1:${port}`;
    assert.equal((await request(`${base}/health`)).statusCode, 200);
    browser = await chromium.launch({
      headless: true,
      timeout: 15000,
      ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
    });
    page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => { errors.push(error.message); console.error("Browser page error:", error.message); });
    const requestedPaths = [];
    page.on("request", (request) => requestedPaths.push(new URL(request.url()).pathname));
    const expectPage = async (name) => {
      await page.locator(`#${name}-page`).waitFor({ state: "visible" });
      assert.equal(new URL(page.url()).pathname, `/${name}`);
      const title = name[0].toUpperCase() + name.slice(1);
      assert.equal(await page.title(), `${title} \u00b7 appmagnifique`);
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
      assert.equal(await page.locator('#portal-nav [aria-current="page"]').getAttribute("href"), `/${name}`);
      for (const other of ["projects", "dashboards", "events"].filter((other) => other !== name)) {
        assert.equal(await page.locator(`#${other}-page`).isVisible(), false);
      }
    };
    await page.goto(base);
    await page.waitForFunction(() => {
      const logo = document.querySelector(".brand-logo");
      return logo.complete && logo.naturalWidth > 0;
    });
    assert.equal(await page.getByRole("img", { name: "appmagnifique", exact: true }).count(), 1);
    assert.equal(await page.locator('link[rel="icon"]').getAttribute("href"), "/favicon.svg");
    const favicon = await page.request.get(`${base}/favicon.svg`);
    assert.equal(favicon.status(), 200);
    assert.ok(favicon.headers()["content-type"].startsWith("image/svg+xml"));
    await page.setViewportSize({ width: 320, height: 700 });
    assert.ok(await page.evaluate(() => {
      const logo = document.querySelector(".brand-logo").getBoundingClientRect();
      return logo.width > 0 && logo.left >= 0 && logo.right <= window.innerWidth;
    }));
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByLabel("Admin password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#portal").waitFor({ state: "visible" });
    await page.getByText("Environment-managed", { exact: true }).first().waitFor();
    await expectPage("projects");
    assert.ok(!requestedPaths.includes("/api/telemetry"));
    assert.ok(!requestedPaths.includes("/api/dashboards"));
    await page.setViewportSize({ width: 320, height: 700 });
    assert.ok(await page.evaluate(() => [...document.querySelectorAll("#portal-nav a")].every((link) => {
      const bounds = link.getBoundingClientRect();
      return bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth;
    })));
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.equal(await page.locator("#project-form").isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "Rotate secret", exact: true }).count(), 0);
    const endpoint = `${base}/v1/telemetry`;
    assert.equal(await page.getByLabel("Shared ingestion endpoint", { exact: true }).inputValue(), endpoint);
    assert.equal(await page.locator("#ingestion-endpoint").count(), 1);
    assert.ok(!(await page.locator("#projects").textContent()).includes("/v1/"));
    assert.ok(!(await page.locator("#projects").textContent()).includes("Project ID:"));
    const projectCard = page.locator(".project").filter({ has: page.locator("strong").filter({ hasText: "Browser project" }) });
    await projectCard.getByText("Project settings", { exact: true }).click();
    await projectCard.getByLabel("Accepted event types for Browser project", { exact: true }).fill("browser.event");
    await projectCard.getByRole("button", { name: "Save accepted events", exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll("#projects .project")].some((card) =>
      card.querySelector("strong").textContent.includes("Browser project")
      && card.querySelector("textarea").value === "browser.event" && !card.querySelector("details").open));
    const secret = projectSecret;
    assert.ok(endpoint.startsWith("https://"));
    const ingest = await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ type: "browser.event", payload: { message: "<script>throw Error('unsafe')</script>", duration: 42, status: "ok" },
        client_id: "browser-client", client_public_key: "browser-public-key", distro_id: "browser-distro", timestamp: "2026-12-27T08:00:00Z" }),
    });
    assert.equal(ingest.statusCode, 201);
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Events", exact: true }).click();
    await page.locator("#events summary").waitFor();
    await expectPage("events");
    assert.ok(!requestedPaths.includes("/api/dashboards"));
    assert.equal(await page.locator("#total").textContent(), "1");
    await page.locator("#events summary").click();
    assert.ok((await page.locator("#events pre").last().textContent()).includes("<script>"));
    assert.equal(await page.locator("#events pre").first().textContent(), "browser-public-key");
    await page.getByText("Client: browser-client", { exact: true }).waitFor();
    await page.getByText("Distro: browser-distro", { exact: true }).waitFor();
    await page.locator("#project-filter").selectOption({ label: "Browser project" });
    await page.locator("#type-filter").fill("missing");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByText("No telemetry matches these filters.").waitFor();
    await page.locator("#type-filter").fill("browser.event");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.locator("#events summary").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("type"), "browser.event");
    assert.ok(new URL(page.url()).searchParams.get("project_id"));
    assert.equal((await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ event_type: "browser.event", payload: { duration: 21, requests: 2, status: "bad" },
        client_id: "other-client", client_public_key: "other-public-key", distro_id: "other-distro", timestamp: "2026-12-27T09:00:00Z" }),
    })).statusCode, 201);
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Dashboards", exact: true }).click();
    await expectPage("dashboards");
    await page.goBack();
    await page.locator("#events summary").first().waitFor();
    await expectPage("events");
    assert.equal(await page.locator("#project-filter option:checked").textContent(), "Browser project");
    assert.equal(await page.locator("#type-filter").inputValue(), "browser.event");
    await page.goForward();
    await expectPage("dashboards");
    await page.getByLabel("New page name", { exact: true }).fill("Browser dashboard");
    await page.getByRole("button", { name: "Create page", exact: true }).click();
    await page.getByText("This page is empty. Add a graph to visualize an event metric.").waitFor();
    for (const chartType of ["bar", "line", "area", "pie", "table", "stat"]) {
      console.log(`Checking ${chartType} dashboard panel.`);
      await page.getByRole("button", { name: "Add graph", exact: true }).click();
      await page.getByLabel("Graph project", { exact: true }).selectOption({ label: "Browser project" });
      await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
      await page.getByLabel("Graph title", { exact: true }).fill(`${chartType} duration`);
      await page.getByLabel("Graph type", { exact: true }).selectOption(chartType);
      await page.getByLabel("Graph event type", { exact: true }).selectOption("browser.event");
      assert.equal(await page.locator('#graph-metric option[value="/requests"]').count(), 1);
      assert.equal(await page.locator('#graph-metric option[value="/message"]').count(), 1);
      await page.getByLabel("Graph metric", { exact: true }).selectOption("/duration");
      await page.getByLabel("Calculation", { exact: true }).selectOption(chartType === "table" ? "raw" : chartType === "line" ? "avg" : "sum");
      await page.getByLabel("Group by", { exact: true }).selectOption(chartType === "pie" ? "metric" : "all");
      if (chartType === "pie") await page.getByLabel("Grouping metric", { exact: true }).selectOption("/status");
      if (chartType === "line") await page.getByLabel("Arithmetic formula (optional)", { exact: true }).fill('value / metric("/requests")');
      await page.getByLabel("Time range", { exact: true }).selectOption("0");
      console.log(`Saving ${chartType} dashboard panel.`);
      await page.getByRole("button", { name: "Save graph", exact: true }).click();
      await page.locator("#panel-dialog").waitFor({ state: "hidden" });
      await page.getByRole("heading", { name: `${chartType} duration`, exact: true }).waitFor();
    }
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    assert.equal(await page.locator(".graph-panel").count(), 6);
    assert.equal(await page.locator(".chart-stat").textContent(), "63");
    const lineCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "line duration", exact: true }) });
    assert.ok((await lineCard.locator(".graph-note").textContent()).includes("1 missing/invalid"));
    assert.equal(await lineCard.locator("svg title").first().textContent(), "All events: 10.5");
    const barCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "bar duration", exact: true }) });
    await barCard.getByRole("button", { name: "Edit", exact: true }).click();
    await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
    await page.getByLabel("Graph title", { exact: true }).fill("Edited duration");
    await page.getByLabel("Panel width", { exact: true }).selectOption("full");
    await page.getByRole("button", { name: "Save graph", exact: true }).click();
    await page.locator("#panel-dialog").waitFor({ state: "hidden" });
    const editedCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "Edited duration", exact: true }) });
    await editedCard.waitFor();
    assert.ok((await editedCard.getAttribute("class")).includes("full"));
    await editedCard.getByRole("button", { name: "Move down", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".graph-panel")[1]?.querySelector("h3")?.textContent === "Edited duration");
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    assert.equal(await page.locator(".graph-panel").nth(1).locator("h3").textContent(), "Edited duration");
    assert.ok((await page.locator(".graph-panel").nth(1).getAttribute("class")).includes("full"));
    await expectPage("dashboards");
    const savedDashboard = new URL(page.url());
    const dashboardId = await page.locator("#dashboard-select").inputValue();
    assert.equal(savedDashboard.hash, `#dashboard=${dashboardId}`);
    await page.getByLabel("New page name", { exact: true }).fill("Another dashboard");
    await page.getByRole("button", { name: "Create page", exact: true }).click();
    await page.getByText("This page is empty. Add a graph to visualize an event metric.").waitFor();
    await page.goto(savedDashboard.href);
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    await expectPage("dashboards");
    assert.equal(await page.locator("#dashboard-select").inputValue(), dashboardId);
    await page.goto(`${base}/${savedDashboard.hash}`);
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    await expectPage("dashboards");
    assert.equal(await page.locator("#dashboard-select").inputValue(), dashboardId);
    const timePositions = await page.evaluate(() => {
      const container = document.createElement("div");
      ChartRenderer.render(container, { chart_type: "line", group_by: "time", title: "Time axis", color: "#086f68" }, {
        points: [{ label: "2026-12-27T08:00:00Z", value: 1 }, { label: "2026-12-27T08:01:00Z", value: 2 },
          { label: "2026-12-27T09:00:00Z", value: 3 }],
      });
      return [...container.querySelectorAll("circle")].map((point) => Number(point.getAttribute("cx")));
    });
    assert.ok(timePositions[1] - timePositions[0] < (timePositions[2] - timePositions[1]) / 50);
    assert.equal(await page.getByRole("button", { name: "Pause", exact: true }).count(), 0);
    assert.equal((await request(`${base}/v1/projects/Other%20project/telemetry`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ payload: {} }),
    })).statusCode, 401);
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#projects").textContent(), "");
    await page.goBack();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#portal").isVisible(), false);
    assert.equal(await page.locator("#panel-dialog").isVisible(), false);
    await page.goto(`${base}/events?type=browser.event`);
    await page.getByLabel("Admin password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#events summary").first().waitFor();
    await expectPage("events");
    assert.equal(await page.locator("#type-filter").inputValue(), "browser.event");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
  } catch (error) {
    console.error("Browser regression failed before cleanup:", error);
    throw error;
  } finally {
    if (page && !page.isClosed()) await page.close();
    if (browser) await browser.close();
    if (server && server.exitCode === null) {
      const stopped = new Promise((resolve) => server.once("exit", resolve));
      server.kill();
      await stopped;
    }
    await rm(temp, { recursive: true, force: true });
  }
  console.log("Browser regression passed: separate pages, direct links, history, dashboard bookmarks, responsive navigation, environment-managed projects, isolated HTTPS ingestion, metric union, six graph types, formulas, editing, sizing, ordering, reload persistence, filters, logout.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
