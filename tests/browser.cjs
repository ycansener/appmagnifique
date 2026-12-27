// Optional browser regression test; requires Playwright and an installed Chromium browser.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { mkdtemp, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

async function main() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "appmagnifique-browser-"));
  const root = path.resolve(__dirname, "..");
  const password = "browser-test-admin-password";
  const code = [
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(root)})`,
    "from appmagnifique.server import Server, Store",
    `s = Server(('127.0.0.1', 0), Store(${JSON.stringify(path.join(temp, "db.sqlite3"))}), '${password}')`,
    "print(s.server_port, flush=True)",
    "s.serve_forever()",
  ].join("; ");
  const server = spawn(process.env.PYTHON_BIN || "python", ["-c", code], { stdio: ["ignore", "pipe", "pipe"] });
  let browser;
  try {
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
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/health`)).status, 200);
    browser = await chromium.launch({
      headless: true,
      ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
    });
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(base);
    await page.getByLabel("Admin password").fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("#portal").waitFor({ state: "visible" });
    await page.getByLabel("Project name", { exact: true }).fill("Browser project");
    await page.getByRole("button", { name: "Create project", exact: true }).click();
    await page.locator("#credential").waitFor({ state: "visible" });
    const endpoint = await page.locator("#new-endpoint").inputValue();
    const secret = await page.locator("#new-secret").inputValue();
    assert.ok(secret.length >= 16);
    const ingest = await fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ type: "browser.event", payload: { message: "<script>throw Error('unsafe')</script>", duration: 42 } }),
    });
    assert.equal(ingest.status, 201);
    await page.getByRole("button", { name: "I’ve saved it" }).click();
    assert.equal(await page.locator("#new-secret").inputValue(), "");
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.locator("#events summary").waitFor();
    assert.equal(await page.locator("#total").textContent(), "1");
    await page.locator("#events summary").click();
    assert.ok((await page.locator("#events pre").textContent()).includes("<script>"));
    await page.locator("#project-filter").selectOption({ label: "Browser project" });
    await page.locator("#type-filter").fill("missing");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByText("No telemetry matches these filters.").waitFor();
    await page.locator("#type-filter").fill("browser.event");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.locator("#events summary").waitFor();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByRole("button", { name: "Enable", exact: true }).waitFor();
    assert.equal((await fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ payload: {} }),
    })).status, 401);
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#projects").textContent(), "");
    assert.deepEqual(errors, []);
    console.log("Browser regression passed: login, project creation, ingestion, safe payload display, filters, pause, logout.");
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) {
      const stopped = new Promise((resolve) => server.once("exit", resolve));
      server.kill();
      await stopped;
    }
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
