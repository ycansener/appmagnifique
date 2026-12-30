"use strict";
const ChartRenderer = (() => {
  const NS = "http://www.w3.org/2000/svg";
  const format = (value) => typeof value === "number" ? value.toLocaleString(undefined, { maximumFractionDigits: 4 })
    : typeof value === "object" ? JSON.stringify(value) : String(value);
  function svgNode(tag, attributes = {}, text) {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function table(points) {
    const wrapper = document.createElement("div");
    wrapper.className = "chart-table-wrapper";
    const table = document.createElement("table");
    table.className = "chart-table";
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    for (const label of ["Group / time", "Occurred at", "Value", "Client", "Event ID"]) {
      const cell = document.createElement("th");
      cell.scope = "col"; cell.textContent = label; header.append(cell);
    }
    head.append(header);
    const body = document.createElement("tbody");
    for (const point of points) {
      const row = document.createElement("tr");
      for (const value of [point.label, point.timestamp || "", format(point.value), point.client_id || "", point.event_id || ""]) {
        const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
      }
      body.append(row);
    }
    table.append(head, body); wrapper.append(table);
    return wrapper;
  }
  function render(container, config, result) {
    container.replaceChildren();
    if (!result.points.length) {
      const empty = document.createElement("p");
      empty.className = "empty"; empty.textContent = "No matching values in this time range.";
      container.append(empty); return;
    }
    if (config.chart_type === "table") {
      container.append(table(result.points)); return;
    }
    if (config.chart_type === "stat") {
      const point = result.points[result.points.length - 1];
      const value = document.createElement("strong");
      value.className = "chart-stat"; value.textContent = format(point.value);
      const label = document.createElement("p"); label.textContent = point.label;
      container.append(value, label); return;
    }
    const points = result.points.filter((point) => typeof point.value === "number" && Number.isFinite(point.value));
    if (!points.length) {
      container.textContent = "No numeric values to plot."; return;
    }
    const svg = svgNode("svg", { viewBox: "0 0 640 290", role: "img", "aria-label": config.title, class: "chart-svg" });
    if (config.chart_type === "pie") {
      if (points.some((point) => point.value < 0)) {
        container.textContent = "Pie charts require nonnegative values. Choose another graph type."; return;
      }
      const scale = Math.max(...points.map((point) => point.value));
      const total = points.reduce((sum, point) => sum + (scale ? point.value / scale : 0), 0);
      if (!total) { container.textContent = "Pie chart total is zero."; return; }
      let angle = -Math.PI / 2;
      const legend = document.createElement("ul"); legend.className = "chart-legend";
      points.forEach((point, index) => {
        if (!point.value) return;
        const fraction = (point.value / scale) / total;
        const end = angle + fraction * 2 * Math.PI;
        const color = index === 0 ? config.color : `hsl(${(index * 137.5) % 360} 55% 43%)`;
        let slice;
        if (fraction > 0.999999) {
          slice = svgNode("circle", { cx: 320, cy: 135, r: 115, fill: color });
        } else {
          const x1 = 320 + 115 * Math.cos(angle), y1 = 135 + 115 * Math.sin(angle);
          const x2 = 320 + 115 * Math.cos(end), y2 = 135 + 115 * Math.sin(end);
          slice = svgNode("path", { d: `M320 135 L${x1} ${y1} A115 115 0 ${fraction > 0.5 ? 1 : 0} 1 ${x2} ${y2} Z`, fill: color });
        }
        slice.append(svgNode("title", {}, `${point.label}: ${format(point.value)} (${(fraction * 100).toFixed(1)}%)`));
        svg.append(slice);
        const item = document.createElement("li");
        const swatch = svgNode("svg", { width: 12, height: 12, "aria-hidden": "true" });
        swatch.append(svgNode("rect", { width: 12, height: 12, fill: color }));
        item.append(swatch, document.createTextNode(` ${point.label}: ${format(point.value)}`));
        legend.append(item); angle = end;
      });
      container.append(svg, legend); return;
    }
    const left = 72, top = 20, width = 540, height = 215;
    let minimum = Math.min(0, ...points.map((point) => point.value));
    let maximum = Math.max(0, ...points.map((point) => point.value));
    if (minimum === maximum) maximum = minimum + 1;
    const magnitude = Math.max(Math.abs(minimum), Math.abs(maximum), 1);
    const normalizedMinimum = minimum / magnitude, normalizedMaximum = maximum / magnitude;
    const y = (value) => top + height * (1 - ((value / magnitude - normalizedMinimum) / (normalizedMaximum - normalizedMinimum)));
    for (let index = 0; index <= 4; index++) {
      const value = (minimum / magnitude + (maximum / magnitude - minimum / magnitude) * index / 4) * magnitude;
      const position = y(value);
      svg.append(svgNode("line", { x1: left, x2: left + width, y1: position, y2: position, stroke: "var(--line)" }),
        svgNode("text", { x: left - 8, y: position + 4, "text-anchor": "end", class: "chart-label" }, format(value)));
    }
    const times = points.map((point) => Date.parse(point.label));
    const useTime = config.group_by === "time" && times.every(Number.isFinite) && times[0] !== times[times.length - 1];
    const x = (index) => useTime ? left + width * (0.05 + 0.9 * (times[index] - times[0]) / (times[times.length - 1] - times[0]))
      : left + width * (index + 0.5) / points.length;
    const zero = y(0);
    if (config.chart_type === "bar") {
      points.forEach((point, index) => {
        const bar = svgNode("rect", { x: x(index) - width / points.length * 0.35,
          y: Math.min(y(point.value), zero), width: width / points.length * 0.7,
          height: Math.max(1, Math.abs(y(point.value) - zero)), fill: config.color });
        bar.append(svgNode("title", {}, `${point.label}: ${format(point.value)}`)); svg.append(bar);
      });
    } else {
      const coordinates = points.map((point, index) => `${x(index)},${y(point.value)}`);
      if (config.chart_type === "area") {
        svg.append(svgNode("polygon", { points: `${x(0)},${zero} ${coordinates.join(" ")} ${x(points.length - 1)},${zero}`, fill: config.color, "fill-opacity": 0.18 }));
      }
      svg.append(svgNode("polyline", { points: coordinates.join(" "), fill: "none", stroke: config.color, "stroke-width": 2 }));
      points.forEach((point, index) => {
        const dot = svgNode("circle", { cx: x(index), cy: y(point.value), r: 3, fill: config.color });
        dot.append(svgNode("title", {}, `${point.label}: ${format(point.value)}`)); svg.append(dot);
      });
    }
    const step = Math.max(1, Math.ceil(points.length / 5));
    points.forEach((point, index) => {
      if (index % step) return;
      const label = point.label.includes("T") ? point.label.replace("T", " ").slice(0, 16) : point.label.slice(0, 18);
      svg.append(svgNode("text", { x: x(index), y: top + height + 24, "text-anchor": "middle", class: "chart-label" }, label));
    });
    container.append(svg);
    const details = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "View graph data";
    details.append(summary, table(result.points)); container.append(details);
  }
  return { render };
})();
