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
  let server;
  let browser;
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
      `s = Server(('127.0.0.1', 0), Store(${JSON.stringify(path.join(temp, "db.sqlite3"))}), '${password}', tls_context=context)`,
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
      ...(process.env.BROWSER_EXECUTABLE ? { executablePath: process.env.BROWSER_EXECUTABLE } : {}),
    });
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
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
    assert.ok(endpoint.startsWith("https://"));
    const ingest = await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ type: "browser.event", payload: { message: "<script>throw Error('unsafe')</script>", duration: 42 },
        client_id: "browser-client", client_public_key: "browser-public-key", timestamp: "2026-12-27T08:00:00Z" }),
    });
    assert.equal(ingest.statusCode, 201);
    await page.getByRole("button", { name: "I’ve saved it" }).click();
    assert.equal(await page.locator("#new-secret").inputValue(), "");
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.locator("#events summary").waitFor();
    assert.equal(await page.locator("#total").textContent(), "1");
    await page.locator("#events summary").click();
    assert.ok((await page.locator("#events pre").last().textContent()).includes("<script>"));
    assert.equal(await page.locator("#events pre").first().textContent(), "browser-public-key");
    await page.getByText("Client: browser-client", { exact: true }).waitFor();
    await page.locator("#project-filter").selectOption({ label: "Browser project" });
    await page.locator("#type-filter").fill("missing");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.getByText("No telemetry matches these filters.").waitFor();
    await page.locator("#type-filter").fill("browser.event");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await page.locator("#events summary").waitFor();
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await page.getByRole("button", { name: "Enable", exact: true }).waitFor();
    assert.equal((await request(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ payload: {} }),
    })).statusCode, 401);
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.locator("#login").waitFor({ state: "visible" });
    assert.equal(await page.locator("#projects").textContent(), "");
    assert.deepEqual(errors, []);
    console.log("Browser regression passed: HTTPS login, project creation, ingestion, client metadata, safe payload display, filters, pause, logout.");
  } finally {
    if (browser) await browser.close();
    if (server && server.exitCode === null) {
      const stopped = new Promise((resolve) => server.once("exit", resolve));
      server.kill();
      await stopped;
    }
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
