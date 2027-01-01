const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const https = require("node:https");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

async function main() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "appmagnifique-web-projects-"));
  const root = path.resolve(__dirname, "..");
  const password = "web-project-test-admin-password";
  const python = process.env.PYTHON_BIN || "python";
  const cert = path.join(temp, "cert.pem");
  const key = path.join(temp, "key.pem");
  const database = path.join(temp, "db.sqlite3");
  let server;
  let browser;

  async function stopServer() {
    if (!server || server.exitCode !== null) return;
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await stopped;
  }

  async function startServer() {
    server = spawn(python, ["-c",
      "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); runpy.run_module('appmagnifique',run_name='__main__')", root], {
      cwd: root,
      env: {
        ...process.env,
        APPMAGNIFIQUE_ADMIN_PASSWORD: password,
        APPMAGNIFIQUE_PROJECT_MANAGEMENT: "web",
        APPMAGNIFIQUE_PROJECTS: "invalid JSON intentionally ignored in web mode",
        APPMAGNIFIQUE_HOST: "127.0.0.1",
        APPMAGNIFIQUE_PORT: "0",
        APPMAGNIFIQUE_DB: database,
        APPMAGNIFIQUE_TLS_CERT: cert,
        APPMAGNIFIQUE_TLS_KEY: key,
        APPMAGNIFIQUE_TRUST_RAILWAY_PROXY: "false",
        APPMAGNIFIQUE_TRUSTED_PROXIES: "",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const port = await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Web-mode server startup timed out")), 10000);
      server.stderr.on("data", (chunk) => {
        output += chunk.toString();
        const match = output.match(/Listening on https:\/\/127\.0\.0\.1:(\d+)/);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
      server.once("error", (error) => { clearTimeout(timer); reject(error); });
      server.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Server exited: ${code}`)); });
    });
    return `https://127.0.0.1:${port}`;
  }

  function request(url, secret, type = "web.project.event") {
    return new Promise((resolve, reject) => {
      const body = secret === undefined ? undefined : JSON.stringify({
        type, payload: { status: 200 }, client_id: "web-test", distro_id: "browser-distro",
        client_public_key: "test-public-key", timestamp: new Date().toISOString(),
      });
      const outgoing = https.request(url, {
        ca: readFileSync(cert),
        method: body ? "POST" : "GET",
        headers: body ? { "Content-Type": "application/json", Authorization: `Bearer ${secret}` } : {},
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }

  function savedHash(projectId) {
    const result = spawnSync(python, ["-c",
      "import sqlite3,sys; print(sqlite3.connect(sys.argv[1]).execute('SELECT secret_hash FROM projects WHERE id = ?', (sys.argv[2],)).fetchone()[0])",
      database, projectId], { encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  try {
    const windowsOpenSSL = path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "openssl.exe");
    const openssl = process.env.OPENSSL_BIN || (process.platform === "win32" && existsSync(windowsOpenSSL) ? windowsOpenSSL : "openssl");
    const generated = spawnSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], { timeout: 30000 });
    if (generated.error) throw generated.error;
    assert.equal(generated.status, 0, generated.stderr.toString());
    let base = await startServer();
    assert.equal(await request(`${base}/health`), 200);
    browser = await chromium.launch({
      headless: true,
      ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
    });
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/projects`);
    await page.getByLabel("Admin password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#project-form").waitFor({ state: "visible" });
    assert.equal(new URL(page.url()).pathname, "/projects");
    assert.equal(await page.locator('#project-form input[name="secret"]').count(), 0);
    await page.getByLabel("Project name").fill("Web-created project");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await page.locator("#credential").waitFor({ state: "visible" });
    const secret = await page.locator("#new-secret").inputValue();
    const endpoint = await page.getByLabel("Shared ingestion endpoint", { exact: true }).inputValue();
    assert.match(secret, /^[a-f0-9]{64}$/);
    assert.equal(endpoint, `${base}/v1/telemetry`);
    assert.equal(await page.locator("#credential input").count(), 1);
    assert.equal(await page.locator("#new-endpoint").count(), 0);
    assert.equal(await page.locator("#ingestion-endpoint").count(), 1);
    assert.ok(!(await page.locator("#credential").textContent()).includes("/v1/"));
    await page.locator("#projects strong").filter({ hasText: "Web-created project" }).waitFor();
    const listed = await (await page.request.get(`${base}/api/projects`)).json();
    const projectId = listed.projects.find((project) => project.name === "Web-created project").id;
    assert.equal(savedHash(projectId), createHash("sha256").update(secret).digest("hex"));
    assert.notEqual(savedHash(projectId), secret);
    assert.equal(listed.management, "portal");
    assert.ok(!JSON.stringify(listed).includes(secret));
    assert.ok(!JSON.stringify(listed).includes("secret_hash"));
    assert.equal(await request(endpoint, secret), 403);
    await page.getByText("Project settings", { exact: true }).click();
    await page.getByLabel("Accepted event types for Web-created project", { exact: true }).fill("web.project.event");
    await page.getByRole("button", { name: "Save accepted events", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#projects textarea")?.value === "web.project.event"
      && !document.querySelector("#projects details").open);
    assert.equal(await request(endpoint, secret), 201);
    assert.equal(await request(endpoint, secret, "unregistered.event"), 403);
    const configured = await (await page.request.get(`${base}/api/projects`)).json();
    assert.deepEqual(configured.projects[0].allowed_event_types, ["web.project.event"]);
    assert.equal(await request(endpoint, savedHash(projectId)), 401);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Rotate secret", exact: true }).click();
    await page.waitForFunction((previous) => document.getElementById("new-secret").value !== previous, secret);
    const regenerated = await page.locator("#new-secret").inputValue();
    assert.match(regenerated, /^[a-f0-9]{64}$/);
    assert.equal(await page.locator("#credential input").count(), 1);
    assert.equal(await page.getByLabel("Shared ingestion endpoint", { exact: true }).inputValue(), endpoint);
    assert.equal(savedHash(projectId), createHash("sha256").update(regenerated).digest("hex"));
    assert.equal(await request(endpoint, secret), 401);
    assert.equal(await request(endpoint, regenerated), 201);
    await page.getByRole("navigation", { name: "Portal pages" }).getByRole("link", { name: "Events", exact: true }).click();
    await page.locator("#events summary").first().waitFor();
    assert.equal(await page.locator("#projects-page").isVisible(), false);
    await page.goBack();
    await page.locator("#project-form").waitFor({ state: "visible" });
    assert.equal(await page.locator("#credential").isVisible(), false);
    assert.equal(await page.locator("#new-secret").inputValue(), "");
    assert.equal(await page.getByLabel("Accepted event types for Web-created project", { exact: true }).inputValue(), "web.project.event");
    await page.reload();
    await page.locator("#project-form").waitFor({ state: "visible" });
    assert.equal(await page.locator("#credential").isVisible(), false);
    assert.equal(await page.locator("#new-secret").inputValue(), "");
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#projects").textContent(), "");
    await stopServer();
    base = await startServer();
    assert.equal(await request(`${base}/health`), 200);
    assert.equal(await request(`${base}/v1/telemetry`, regenerated), 201);
    assert.equal(await request(`${base}/v1/telemetry`, regenerated, "unregistered.event"), 403);
    assert.equal(await request(`${base}/v1/telemetry`, secret), 401);
    assert.deepEqual(errors, []);
    console.log("Browser regression passed: direct project-page login, web-mode startup, name-only creation, hashed storage, regeneration, rejected old secrets, navigation clears revealed credentials, reload/logout, and restart persistence.");
  } finally {
    if (browser) await browser.close();
    await stopServer();
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
