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
    const externalRequests = [];
    page.on("request", (request) => {
      if (new URL(request.url()).origin !== base) externalRequests.push(request.url());
    });
    page.on("console", (entry) => {
      if (entry.type() === "error" && /Content Security Policy|Refused to/.test(entry.text())) errors.push(entry.text());
    });
    const expectPage = async (name) => {
      await page.locator(`#${name}-page`).waitFor({ state: "visible" });
      assert.equal(new URL(page.url()).pathname, `/${name}`);
      const title = name === "incoming-requests" ? "Incoming Requests" : name[0].toUpperCase() + name.slice(1);
      assert.equal(await page.title(), `${title} \u00b7 appmagnifique`);
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
      assert.equal(await page.locator('#portal-nav .nav-link[aria-current="page"]').getAttribute("href"), `/${name}`);
      for (const other of ["projects", "dashboards", "events", "incoming-requests", "moderation"].filter((other) => other !== name)) {
        assert.equal(await page.locator(`#${other}-page`).isVisible(), false);
      }
    };
    const openFilter = async (id) => {
      const field = page.locator(`#${id}`);
      const toggle = field.locator(".filter-toggle");
      if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
      await field.locator(".filter-dropdown").waitFor({ state: "visible" });
      return field;
    };
    const chooseFilter = async (id, labels) => {
      const field = await openFilter(id);
      await field.getByRole("button", { name: "Clear", exact: true }).click();
      for (const label of labels) await field.getByRole("checkbox", { name: label, exact: true }).check();
      await page.keyboard.press("Escape");
      assert.equal(await field.locator(".filter-toggle").getAttribute("aria-expanded"), "false");
    };
    const selectedFilter = (id) => page.locator(`#${id} input:checked`).evaluateAll((inputs) =>
      inputs.map((input) => input.nextElementSibling.textContent));
    const library = page.locator("#library-dialog");
    const createLibraryItem = async (kind, name, options = {}) => {
      await page.getByRole("button", { name: `New ${kind}`, exact: true }).click();
      if (options.checkValidation) {
        await library.getByLabel("Name").fill("   ");
        await library.getByRole("button", { name: `Create ${kind}`, exact: true }).click();
        await library.locator("#library-error").waitFor({ state: "visible" });
        assert.equal(await library.getByRole("button", { name: `Create ${kind}`, exact: true }).isEnabled(), true);
      }
      if (options.destination !== undefined) {
        await library.getByLabel("Destination folder", { exact: true }).selectOption(options.destination);
      }
      await library.getByLabel("Name").fill(name);
      await library.getByRole("button", { name: `Create ${kind}`, exact: true }).hover();
      await library.getByRole("tooltip").waitFor();
      await library.getByRole("button", { name: `Create ${kind}`, exact: true }).click();
      await library.waitFor({ state: "hidden" });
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
    assert.ok(requestedPaths.includes("/vendor/adminlte.min.css"));
    assert.ok(requestedPaths.includes("/vendor/adminlte.min.js"));
    await expectPage("projects");
    const palette = () => page.evaluate(() => ({
      body: getComputedStyle(document.body).backgroundColor,
      card: getComputedStyle(document.querySelector("#projects-page .card")).backgroundColor,
      input: getComputedStyle(document.querySelector("#projects textarea")).backgroundColor,
      heading: getComputedStyle(document.querySelector("#page-title")).color,
      sidebar: getComputedStyle(document.querySelector("#app-sidebar")).backgroundColor,
      sidebarText: getComputedStyle(document.querySelector("#app-sidebar")).color,
    }));
    const lightPalette = await palette();
    const themeToggle = page.getByRole("button", { name: "Dark theme", exact: true });
    await themeToggle.click();
    assert.equal(await themeToggle.getAttribute("aria-pressed"), "true");
    const darkPalette = await palette();
    for (const component of ["body", "card", "input", "heading", "sidebar", "sidebarText"]) {
      assert.notEqual(darkPalette[component], lightPalette[component], `${component} should use the selected palette`);
    }
    assert.equal(lightPalette.sidebar, lightPalette.card);
    assert.equal(darkPalette.sidebar, darkPalette.card);
    await page.reload();
    await expectPage("projects");
    assert.equal(await page.locator("html").getAttribute("data-bs-theme"), "dark");
    assert.equal(await themeToggle.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#app-sidebar").evaluate((sidebar) => getComputedStyle(sidebar).backgroundColor), darkPalette.sidebar);
    const expectLayout = async () => {
      await page.waitForFunction(() => {
        const bounds = (selector) => document.querySelector(selector).getBoundingClientRect();
        const main = bounds(".app-main"), sidebar = bounds("#app-sidebar");
        const desktop = matchMedia("(min-width:992px)").matches;
        const logout = bounds("#logout"), refresh = bounds("#refresh");
        return Math.abs(main.top) < 1
          && main.right <= innerWidth + 1
          && refresh.right <= main.right
          && document.documentElement.scrollWidth <= innerWidth
          && (!desktop || (Math.abs(sidebar.right - main.left) < 1
            && logout.left >= sidebar.left && logout.right <= sidebar.right));
      });
      assert.ok(await page.evaluate(() => {
        const main = document.querySelector(".app-main").getBoundingClientRect();
        const metrics = document.querySelector(".metrics").getBoundingClientRect();
        const link = document.querySelector("#portal-nav .active");
        return Math.abs(metrics.left - main.left - parseFloat(getComputedStyle(document.querySelector(".app-main")).paddingLeft)) < 1
          && getComputedStyle(link.querySelector("p")).color === getComputedStyle(link).color;
      }), "Content must use main padding and sidebar labels must inherit navigation contrast");
      assert.equal(await page.locator(".app-header").count(), 0);
      assert.equal(await page.locator("#portal #refresh").count(), 1);
      const toggle = page.locator(await page.evaluate(() => innerWidth >= 992 ? "#sidebar-toggle" : "#sidebar-open"));
      assert.ok(await toggle.isVisible());
      assert.ok(await toggle.evaluate((button) => {
        const box = button.getBoundingClientRect();
        return box.width >= 44 && box.height >= 44
          && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), "Navigation toggle must be visible, unobstructed, and large enough to tap");
    };
    await expectLayout();
    const refreshControl = page.getByRole("button", { name: "Refresh", exact: true });
    await refreshControl.hover();
    await page.getByRole("tooltip", { name: "Refresh", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await refreshControl.focus();
    await page.getByRole("tooltip", { name: "Refresh", exact: true }).waitFor();
    await page.keyboard.press("Tab");
    await page.getByRole("tooltip").waitFor({ state: "hidden" });
    assert.equal(await refreshControl.textContent(), "");
    assert.equal(await page.locator("#app-sidebar #logout").count(), 1);
    assert.ok(!requestedPaths.includes("/api/telemetry"));
    assert.ok(!requestedPaths.includes("/api/dashboards"));
    await page.setViewportSize({ width: 320, height: 700 });
    await expectLayout();
    await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await page.waitForFunction(() => document.body.classList.contains("sidebar-open"));
    await page.waitForFunction(() => [...document.querySelectorAll("#portal-nav a")].every((link) => {
      const bounds = link.getBoundingClientRect();
      return bounds.width > 0 && bounds.left >= 0 && bounds.right <= innerWidth;
    }));
    await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.waitForFunction(() => !document.body.classList.contains("sidebar-collapse"));
    await expectLayout();
    await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.waitForFunction(() => document.body.classList.contains("sidebar-collapse"));
    await page.waitForFunction(() => document.querySelector("#app-sidebar").getBoundingClientRect().width < 90);
    await expectLayout();
    assert.equal(await page.locator("#sidebar-toggle").getAttribute("aria-expanded"), "false");
    await page.reload();
    await expectPage("projects");
    await page.waitForFunction(() => document.querySelector("#app-sidebar").getBoundingClientRect().width < 90);
    await expectLayout();
    assert.equal(await page.locator("#sidebar-toggle").getAttribute("aria-expanded"), "false");
    await themeToggle.click();
    assert.equal(await page.locator("html").getAttribute("data-bs-theme"), "light");
    await themeToggle.click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    await page.getByLabel("Admin password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expectPage("projects");
    await page.waitForFunction(() => document.querySelector("#app-sidebar").getBoundingClientRect().width < 90);
    await expectLayout();
    await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    await page.waitForFunction(() => !document.body.classList.contains("sidebar-collapse"));
    await page.waitForFunction(() => document.querySelector("#app-sidebar").getBoundingClientRect().width > 200);
    await expectLayout();
    assert.equal(await page.locator("#sidebar-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("#project-form").isVisible(), false);
    assert.equal(await page.getByRole("button", { name: "Rotate secret", exact: true }).count(), 0);
    const endpoint = `${base}/v1/telemetry`;
    assert.equal(await page.getByLabel("Shared ingestion endpoint", { exact: true }).inputValue(), endpoint);
    assert.equal(await page.locator("#ingestion-endpoint").count(), 1);
    assert.ok(!(await page.locator("#projects").textContent()).includes("/v1/"));
    assert.ok(!(await page.locator("#projects").textContent()).includes("Project ID:"));
    const projectCard = page.locator(".project").filter({ has: page.locator("strong").filter({ hasText: "Browser project" }) });
    await projectCard.getByText("Project settings", { exact: true }).click();
    await projectCard.getByLabel("Accepted event types for Browser project", { exact: true }).fill("browser.event\nbrowser.other\nbrowser.zero");
    await projectCard.getByRole("button", { name: "Save accepted events", exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll("#projects .project")].some((card) =>
      card.querySelector("strong").textContent.includes("Browser project")
      && card.querySelector("textarea").value === "browser.event\nbrowser.other\nbrowser.zero" && !card.querySelector("details").open));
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
    await chooseFilter("project-filter", ["Browser project"]);
    await chooseFilter("type-filter", ["browser.zero"]);
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByText("No telemetry matches these filters.").waitFor();
    const eventTypes = await openFilter("type-filter");
    await eventTypes.getByRole("button", { name: "Select all", exact: true }).click();
    assert.deepEqual(await selectedFilter("type-filter"), ["browser.event", "browser.other", "browser.zero"]);
    assert.equal(await eventTypes.locator(".filter-dropdown").isVisible(), true);
    await eventTypes.getByRole("checkbox", { name: "browser.zero", exact: true }).uncheck();
    assert.deepEqual(await selectedFilter("type-filter"), ["browser.event", "browser.other"]);
    await eventTypes.getByRole("button", { name: "Clear", exact: true }).click();
    assert.deepEqual(await selectedFilter("type-filter"), []);
    assert.equal(await eventTypes.locator(".filter-toggle").textContent(), "All types");
    await page.keyboard.press("Escape");
    assert.equal(await eventTypes.locator(".filter-toggle").evaluate((node) => node === document.activeElement), true);
    await chooseFilter("type-filter", ["browser.event"]);
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.locator("#events summary").waitFor();
    assert.equal(new URL(page.url()).searchParams.get("type"), "browser.event");
    assert.ok(new URL(page.url()).searchParams.get("project_id"));
    assert.equal((await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ event_type: "browser.event", payload: { duration: 21, requests: 2, status: "bad" },
        client_id: "other-client", client_public_key: "other-public-key", distro_id: "other-distro", timestamp: "2026-12-27T09:00:00Z" }),
    })).statusCode, 201);
    console.log("Checking cascading dashboard navigation from another portal page.");
    const dashboardMenu = page.getByRole("button", { name: "Toggle dashboard menu", exact: true });
    assert.equal(await dashboardMenu.count(), 1);
    assert.equal(await page.locator("#dashboard-nav-item > #dashboard-explorer").count(), 1);
    assert.equal(await dashboardMenu.getAttribute("aria-expanded"), "false");
    await dashboardMenu.focus();
    await dashboardMenu.press("Enter");
    await page.getByText("No pages or folders yet.", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "All dashboards", exact: true }).count(), 0);
    assert.equal(await dashboardMenu.getAttribute("aria-expanded"), "true");
    await expectPage("events");
    await dashboardMenu.press("Space");
    assert.equal(await dashboardMenu.getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator("#dashboard-explorer").isVisible(), false);
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Dashboards", exact: true }).click();
    await expectPage("dashboards");
    assert.equal(await dashboardMenu.getAttribute("aria-expanded"), "true");
    await page.goBack();
    await page.locator("#events summary").first().waitFor();
    await expectPage("events");
    assert.deepEqual(await selectedFilter("project-filter"), ["Browser project"]);
    assert.deepEqual(await selectedFilter("type-filter"), ["browser.event"]);
    await page.goForward();
    await expectPage("dashboards");
    await createLibraryItem("folder", "Initial project", { checkValidation: true });
    await page.getByText("New items in: All dashboards / Initial project", { exact: true }).waitFor();
    await createLibraryItem("page", "Browser dashboard");
    await page.getByText("This page is empty. Add a graph to visualize an event metric.").waitFor();
    const checkPageIcon = async (name) => {
      const link = page.getByRole("navigation", { name: "Dashboard pages" }).getByRole("link", { name, exact: true });
      const icon = link.locator("i.bi-globe2");
      assert.equal(await icon.isVisible(), true);
      assert.equal(await icon.getAttribute("aria-hidden"), "true");
      const appearance = await icon.evaluate(async (item) => {
        await document.fonts.ready;
        const glyph = getComputedStyle(item, "::before");
        return { glyph: glyph.content, font: glyph.fontFamily, loaded: document.fonts.check("13px bootstrap-icons"),
          marker: getComputedStyle(item.parentElement, "::before").content,
          color: getComputedStyle(item).color, linkColor: getComputedStyle(item.parentElement).color };
      });
      assert.match(appearance.font, /bootstrap-icons/);
      assert.ok(appearance.loaded && !["none", "normal", '""'].includes(appearance.glyph), "Globe glyph must be loaded");
      assert.equal(appearance.marker, "none", "Old square marker must not accompany the globe");
      assert.equal(appearance.color, appearance.linkColor);
    };
    await checkPageIcon("Browser dashboard");
    for (const chartType of ["bar", "line", "area", "pie", "table", "stat"]) {
      console.log(`Checking ${chartType} dashboard panel.`);
      await page.getByRole("button", { name: "Add graph", exact: true }).click();
      assert.equal(await page.locator("#panel-dialog").evaluate((dialog) => getComputedStyle(dialog).backgroundColor), darkPalette.card);
      await page.getByLabel("Graph project", { exact: true }).selectOption({ label: "Browser project" });
      await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
      await page.getByLabel("Graph title").fill(`${chartType} duration`);
      await page.getByLabel("Graph type", { exact: true }).selectOption(chartType);
      await page.getByLabel("Graph event type", { exact: true }).selectOption("browser.event");
      assert.equal(await page.locator('#graph-metric option[value="/requests"]').count(), 1);
      assert.equal(await page.locator('#graph-metric option[value="/message"]').count(), 1);
      await page.getByLabel("Graph metric", { exact: true }).selectOption("/duration");
      await page.getByLabel("Calculation", { exact: true }).selectOption(chartType === "table" ? "raw" : chartType === "line" ? "avg" : "sum");
      await page.getByLabel("Group by", { exact: true }).selectOption(chartType === "pie" ? "metric" : chartType === "bar" ? "time" : "all");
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
    const barCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "bar duration", exact: true }) });
    const checkBarBounds = async (charts) => {
      const bars = await charts.evaluateAll((items) => items.flatMap((svg) => {
        const grid = svg.querySelector("line");
        return [...svg.querySelectorAll("rect")].map((bar) => {
          const box = bar.getBBox();
          return { left: box.x, right: box.x + box.width, width: box.width,
            plotLeft: Number(grid.getAttribute("x1")), plotRight: Number(grid.getAttribute("x2")) };
        });
      }));
      assert.ok(bars.length > 0, "Bar regression must exercise visible bars");
      for (const bar of bars) {
        assert.ok(bar.width > 0 && bar.left >= bar.plotLeft && bar.right <= bar.plotRight,
          `Bars must stay inside the plot without overlapping the Y-axis labels: ${JSON.stringify(bar)}`);
      }
    };
    assert.equal(await barCard.locator(".chart-svg rect").count(), 2);
    await checkBarBounds(barCard.locator(".chart-svg"));
    const chartPalette = () => page.evaluate(() => ({
      table: getComputedStyle(document.querySelector(".chart-table th")).backgroundColor,
      grid: getComputedStyle(document.querySelector(".chart-svg line")).stroke,
      label: getComputedStyle(document.querySelector(".chart-label")).fill,
    }));
    const explorerPalette = () => page.evaluate(() => {
      const style = (selector) => getComputedStyle(document.querySelector(selector));
      return {
        folder: style("#dashboard-tree summary").color,
        label: style(".explorer-name").color,
        help: style("#folder-location").color,
        selection: style("#dashboard-tree .selected-folder").backgroundColor,
        border: style(".sidebar-actions").borderTopColor,
      };
    });
    const darkExplorer = await explorerPalette();
    const darkCharts = await chartPalette();
    assert.equal(darkCharts.table, darkPalette.card);
    await themeToggle.click();
    assert.equal(await themeToggle.getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator("#page-title").evaluate((heading) => getComputedStyle(heading).color), lightPalette.heading);
    const lightCharts = await chartPalette();
    for (const component of ["table", "grid", "label"]) assert.notEqual(darkCharts[component], lightCharts[component]);
    await checkPageIcon("Browser dashboard");
    await checkBarBounds(barCard.locator(".chart-svg"));
    const lightExplorer = await explorerPalette();
    for (const component of Object.keys(darkExplorer)) {
      assert.notEqual(darkExplorer[component], lightExplorer[component], `Sidebar ${component} should use the selected palette`);
    }
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    assert.equal(await page.locator("html").getAttribute("data-bs-theme"), "light");
    assert.equal(await page.locator("#app-sidebar").evaluate((sidebar) => getComputedStyle(sidebar).backgroundColor), lightPalette.sidebar);
    await themeToggle.click();
    const lineCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "line duration", exact: true }) });
    assert.ok((await lineCard.locator(".graph-note").textContent()).includes("1 missing/invalid"));
    assert.equal(await lineCard.locator("svg title").first().textContent(), "All events: 10.5");
    await barCard.getByRole("button", { name: "Edit", exact: true }).click();
    await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
    await page.getByLabel("Graph title").fill("Edited duration");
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
    const dashboardId = new URLSearchParams(savedDashboard.hash.slice(1)).get("dashboard");
    assert.equal(await page.locator("#dashboard-select").count(), 0);
    await page.getByRole("navigation", { name: "Dashboard pages" }).getByRole("link", { name: "Browser dashboard", exact: true }).waitFor();
    assert.equal(savedDashboard.hash, `#dashboard=${dashboardId}`);
    await createLibraryItem("page", "Another dashboard");
    await page.getByText("This page is empty. Add a graph to visualize an event metric.").waitFor();
    await page.getByRole("button", { name: "Rename page", exact: true }).click();
    await library.getByLabel("Name").fill("Service overview");
    await library.getByRole("button", { name: "Save page", exact: true }).click();
    await library.waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "Service overview", exact: true }).waitFor();
    await page.goto(savedDashboard.href);
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    await expectPage("dashboards");
    assert.equal(await page.locator('#dashboard-tree a[aria-current="page"]').getAttribute("href"), `/dashboards#dashboard=${dashboardId}`);
    await page.goto(`${base}/${savedDashboard.hash}`);
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    await expectPage("dashboards");
    assert.equal(await page.locator('#dashboard-tree a[aria-current="page"]').getAttribute("href"), `/dashboards#dashboard=${dashboardId}`);
    await createLibraryItem("folder", "Browser project", { destination: "" });
    await page.getByText("New items in: All dashboards / Browser project", { exact: true }).waitFor();
    await createLibraryItem("folder", "Operations");
    await page.getByText("New items in: All dashboards / Browser project / Operations", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Edit folder Browser project", exact: true }).click();
    assert.equal(await library.locator("#library-target option").filter({ hasText: "Browser project" }).count(), 0);
    await library.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Move page Browser dashboard", exact: true }).click();
    assert.equal(await library.getByRole("button", { name: "Move page", exact: true }).isDisabled(), true);
    await library.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.locator("#dashboard-page-path").textContent(), "All dashboards / Initial project");
    await page.getByRole("button", { name: "Move page Browser dashboard", exact: true }).click();
    await library.getByLabel("Destination folder", { exact: true }).selectOption({ label: "All dashboards / Browser project / Operations" });
    await library.getByRole("button", { name: "Move page", exact: true }).click();
    await library.waitFor({ state: "hidden" });
    await page.locator("#dashboard-page-path").filter({ hasText: "All dashboards / Browser project / Operations" }).waitFor();
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    assert.equal(await page.locator("#dashboard-page-path").textContent(), "All dashboards / Browser project / Operations");
    const tree = page.getByRole("navigation", { name: "Dashboard pages" });
    const projectFolder = tree.locator("details").filter({ has: page.locator("summary").filter({ hasText: /^Browser project$/ }) }).first();
    const operations = tree.locator("summary").filter({ hasText: /^Operations$/ });
    await operations.waitFor();
    await operations.click();
    assert.equal(await tree.getByRole("link", { name: "Browser dashboard", exact: true }).isVisible(), false);
    await operations.click();
    await tree.getByRole("link", { name: "Browser dashboard", exact: true }).waitFor();
    assert.equal(await projectFolder.getAttribute("open"), "");
    await tree.getByRole("link", { name: "Service overview", exact: true }).click();
    await page.getByText("This page is empty. Add a graph to visualize an event metric.").waitFor();
    await page.goBack();
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    assert.equal(new URL(page.url()).hash, `#dashboard=${dashboardId}`);
    await page.getByRole("button", { name: "Edit folder Operations", exact: true }).click();
    assert.equal(await library.getByRole("button", { name: "Delete folder", exact: true }).isDisabled(), true);
    await library.getByLabel("Name").fill("Production");
    await library.getByRole("button", { name: "Save folder", exact: true }).click();
    await library.waitFor({ state: "hidden" });
    await page.locator("#dashboard-page-path").filter({ hasText: "All dashboards / Browser project / Production" }).waitFor();
    await page.getByRole("button", { name: "Edit folder Production", exact: true }).click();
    await library.getByLabel("Destination folder", { exact: true }).selectOption("");
    await library.getByRole("button", { name: "Save folder", exact: true }).click();
    await library.waitFor({ state: "hidden" });
    await page.locator("#dashboard-page-path").filter({ hasText: /^All dashboards \/ Production$/ }).waitFor();
    await page.getByRole("button", { name: "Move page", exact: true }).click();
    await library.getByLabel("Destination folder", { exact: true }).selectOption("");
    await library.getByRole("button", { name: "Move page", exact: true }).click();
    await library.waitFor({ state: "hidden" });
    await page.locator("#dashboard-page-path").filter({ hasText: /^All dashboards$/ }).waitFor();
    await page.getByRole("button", { name: "Edit folder Production", exact: true }).click();
    page.once("dialog", (dialog) => dialog.accept());
    await library.getByRole("button", { name: "Delete folder", exact: true }).click();
    await library.waitFor({ state: "hidden" });
    await page.waitForFunction(() => ![...document.querySelectorAll("#dashboard-tree summary")].some((item) => item.textContent === "Production"));
    assert.equal(await page.getByRole("button", { name: "Edit folder Production", exact: true }).count(), 0);

    await createLibraryItem("folder", "Ordering folder", { destination: "" });
    await createLibraryItem("page", "Ordering page one");
    await createLibraryItem("page", "Ordering page two");
    await createLibraryItem("folder", "Ordering nested");
    await createLibraryItem("page", "Ordering root page", { destination: "" });
    await checkPageIcon("Ordering root page");
    const rootOrder = () => page.locator("#dashboard-tree > ul > li").evaluateAll((rows) =>
      rows.map((row) => row.querySelector(":scope > details > summary > .explorer-name, :scope > a").textContent));
    const nestedOrder = () => tree.locator("details").filter({
      has: page.locator("summary").filter({ hasText: /^Ordering folder$/ }),
    }).locator(":scope > ul > li").evaluateAll((rows) =>
      rows.map((row) => row.querySelector(":scope > details > summary > .explorer-name, :scope > a").textContent));
    const initialRootOrder = await rootOrder();
    const reorderedRoot = [...initialRootOrder];
    const rootIndex = reorderedRoot.indexOf("Ordering root page");
    [reorderedRoot[rootIndex - 1], reorderedRoot[rootIndex]] = [reorderedRoot[rootIndex], reorderedRoot[rootIndex - 1]];
    const saveOrder = async (action) => {
      const saved = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/dashboards/order" && response.request().method() === "PATCH");
      await action();
      assert.equal((await saved).status(), 200);
      await page.waitForFunction(() => !document.getElementById("reorder-library").disabled);
    };
    await page.getByRole("button", { name: "Reorder pages and folders", exact: true }).click();
    assert.equal(await page.locator("#reorder-library").getAttribute("aria-pressed"), "true");
    await saveOrder(() => tree.getByRole("button", { name: "Move page Ordering root page up", exact: true }).click());
    assert.deepEqual(await rootOrder(), reorderedRoot);
    const moveNested = tree.getByRole("button", { name: "Move page Ordering page two up", exact: true });
    await moveNested.focus();
    await saveOrder(() => moveNested.press("Enter"));
    assert.deepEqual(await nestedOrder(), ["Ordering page two", "Ordering page one", "Ordering nested"]);
    assert.equal(await tree.getByRole("button", { name: "Move page Ordering page two up", exact: true }).isDisabled(), true);
    assert.equal(await tree.getByRole("button", { name: "Drag page Ordering page two to reorder", exact: true }).evaluate(
      (control) => control === document.activeElement), true);
    await saveOrder(() => tree.getByRole("button", { name: "Drag folder Ordering nested to reorder", exact: true })
      .dragTo(tree.getByRole("link", { name: "Ordering page two", exact: true }), { targetPosition: { x: 10, y: 2 } }));
    assert.deepEqual(await nestedOrder(), ["Ordering nested", "Ordering page two", "Ordering page one"]);
    await page.route("**/api/dashboards/order", (route) => route.fulfill({
      status: 409, contentType: "application/json", body: '{"error":"Ordering changed in another tab."}',
    }), { times: 1 });
    await tree.getByRole("button", { name: "Move page Ordering root page down", exact: true }).click();
    await page.getByText("Ordering changed in another tab.", { exact: true }).waitFor();
    assert.deepEqual(await rootOrder(), reorderedRoot);
    await page.reload();
    await tree.getByRole("link", { name: "Ordering root page", exact: true }).waitFor();
    assert.deepEqual(await rootOrder(), reorderedRoot);
    assert.deepEqual(await nestedOrder(), ["Ordering nested", "Ordering page two", "Ordering page one"]);
    assert.equal(await page.locator("#reorder-library").getAttribute("aria-pressed"), "false");
    await tree.getByRole("link", { name: "Browser dashboard", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    await page.setViewportSize({ width: 320, height: 700 });
    await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#app-sidebar").getBoundingClientRect().left >= 0);
    await page.getByRole("button", { name: "Reorder pages and folders", exact: true }).click();
    assert.equal(await tree.getByRole("button", { name: "Move page Ordering root page down", exact: true }).isVisible(), true);
    assert.ok(await tree.evaluate((nav) => nav.scrollWidth <= nav.clientWidth));
    await page.getByRole("button", { name: "Finish reordering pages and folders", exact: true }).click();
    await tree.getByRole("button", { name: "Move page Browser dashboard", exact: true }).click();
    assert.ok(await library.evaluate((dialog) => {
      const bounds = dialog.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && dialog.scrollWidth <= bounds.width;
    }));
    await library.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Toggle navigation", exact: true }).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Events", exact: true }).click();
    await expectPage("events");
    await dashboardMenu.click();
    await tree.getByRole("link", { name: "Browser dashboard", exact: true }).waitFor();
    assert.equal(await tree.locator('[aria-current="page"]').count(), 0);
    const eventsLocation = page.url();
    await createLibraryItem("folder", "Sidebar folder");
    assert.equal(await page.locator("#folder-location").textContent(), "New items in: All dashboards / Sidebar folder");
    assert.equal(page.url(), eventsLocation, "Library management must not change another page's route");
    await expectPage("events");
    await createLibraryItem("page", "Sidebar page");
    await expectPage("dashboards");
    await page.getByRole("heading", { name: "Sidebar page", exact: true }).waitFor();
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Events", exact: true }).click();
    await expectPage("events");
    await page.setViewportSize({ width: 320, height: 700 });
    await page.getByRole("button", { name: "Open navigation", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#app-sidebar").getBoundingClientRect().left >= 0);
    await dashboardMenu.click();
    await tree.getByRole("link", { name: "Browser dashboard", exact: true }).click();
    await expectPage("dashboards");
    await page.waitForFunction(() => document.querySelectorAll(".graph-note").length === 6);
    assert.equal(new URL(page.url()).hash, `#dashboard=${dashboardId}`);
    await page.waitForFunction(() => !document.body.classList.contains("sidebar-open"));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 720 });
    const sendAdditionalEvent = async (type, payload) => {
      assert.equal((await request(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ type, payload, client_id: "browser-client", client_public_key: "browser-public-key",
          distro_id: "browser-distro", timestamp: "2026-12-27T10:00:00Z" }),
      })).statusCode, 201);
    };
    await sendAdditionalEvent("browser.other", { duration: 7, status: "ok", other_only: 1 });
    await createLibraryItem("page", "All events dashboard");
    for (const [title, metric] of [["All event count", "$events"], ["All event duration", "/duration"]]) {
      await page.getByRole("button", { name: "Add graph", exact: true }).click();
      await page.getByLabel("Graph project", { exact: true }).selectOption({ label: "Browser project" });
      await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
      await page.getByLabel("Graph title").fill(title);
      await page.getByLabel("Graph type", { exact: true }).selectOption("stat");
      await page.getByLabel("Graph event type", { exact: true }).selectOption("*");
      assert.deepEqual(await page.locator("#graph-metric option").evaluateAll((options) => options.map((item) => item.value)),
        ["$events", "/duration", "/status"]);
      assert.deepEqual(await page.locator("#graph-group-metric option").evaluateAll((options) => options.map((item) => item.value)),
        ["$events", "/duration", "/status"]);
      assert.equal(await page.getByLabel("Calculation", { exact: true }).inputValue(), "count");
      assert.equal(await page.locator('#panel-form option[value="count"]').textContent(), "Count events");
      await page.getByLabel("Graph metric", { exact: true }).selectOption(metric);
      if (metric !== "$events") await page.getByLabel("Calculation", { exact: true }).selectOption("sum");
      await page.getByLabel("Group by", { exact: true }).selectOption("all");
      await page.getByLabel("Time range", { exact: true }).selectOption("0");
      await page.getByRole("button", { name: "Save graph", exact: true }).click();
      await page.locator("#panel-dialog").waitFor({ state: "hidden" });
      await page.getByRole("heading", { name: title, exact: true }).waitFor();
    }
    const countCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "All event count", exact: true }) });
    const commonCard = page.locator(".graph-panel").filter({ has: page.getByRole("heading", { name: "All event duration", exact: true }) });
    await page.waitForFunction(() => document.querySelectorAll(".chart-stat").length === 2);
    assert.equal(await countCard.locator(".chart-stat").textContent(), "3");
    assert.equal(await commonCard.locator(".chart-stat").textContent(), "70");
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll(".chart-stat").length === 2);
    await countCard.getByRole("button", { name: "Edit", exact: true }).click();
    await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
    assert.equal(await page.getByLabel("Graph event type", { exact: true }).inputValue(), "*");
    assert.equal(await page.getByLabel("Graph metric", { exact: true }).inputValue(), "$events");
    assert.equal(await page.getByLabel("Calculation", { exact: true }).inputValue(), "count");
    await page.locator("#panel-dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await sendAdditionalEvent("browser.zero", {});
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await countCard.locator(".chart-stat").filter({ hasText: /^4$/ }).waitFor();
    await commonCard.locator(".graph-content").filter({ hasText: "shared by all event types" }).waitFor();
    await commonCard.getByRole("button", { name: "Edit", exact: true }).click();
    await page.waitForFunction(() => !document.getElementById("save-panel").disabled);
    assert.deepEqual(await page.locator("#graph-metric option").evaluateAll((options) => options.map((item) => item.value)), ["$events"]);
    assert.equal(await page.getByLabel("Calculation", { exact: true }).inputValue(), "count");
    assert.ok((await page.locator("#graph-event-help").textContent()).includes("No payload fields are shared"));
    await page.getByRole("button", { name: "Save graph", exact: true }).click();
    await page.locator("#panel-dialog").waitFor({ state: "hidden" });
    await commonCard.locator(".chart-stat").filter({ hasText: /^4$/ }).waitFor();
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Moderation", exact: true }).click();
    await expectPage("moderation");
    const clients = page.locator("#moderation-clients");
    await clients.getByRole("link", { name: "browser-client", exact: true }).waitFor();
    assert.equal(await clients.locator("tr").count(), 2);
    const clientRow = clients.locator("tr").filter({ has: page.getByRole("link", { name: "browser-client", exact: true }) });
    assert.equal(await clientRow.locator("td").nth(1).textContent(), "Browser project");
    assert.equal(await clientRow.locator("td").nth(2).textContent(), "3");
    assert.equal(await clientRow.locator("td").nth(4).textContent(), "Allowed");
    await clientRow.getByRole("link", { name: "browser-client", exact: true }).click();
    await page.locator("#moderation-detail").waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.get("client_id"), "browser-client");
    assert.equal(await page.locator("#moderation-client-id").textContent(), "browser-client");
    assert.equal(await page.locator("#moderation-distribution tr").count(), 3);
    assert.deepEqual(await page.locator("#moderation-distribution tr").evaluateAll((rows) =>
      rows.map((row) => [...row.cells].map((cell) => cell.textContent))),
    [["browser.event", "1", "33.3%"], ["browser.other", "1", "33.3%"], ["browser.zero", "1", "33.3%"]]);
    assert.equal(await page.locator("#moderation-chart svg").getAttribute("aria-label"), "Events by type");
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("button", { name: "Ban client browser-client", exact: true }).click();
    assert.equal(await page.locator("#moderation-ban-note").isVisible(), false);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Ban client browser-client", exact: true }).click();
    await page.getByRole("button", { name: "Unban client browser-client", exact: true }).waitFor();
    await page.locator("#moderation-ban-note").waitFor({ state: "visible" });
    const blockedEvent = { type: "browser.other", payload: { blocked_only: true }, client_id: "browser-client",
      client_public_key: "browser-public-key", distro_id: "browser-distro", timestamp: "2026-12-27T10:00:00Z" };
    assert.equal((await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify(blockedEvent),
    })).statusCode, 403);
    const moderatedBatch = await page.request.post(`${endpoint}/batch`, {
      headers: { Authorization: `Bearer ${secret}` },
      data: { events: [{ ...blockedEvent, event_id: "blocked-batch-event" },
        { ...blockedEvent, event_id: "allowed-batch-event", client_id: "other-client", payload: {} }] },
    });
    assert.equal(moderatedBatch.status(), 200);
    assert.deepEqual((await moderatedBatch.json()).results.map((result) => result.status), [403, 201]);
    await page.reload();
    await page.getByRole("button", { name: "Unban client browser-client", exact: true }).waitFor();
    assert.ok((await page.locator("#moderation-client-summary").textContent()).startsWith("3 accepted events"));
    await page.getByRole("link", { name: "Back to clients", exact: true }).click();
    await clientRow.getByRole("button", { name: "Unban client browser-client", exact: true }).waitFor();
    assert.equal(await clientRow.locator("td").nth(4).textContent(), "Banned");
    await page.getByLabel("Search client IDs", { exact: true }).fill("browser-");
    await page.getByRole("button", { name: "Apply moderation filters", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("#moderation-clients tr").length === 1);
    assert.equal(new URL(page.url()).searchParams.get("search"), "browser-");
    assert.equal(await page.getByRole("button", { name: "Previous clients", exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Next clients", exact: true }).isDisabled(), true);
    await clientRow.getByRole("button", { name: "Unban client browser-client", exact: true }).click();
    await clientRow.getByRole("button", { name: "Ban client browser-client", exact: true }).waitFor();
    await sendAdditionalEvent("browser.other", {});
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await clientRow.locator("td").nth(2).filter({ hasText: /^4$/ }).waitFor();
    await page.goto(`${base}/moderation?limit=1`);
    await clientRow.getByRole("link", { name: "browser-client", exact: true }).waitFor();
    await page.getByRole("button", { name: "Next clients", exact: true }).click();
    await clients.getByRole("link", { name: "other-client", exact: true }).waitFor();
    assert.equal(await clients.locator("tr").count(), 1);
    assert.equal(await page.getByRole("button", { name: "Next clients", exact: true }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "Previous clients", exact: true }).isEnabled(), true);
    await page.getByRole("button", { name: "Previous clients", exact: true }).click();
    await clientRow.getByRole("link", { name: "browser-client", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Previous clients", exact: true }).isDisabled(), true);
    await page.setViewportSize({ width: 320, height: 700 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await clientRow.getByRole("link", { name: "browser-client", exact: true }).click();
    await page.locator("#moderation-detail").waitFor({ state: "visible" });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 720 });
    const allProjects = (await (await page.request.get(`${base}/api/projects`)).json()).projects;
    const otherProject = allProjects.find((project) => project.name === "Other project");
    assert.equal((await page.request.patch(`${base}/api/projects/${otherProject.id}`, {
      headers: { "X-CSRF-Token": await page.evaluate(() => csrf) },
      data: { allowed_event_types: ["other.project"] },
    })).status(), 200);
    assert.equal((await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer other-project-environment-secret" },
      body: JSON.stringify({ ...blockedEvent, type: "other.project", payload: {} }),
    })).statusCode, 201);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.locator("#moderation-client-summary").filter({ hasText: /^5 accepted events across all projects/ }).waitFor();
    await chooseFilter("moderation-project", ["Other project"]);
    await page.getByRole("button", { name: "Apply moderation filters", exact: true }).click();
    await page.locator("#moderation-client-summary").filter({ hasText: /^1 accepted events in Other project/ }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get("project_id"), otherProject.id);
    assert.deepEqual(await page.locator("#moderation-distribution tr").evaluateAll((rows) =>
      rows.map((row) => [...row.cells].map((cell) => cell.textContent))), [["other.project", "1", "100.0%"]]);
    await page.reload();
    await page.locator("#moderation-detail").waitFor({ state: "visible" });
    assert.deepEqual(await selectedFilter("moderation-project"), ["Other project"]);
    await chooseFilter("moderation-project", ["Browser project", "Other project"]);
    await page.getByRole("button", { name: "Apply moderation filters", exact: true }).click();
    await page.locator("#moderation-client-summary").filter({ hasText: /^5 accepted events in/ }).waitFor();
    assert.equal(new URL(page.url()).searchParams.getAll("project_id").length, 2);
    await page.reload();
    await page.locator("#moderation-detail").waitFor({ state: "visible" });
    assert.deepEqual((await selectedFilter("moderation-project")).sort(), ["Browser project", "Other project"]);
    await page.getByRole("link", { name: "Back to clients", exact: true }).click();
    await clientRow.locator("td").nth(2).filter({ hasText: /^5$/ }).waitFor();
    assert.equal(new URL(page.url()).searchParams.getAll("project_id").length, 2);
    await chooseFilter("moderation-project", ["Other project"]);
    await page.getByRole("button", { name: "Apply moderation filters", exact: true }).click();
    await clientRow.locator("td").nth(2).filter({ hasText: /^1$/ }).waitFor();
    assert.equal(await clients.locator("tr").count(), 1);
    assert.equal(await clientRow.locator("td").nth(1).textContent(), "Other project");
    await chooseFilter("moderation-project", []);
    await page.getByRole("button", { name: "Apply moderation filters", exact: true }).click();
    await clientRow.locator("td").nth(2).filter({ hasText: /^5$/ }).waitFor();
    assert.equal(await clientRow.locator("td").nth(1).getByRole("link").count(), 2);
    await clientRow.locator("td").nth(1).getByRole("link", { name: "Browser project", exact: true }).click();
    await clientRow.locator("td").nth(2).filter({ hasText: /^4$/ }).waitFor();
    assert.deepEqual(await selectedFilter("moderation-project"), ["Browser project"]);
    await clientRow.getByRole("link", { name: "browser-client", exact: true }).click();
    await page.locator("#moderation-client-summary").filter({ hasText: /^4 accepted events in Browser project/ }).waitFor();
    assert.equal(await page.locator("#moderation-distribution tr").count(), 3);
    const timePositions = await page.evaluate(() => {
      const container = document.createElement("div");
      ChartRenderer.render(container, { chart_type: "line", group_by: "time", title: "Time axis", color: "#086f68" }, {
        points: [{ label: "2026-12-27T08:00:00Z", value: 1 }, { label: "2026-12-27T08:01:00Z", value: 2 },
          { label: "2026-12-27T09:00:00Z", value: 3 }],
      });
      return [...container.querySelectorAll("circle")].map((point) => Number(point.getAttribute("cx")));
    });
    assert.ok(timePositions[1] - timePositions[0] < (timePositions[2] - timePositions[1]) / 50);
    console.log("Checking Y-axis labels in left and right half-width charts.");
    await page.evaluate(() => {
      const grid = document.createElement("div");
      grid.id = "axis-regression"; grid.className = "dashboard-grid";
      document.querySelector("#moderation-detail").append(grid);
      for (const [type, values, multiple = false] of [
        ["bar", [12345678.125, 123456789.625]],
        ["line", [-987654321.125, 3]],
        ["area", [-Number.MAX_VALUE, Number.MAX_VALUE]],
        ["bar", [-7, 0, 9], true],
        ["bar", [5]],
        ["bar", Array.from({ length: 12 }, (_, index) => index + 1)],
      ]) {
        const panel = document.createElement("section"); panel.className = "graph-panel";
        const chart = document.createElement("div"); chart.className = "graph-content";
        panel.append(chart); grid.append(panel);
        const points = values.map((value, index) => ({
          label: new Date(Date.UTC(2026, 11, 27, 8, index === 1 ? 1 : index * 60)).toISOString(), value,
        }));
        ChartRenderer.render(chart, { chart_type: type, group_by: "time", title: "Axis regression", color: "#086f68" },
          multiple ? { series: [{ name: "First", points },
            { name: "Second", points: points.map((point) => ({ ...point, value: point.value / 2 })) }] } : { points });
      }
    });
    const checkAxisBounds = async () => {
      const axes = await page.locator("#axis-regression .chart-svg").evaluateAll((charts) =>
        charts.map((svg) => ({
          plotLeft: Number(svg.querySelector("line").getAttribute("x1")),
          ticks: [...svg.querySelectorAll(".chart-label")].slice(0, 5).map((label) => {
            const box = label.getBBox();
            return { text: label.textContent, left: box.x, right: box.x + box.width, width: box.width };
          }),
        })));
      for (const axis of axes) for (const tick of axis.ticks) {
        assert.ok(tick.width > 0 && tick.left >= 8 && tick.right <= axis.plotLeft,
          `Y-axis label must remain inside its chart gutter: ${JSON.stringify(tick)}`);
      }
    };
    const panels = await page.locator("#axis-regression .graph-panel").evaluateAll((items) =>
      items.map((item) => { const box = item.getBoundingClientRect(); return { left: box.left, right: box.right }; }));
    assert.ok(panels[1].left > panels[0].right, "Regression must exercise actual left and right half-page panels");
    await checkAxisBounds();
    await checkBarBounds(page.locator("#axis-regression .chart-svg"));
    await themeToggle.click();
    await checkAxisBounds();
    await checkBarBounds(page.locator("#axis-regression .chart-svg"));
    await themeToggle.click();
    await page.setViewportSize({ width: 320, height: 700 });
    await checkAxisBounds();
    await checkBarBounds(page.locator("#axis-regression .chart-svg"));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.evaluate(() => document.getElementById("axis-regression").remove());
    console.log("Checking multi-value filters, keyboard controls, and responsive dropdowns.");
    await page.goto(`${base}/events`);
    await page.locator("#events summary").first().waitFor();
    await chooseFilter("project-filter", ["Browser project", "Other project"]);
    await chooseFilter("type-filter", ["browser.event", "other.project"]);
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("#events summary").length === 3);
    assert.deepEqual((await page.locator("#events summary strong").allTextContents()).sort(),
      ["browser.event", "browser.event", "other.project"]);
    assert.equal(new URL(page.url()).searchParams.getAll("project_id").length, 2);
    assert.equal(new URL(page.url()).searchParams.getAll("type").length, 2);
    await page.reload();
    await page.locator("#events summary").first().waitFor();
    assert.deepEqual(await selectedFilter("type-filter"), ["browser.event", "other.project"]);
    await openFilter("type-filter");
    await themeToggle.click();
    await openFilter("type-filter");
    await themeToggle.click();
    await page.setViewportSize({ width: 320, height: 700 });
    await openFilter("type-filter");
    assert.ok(await page.locator("#type-filter .filter-dropdown").evaluate((node) => {
      const box = node.getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth;
    }));
    const projectToggle = page.locator("#project-filter .filter-toggle");
    await projectToggle.focus();
    await projectToggle.press("Enter");
    assert.equal(await page.locator("#type-filter .filter-dropdown").isVisible(), false);
    await page.keyboard.press("Tab");
    assert.equal(await page.locator("#project-filter").getByRole("button", { name: "Select all", exact: true })
      .evaluate((node) => node === document.activeElement), true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await projectToggle.click();
    await page.getByRole("heading", { name: "Event stream", exact: true }).click();
    assert.equal(await projectToggle.getAttribute("aria-expanded"), "false");
    await chooseFilter("project-filter", []);
    await chooseFilter("type-filter", []);
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("#events summary").length === 7);
    assert.equal(new URL(page.url()).search, "");
    await page.setViewportSize({ width: 1280, height: 720 });
    console.log("Checking incoming request history and shared chart hover.");
    for (let index = 0; index < 27; index++) {
      assert.equal((await request(`${base}/incoming-fixture/${index}?token=private-browser-query`)).statusCode, 404);
    }
    const incomingLoaded = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/incoming-requests" && response.status() === 200);
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Incoming Requests", exact: true }).click();
    const incomingData = await (await incomingLoaded).json();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    await expectPage("incoming-requests");
    const navigationOrder = await page.locator("#portal-nav .nav-link").evaluateAll((links) => links.map((link) => link.pathname));
    assert.equal(navigationOrder.indexOf("/incoming-requests") + 1, navigationOrder.indexOf("/moderation"));
    assert.ok(incomingData.chart.series.length >= 3);
    assert.equal(await page.locator("#incoming-chart .chart-svg polyline").count(), incomingData.chart.series.length);
    const incomingSvg = page.locator("#incoming-chart .chart-svg");
    await incomingSvg.scrollIntoViewIfNeeded();
    const incomingBounds = await incomingSvg.boundingBox();
    await page.mouse.move(incomingBounds.x + incomingBounds.width * 585 / 640,
      incomingBounds.y + incomingBounds.height * 228 / 290);
    const hover = page.locator("#incoming-chart .chart-hover");
    await hover.waitFor({ state: "visible" });
    const hoverValues = await hover.locator("li strong").allTextContents();
    const expectedHover = incomingData.chart.series.map((series) => series.values.at(-1)).sort((a, b) => b - a);
    assert.deepEqual(hoverValues.map((value) => Number(value.replaceAll(",", ""))), expectedHover);
    await page.mouse.move(incomingBounds.x + incomingBounds.width * 99 / 640,
      incomingBounds.y + incomingBounds.height * 228 / 290);
    assert.deepEqual(await hover.locator("li strong").allTextContents(), incomingData.chart.series.map(() => "0"));
    await incomingSvg.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await hover.locator("b").textContent(), incomingData.chart.labels[1]);
    await page.keyboard.press("Escape");
    await hover.waitFor({ state: "hidden" });
    await page.setViewportSize({ width: 320, height: 700 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1280, height: 720 });
    await chooseFilter("incoming-project", ["N/A"]);
    await chooseFilter("incoming-status", ["404"]);
    await page.getByLabel("Requests per page", { exact: true }).selectOption("25");
    const incomingFiltered = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/incoming-requests" && response.status() === 200);
    await page.getByRole("button", { name: "Apply incoming request filters", exact: true }).click();
    const filteredIncoming = await (await incomingFiltered).json();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    assert.ok(filteredIncoming.total >= 27);
    assert.equal(await page.locator("#incoming-rows tr").count(), 25);
    assert.ok(!(await page.locator("#incoming-rows").textContent()).includes("private-browser-query"));
    assert.ok(await page.locator("#incoming-rows tr").evaluateAll((rows) =>
      rows.every((row) => row.cells[3].textContent === "404" && row.cells[4].textContent === "N/A"
        && row.cells[5].textContent === "Not found.")));
    assert.equal((await request(`${base}/incoming-fixture/late`)).statusCode, 404);
    const incomingNext = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/incoming-requests" && response.status() === 200);
    await page.getByRole("button", { name: "Next requests", exact: true }).click();
    const nextIncoming = await (await incomingNext).json();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    assert.equal(nextIncoming.total, filteredIncoming.total);
    assert.equal(nextIncoming.snapshot, filteredIncoming.snapshot);
    assert.equal(await page.locator("#incoming-rows tr").count(), Math.min(25, filteredIncoming.total - 25));
    assert.equal(new Set([...filteredIncoming.requests, ...nextIncoming.requests].map((entry) => entry.id)).size,
      filteredIncoming.requests.length + nextIncoming.requests.length);
    await page.reload();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    await expectPage("incoming-requests");
    assert.equal(new URL(page.url()).searchParams.get("offset"), "25");
    assert.deepEqual(await selectedFilter("incoming-project"), ["N/A"]);
    await page.getByRole("button", { name: "Previous requests", exact: true }).click();
    await page.locator("#incoming-range").filter({ hasText: /^1-25 of/ }).waitFor();
    const incomingProjectId = await page.evaluate(() => projectList.find((project) => project.name === "Browser project").id);
    await chooseFilter("incoming-project", ["Browser project"]);
    await chooseFilter("incoming-status", ["201"]);
    await page.getByRole("button", { name: "Apply incoming request filters", exact: true }).click();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    assert.ok(await page.locator("#incoming-rows tr").count());
    assert.ok(await page.locator("#incoming-rows tr").evaluateAll((rows) =>
      rows.every((row) => row.cells[3].textContent === "201" && row.cells[4].textContent === "Browser project")));
    await chooseFilter("incoming-project", ["N/A", "Browser project"]);
    await chooseFilter("incoming-status", ["201", "404"]);
    const multiIncoming = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/incoming-requests" && response.status() === 200);
    await page.getByRole("button", { name: "Apply incoming request filters", exact: true }).click();
    const multiResult = await (await multiIncoming).json();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).searchParams.getAll("project_id").length, 2);
    assert.deepEqual(new URL(page.url()).searchParams.getAll("status"), ["201", "404"]);
    assert.deepEqual([...new Set(multiResult.chart.series.map((series) => series.project_id))].sort(),
      [incomingProjectId, null].sort());
    assert.equal(multiResult.chart.series.reduce((sum, series) =>
      sum + series.values.reduce((total, value) => total + value, 0), 0), multiResult.total);
    await page.getByRole("button", { name: "Next requests", exact: true }).click();
    await page.locator("#incoming-range").filter({ hasText: /^26-/ }).waitFor();
    await page.reload();
    await page.locator("#incoming-results").waitFor({ state: "visible" });
    assert.deepEqual(await selectedFilter("incoming-project"), ["N/A", "Browser project"]);
    assert.deepEqual(await selectedFilter("incoming-status"), ["201", "404"]);
    for (const type of ["bar", "area", "pie"]) {
      await page.evaluate((type) => {
        const container = document.createElement("div"); container.id = "hover-regression";
        document.querySelector("#incoming-results").prepend(container);
        ChartRenderer.render(container, { chart_type: type, group_by: "metric", title: "Shared hover", color: "#086f68" },
          type === "pie" ? { points: [{ label: "Small", value: 2 }, { label: "Zero", value: 0 }, { label: "Large", value: 7 }] }
            : { series: [{ name: "Small", points: [{ label: "Bucket", value: 2 }] },
              { name: "Zero", points: [{ label: "Bucket", value: 0 }] },
              { name: "Large", points: [{ label: "Bucket", value: 7 }] }] });
      }, type);
      await page.locator("#hover-regression .chart-svg").focus();
      const sharedHover = page.locator("#hover-regression .chart-hover");
      await sharedHover.waitFor({ state: "visible" });
      assert.deepEqual(await sharedHover.locator("li strong").allTextContents(), ["7", "2", "0"]);
      assert.deepEqual(await sharedHover.locator("li span").allTextContents(), ["Large", "Small", "Zero"]);
      await page.evaluate(() => document.getElementById("hover-regression").remove());
    }
    assert.equal(await page.getByRole("button", { name: "Pause", exact: true }).count(), 0);
    assert.equal((await request(`${base}/v1/projects/Other%20project/telemetry`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ payload: {} }),
    })).statusCode, 401);
    await dashboardMenu.click();
    await tree.getByRole("link", { name: "Sidebar page", exact: true }).waitFor();
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#projects").textContent(), "");
    assert.equal(await page.locator("#moderation-clients").textContent(), "");
    assert.equal(await page.locator("#moderation-client-id").textContent(), "");
    assert.equal(await page.locator("#incoming-rows").textContent(), "");
    assert.equal(await page.locator("#incoming-chart").textContent(), "");
    assert.equal(await page.locator("#dashboard-tree").textContent(), "");
    assert.equal(await page.locator("#dashboard-menu-toggle").getAttribute("aria-expanded"), "false");
    await page.goBack();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#portal").isVisible(), false);
    assert.equal(await page.locator("#panel-dialog").isVisible(), false);
    assert.equal(await page.locator("#app-sidebar").isVisible(), false);
    await page.goto(`${base}/events?type=browser.event`);
    await page.getByLabel("Admin password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#events summary").first().waitFor();
    await expectPage("events");
    assert.deepEqual(await selectedFilter("type-filter"), ["browser.event"]);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("html").getAttribute("data-bs-theme"), "dark");
    assert.equal(await page.locator(".brand-logo").getAttribute("src"), "/logo-dark.svg");
    const isolated = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      await isolated.addInitScript(() => {
        for (const method of ["getItem", "setItem"]) {
          const original = Storage.prototype[method];
          Storage.prototype[method] = function (key, ...args) {
            if (key === "appmagnifique.theme") throw new DOMException("Preference storage disabled", "SecurityError");
            return original.call(this, key, ...args);
          };
        }
      });
      const noStorage = await isolated.newPage();
      noStorage.on("pageerror", (error) => errors.push(error.message));
      await noStorage.goto(base);
      assert.equal(await noStorage.locator("html").getAttribute("data-bs-theme"), "light");
      await noStorage.getByLabel("Admin password").fill(password);
      await noStorage.getByRole("button", { name: "Sign in", exact: true }).click();
      await noStorage.getByRole("button", { name: "Dark theme", exact: true }).click();
      assert.equal(await noStorage.locator("html").getAttribute("data-bs-theme"), "dark");
      await noStorage.getByRole("button", { name: "Dark theme", exact: true }).click();
      assert.equal(await noStorage.locator("html").getAttribute("data-bs-theme"), "light");
    } finally { await isolated.close(); }
    assert.deepEqual(errors, []);
    assert.deepEqual(externalRequests, []);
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
  console.log("Browser regression passed: separate pages, direct links, history, dashboard bookmarks, responsive navigation, environment-managed projects, isolated HTTPS ingestion, metric union, six graph types, formulas, editing, sizing, ordering, reload persistence, moderation, global client bans, filters, logout.");
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
