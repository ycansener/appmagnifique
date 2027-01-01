"use strict";
const filterControls = new Map();

function filterValues(id) {
  return [...$(id).querySelectorAll('input[type="checkbox"]:checked')].map((input) => input.value);
}

function setFilterOptions(id, choices, selected = filterValues(id)) {
  selected = [...new Set(selected.filter(Boolean))];
  const control = filterControls.get(id);
  const options = new Map(choices.map(({ value, label }) => [String(value), label]));
  for (const value of selected) if (!options.has(value)) options.set(value, value);
  control.options.replaceChildren();
  for (const [value, text] of options) {
    const label = element("label", "", "filter-option");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "form-check-input";
    checkbox.value = value;
    checkbox.checked = selected.includes(value);
    label.append(checkbox, element("span", text));
    control.options.append(label);
  }
  if (!options.size) control.options.append(element("p", "No values available.", "muted"));
  control.update();
}

function writeFilterQuery(query, key, id) {
  query.delete(key);
  for (const value of filterValues(id)) query.append(key, value);
}

function closeFilters(except) {
  for (const [id, control] of filterControls) if (id !== except) control.close();
}

for (const host of document.querySelectorAll("[data-filter]")) {
  const id = host.id;
  const name = host.dataset.filter;
  const caption = element("span", name, "filter-caption");
  caption.id = `${id}-label`;
  const toggle = element("button", "", "filter-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-label", name);
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", `${id}-dropdown`);
  const dropdown = element("div", "", "filter-dropdown");
  dropdown.id = `${id}-dropdown`;
  dropdown.hidden = true;
  dropdown.setAttribute("role", "group");
  dropdown.setAttribute("aria-labelledby", caption.id);
  const actions = element("div", "", "filter-actions");
  const options = element("div", "", "filter-options");
  const update = () => {
    const checked = [...options.querySelectorAll("input:checked")];
    toggle.textContent = !checked.length ? host.dataset.all
      : checked.length === 1 ? checked[0].nextElementSibling.textContent : `${checked.length} selected`;
    toggle.setAttribute("aria-description", toggle.textContent);
  };
  const close = () => {
    dropdown.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
  };
  for (const [text, checked] of [["Select all", true], ["Clear", false]]) {
    const button = element("button", text);
    button.type = "button";
    button.addEventListener("click", () => {
      options.querySelectorAll("input").forEach((input) => { input.checked = checked; });
      update();
    });
    actions.append(button);
  }
  toggle.addEventListener("click", () => {
    const open = dropdown.hidden;
    closeFilters(id);
    dropdown.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  });
  options.addEventListener("change", update);
  host.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !dropdown.hidden) {
      event.preventDefault();
      close();
      toggle.focus();
    }
  });
  host.addEventListener("focusout", (event) => {
    if (!host.contains(event.relatedTarget)) close();
  });
  dropdown.append(actions, options);
  host.append(caption, toggle, dropdown);
  filterControls.set(id, { options, update, close });
  update();
}
document.addEventListener("click", (event) => {
  if (!event.target.closest("[data-filter]")) closeFilters();
});
document.addEventListener("submit", () => closeFilters());
