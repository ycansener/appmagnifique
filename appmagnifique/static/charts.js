"use strict";
const ChartRenderer = (() => {
  const NS = "http://www.w3.org/2000/svg";
  let hoverId = 0;
  const format = (value) => typeof value === "number" ? value.toLocaleString(undefined, { maximumFractionDigits: 4 })
    : typeof value === "object" ? JSON.stringify(value) : String(value);
  function svgNode(tag, attributes = {}, text) {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function table(points) {
    const hasSeries = points.some((point) => point.series !== undefined);
    const wrapper = document.createElement("div");
    wrapper.className = "chart-table-wrapper";
    const table = document.createElement("table");
    table.className = "chart-table";
    const head = document.createElement("thead");
    const header = document.createElement("tr");
    for (const label of [...(hasSeries ? ["Series"] : []), "Group / time", "Occurred at", "Value", "Client", "Event ID"]) {
      const cell = document.createElement("th");
      cell.scope = "col"; cell.textContent = label; header.append(cell);
    }
    head.append(header);
    const body = document.createElement("tbody");
    for (const point of points) {
      const row = document.createElement("tr");
      for (const value of [...(hasSeries ? [point.series] : []), point.label, point.timestamp || "", format(point.value), point.client_id || "", point.event_id || ""]) {
        const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
      }
      body.append(row);
    }
    table.append(head, body); wrapper.append(table);
    return wrapper;
  }
  function hoverPlot(svg, series, labels, positions) {
    const wrapper = document.createElement("div"); wrapper.className = "chart-plot";
    const tooltip = document.createElement("div");
    tooltip.className = "chart-hover"; tooltip.hidden = true;
    tooltip.id = `chart-hover-${++hoverId}`; tooltip.setAttribute("role", "tooltip");
    svg.setAttribute("tabindex", "0"); svg.setAttribute("aria-describedby", tooltip.id);
    const guide = svgNode("line", { y1: 20, y2: 235, class: "chart-hover-guide", visibility: "hidden" });
    if (positions) svg.append(guide);
    let active = -1;
    function show(index) {
      if (index === active && !tooltip.hidden) return;
      active = index;
      const label = labels[index];
      const entries = series.flatMap((group) => group.points
        .filter((point) => !positions || point.label === label)
        .map((point) => ({ name: positions ? group.name : point.label, value: point.value })))
        .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
      const heading = document.createElement("b"); heading.textContent = positions ? label : "All values";
      const list = document.createElement("ul");
      for (const entry of entries) {
        const row = document.createElement("li"), name = document.createElement("span"), value = document.createElement("strong");
        name.textContent = entry.name; value.textContent = format(entry.value);
        row.append(name, value); list.append(row);
      }
      tooltip.replaceChildren(heading, list); tooltip.hidden = false;
      if (positions) {
        guide.setAttribute("x1", positions[index]); guide.setAttribute("x2", positions[index]);
        guide.setAttribute("visibility", "visible");
      }
    }
    function hide() { tooltip.hidden = true; guide.setAttribute("visibility", "hidden"); }
    function pointer(event) {
      if (!positions) { show(0); return; }
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
      const x = point.matrixTransform(matrix.inverse()).x;
      let nearest = 0;
      positions.forEach((position, index) => {
        if (Math.abs(position - x) < Math.abs(positions[nearest] - x)) nearest = index;
      });
      show(nearest);
    }
    svg.addEventListener("pointermove", pointer);
    svg.addEventListener("pointerdown", pointer);
    wrapper.addEventListener("pointerleave", hide);
    svg.addEventListener("focus", () => show(Math.max(0, active)));
    svg.addEventListener("blur", hide);
    svg.addEventListener("keydown", (event) => {
      if (event.key === "Escape") hide();
      else if (positions && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
        event.preventDefault();
        show(Math.max(0, Math.min(labels.length - 1, active + (event.key === "ArrowRight" ? 1 : -1))));
      }
    });
    wrapper.append(svg, tooltip);
    return wrapper;
  }
  function render(container, config, result) {
    container.replaceChildren();
    const source = result.series || [{ name: config.title, points: result.points }];
    const data = result.series ? source.flatMap((group) => group.points.map((point) => ({ ...point, series: group.name }))) : result.points;
    if (!data.length) {
      const empty = document.createElement("p");
      empty.className = "empty"; empty.textContent = "No matching values in this time range.";
      container.append(empty); return;
    }
    if (config.chart_type === "table") {
      container.append(table(data)); return;
    }
    if (config.chart_type === "stat") {
      const point = data[data.length - 1];
      const value = document.createElement("strong");
      value.className = "chart-stat"; value.textContent = format(point.value);
      const label = document.createElement("p"); label.textContent = point.label;
      container.append(value, label); return;
    }
    const series = source.map((group, index) => ({
      ...group, color: index === 0 ? config.color : `hsl(${(index * 137.5) % 360} 55% 43%)`,
      points: group.points.filter((point) => typeof point.value === "number" && Number.isFinite(point.value)),
    })).filter((group) => group.points.length);
    const points = series.flatMap((group) => group.points);
    if (!points.length) {
      container.textContent = "No numeric values to plot."; return;
    }
    const svg = svgNode("svg", { viewBox: "0 0 640 290", role: "img", "aria-label": config.title, class: "chart-svg" });
    if (config.chart_type === "pie") {
      if (points.some((point) => point.value < 0)) {
        container.textContent = "Pie charts require nonnegative values. Choose another graph type."; return;
      }
      const scale = points.reduce((maximum, point) => Math.max(maximum, point.value), 0);
      const total = points.reduce((sum, point) => sum + (scale ? point.value / scale : 0), 0);
      if (!total) { container.textContent = "Pie chart total is zero."; return; }
      let angle = -Math.PI / 2;
      const legend = document.createElement("ul"); legend.className = "chart-legend";
      points.forEach((point, index) => {
        const fraction = (point.value / scale) / total;
        const end = angle + fraction * 2 * Math.PI;
        const color = index === 0 ? config.color : `hsl(${(index * 137.5) % 360} 55% 43%)`;
        let slice;
        if (!point.value) {
          slice = svgNode("g");
        } else if (fraction > 0.999999) {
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
      container.append(hoverPlot(svg, series, ["All values"]), legend); return;
    }
    const minimum = points.reduce((value, point) => Math.min(value, point.value), 0);
    let maximum = points.reduce((value, point) => Math.max(value, point.value), 0);
    if (minimum === maximum) maximum = minimum + 1;
    const magnitude = Math.max(Math.abs(minimum), Math.abs(maximum), 1);
    const normalizedMinimum = minimum / magnitude, normalizedMaximum = maximum / magnitude;
    const ticks = Array.from({ length: 5 }, (_, index) => {
      const value = (normalizedMinimum + (normalizedMaximum - normalizedMinimum) * index / 4) * magnitude;
      const full = format(value);
      return { value, label: full.length > 18
        ? value.toLocaleString(undefined, { notation: "scientific", maximumFractionDigits: 4 }) : full };
    });
    const measure = document.createElement("canvas").getContext("2d");
    if (measure) measure.font = "11px system-ui";
    for (const tick of ticks) tick.width = measure ? measure.measureText(tick.label).width : tick.label.length * 7;
    const labelWidth = ticks.reduce((width, tick) => Math.max(width, tick.width), 0);
    const left = Math.max(72, Math.ceil(labelWidth) + 20), top = 20, width = 640 - left - 28, height = 215;
    const y = (value) => top + height * (1 - ((value / magnitude - normalizedMinimum) / (normalizedMaximum - normalizedMinimum)));
    for (const { value, label } of ticks) {
      const position = y(value);
      svg.append(svgNode("line", { x1: left, x2: left + width, y1: position, y2: position, stroke: "var(--line)" }),
        svgNode("text", { x: left - 8, y: position + 4, "text-anchor": "end", class: "chart-label" }, label));
    }
    const labels = [...new Set(points.map((point) => point.label))];
    const validTimes = config.group_by === "time" && labels.every((label) => Number.isFinite(Date.parse(label)));
    if (validTimes) labels.sort((a, b) => Date.parse(a) - Date.parse(b));
    const times = labels.map((label) => Date.parse(label));
    const useTime = validTimes && times[0] !== times[times.length - 1];
    const inset = Math.max(width * 0.05, config.chart_type === "bar" ? width / (2 * labels.length) : 0);
    const x = (index) => useTime ? left + inset + (width - 2 * inset) * (times[index] - times[0]) / (times[times.length - 1] - times[0])
      : left + width * (index + 0.5) / labels.length;
    const positions = labels.map((_, index) => x(index));
    const indices = new Map(labels.map((label, index) => [label, index]));
    const zero = y(0);
    const spacing = Math.min(width / labels.length, ...positions.slice(1).map((position, index) => position - positions[index]));
    series.forEach((group, groupIndex) => {
      const ordered = [...group.points].sort((a, b) => indices.get(a.label) - indices.get(b.label));
      const px = (point) => x(indices.get(point.label));
      if (config.chart_type === "bar") {
        const barWidth = spacing * 0.7 / series.length;
        ordered.forEach((point) => {
          const bar = svgNode("rect", { x: px(point) - spacing * 0.35 + groupIndex * barWidth,
            y: Math.min(y(point.value), zero), width: barWidth,
            height: Math.max(1, Math.abs(y(point.value) - zero)), fill: group.color });
          bar.append(svgNode("title", {}, `${point.label}: ${format(point.value)}`)); svg.append(bar);
        });
      } else {
        const coordinates = ordered.map((point) => `${px(point)},${y(point.value)}`);
        if (config.chart_type === "area") {
          svg.append(svgNode("polygon", { points: `${px(ordered[0])},${zero} ${coordinates.join(" ")} ${px(ordered[ordered.length - 1])},${zero}`, fill: group.color, "fill-opacity": 0.18 }));
        }
        svg.append(svgNode("polyline", { points: coordinates.join(" "), fill: "none", stroke: group.color, "stroke-width": 2 }));
        if (points.length <= 1000) ordered.forEach((point) => {
          const dot = svgNode("circle", { cx: px(point), cy: y(point.value), r: 3, fill: group.color });
          dot.append(svgNode("title", {}, `${point.label}: ${format(point.value)}`)); svg.append(dot);
        });
      }
    });
    const step = Math.max(1, Math.ceil(labels.length / 5));
    labels.forEach((value, index) => {
      if (index % step) return;
      const label = value.includes("T") ? value.replace("T", " ").slice(0, 16) : value.slice(0, 18);
      svg.append(svgNode("text", { x: x(index), y: top + height + 24, "text-anchor": "middle", class: "chart-label" }, label));
    });
    container.append(hoverPlot(svg, series, labels, positions));
    if (result.series) {
      const legend = document.createElement("ul"); legend.className = "chart-legend";
      for (const group of series) {
        const item = document.createElement("li"), swatch = svgNode("svg", { width: 12, height: 12, "aria-hidden": "true" });
        swatch.append(svgNode("rect", { width: 12, height: 12, fill: group.color }));
        item.append(swatch, document.createTextNode(` ${group.name}`)); legend.append(item);
      }
      container.append(legend);
    }
    const details = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "View graph data";
    details.append(summary);
    details.addEventListener("toggle", () => {
      if (details.open && details.children.length === 1) details.append(table(data));
    });
    container.append(details);
  }
  return { render };
})();
