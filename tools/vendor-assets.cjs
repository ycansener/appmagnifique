const { copyFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const destination = path.join(root, "appmagnifique", "static", "vendor");
const assets = [
  ["admin-lte", "dist/css/adminlte.min.css", "adminlte.min.css"],
  ["admin-lte", "dist/js/adminlte.min.js", "adminlte.min.js"],
  ["bootstrap", "dist/js/bootstrap.bundle.min.js", "bootstrap.bundle.min.js"],
  ["bootstrap-icons", "font/bootstrap-icons.min.css", "bootstrap-icons.min.css"],
  ["bootstrap-icons", "font/fonts/bootstrap-icons.woff2", "fonts/bootstrap-icons.woff2"],
  ["bootstrap-icons", "font/fonts/bootstrap-icons.woff", "fonts/bootstrap-icons.woff"],
];
for (const [name, source, target] of assets) {
  const output = path.join(destination, ...target.split("/"));
  mkdirSync(path.dirname(output), { recursive: true });
  copyFileSync(path.join(root, "node_modules", name, ...source.split("/")), output);
}
const notices = ["AdminLTE, Bootstrap, and Bootstrap Icons are distributed under their MIT licenses.\n"];
for (const name of ["admin-lte", "bootstrap", "bootstrap-icons"]) {
  const folder = path.join(root, "node_modules", name);
  const { version } = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));
  notices.push(`${name} ${version}\n\n${readFileSync(path.join(folder, "LICENSE"), "utf8")}`);
}
writeFileSync(path.join(destination, "LICENSES.txt"), notices.join("\n\n"), "utf8");
console.log("Vendored pinned AdminLTE, Bootstrap, and icon assets with license notices.");
