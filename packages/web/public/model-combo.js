// A searchable model combobox for the custom OpenAI-compatible provider.
//
// Opening it (focus or the explicit toggle) lists the models the endpoint advertised; typing narrows them; a click, or
// ArrowUp/ArrowDown then Enter, puts one into the draft; Escape closes it. It never changes the running model: the
// Model page's Switch button stays the only way to do that, and whatever is in the field — an advertised model or any
// ID typed by hand — is what Switch will use. A query with no match says so instead of pretending to be open.
import { h, icon } from "./dom.js";

/** Case-insensitive match on an advertised model's ID and its display name. */
export function filterModels(models, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return models;
  return models.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
}

let combos = 0;

/**
 * modelCombobox({models, value, disabled, skipFocusOpen, onDraft}) → the field, its toggle, and its listbox.
 *
 * `onDraft(id)` runs for every change of the draft (typing or picking); it must not switch anything.
 * `skipFocusOpen` suppresses the open for exactly one focus event — the one restoring a field that was focused and
 * closed before a rebuild. Tab away and back, and the list opens as usual.
 */
export function modelCombobox({ models, value, disabled = false, skipFocusOpen = false, restore, onDraft }) {
  combos += 1;
  const id = `model-combo-${combos}`;
  const listId = `${id}-list`;
  const hintId = `${id}-hint`;
  const entries = models.map((model, index) => ({ model, optionId: `${id}-opt-${index}` }));
  const byModelId = new Map(entries.map(({ model, optionId }) => [model.id, optionId]));
  const byOptionId = new Map(entries.map(({ optionId }, index) => [optionId, index]));

  const input = h("input.input.mono.combo-input", {
    type: "text",
    role: "combobox",
    "aria-label": "Model ID",
    "aria-autocomplete": "list",
    "aria-controls": listId,
    "aria-describedby": hintId,
    "aria-expanded": "false",
    placeholder: "Type or choose a model ID…",
    value,
    disabled,
    autocomplete: "off",
    spellcheck: "false",
  });

  const options = entries.map(({ model, optionId }) =>
    h(
      "li.combo-option",
      { role: "option", id: optionId, "aria-selected": "false", dataset: { id: model.id }, on: { mousedown: (event) => event.preventDefault(), click: () => pick(model.id) } },
      h("span.combo-option-id", null, model.id),
      model.name !== model.id ? h("span.combo-option-name", null, model.name) : null,
    ),
  );
  const list = h("ul.combo-list", { role: "listbox", id: listId, "aria-label": "Advertised models", hidden: true }, options);
  const noMatch = h("p.combo-empty", { role: "status", hidden: true });
  const hint = h("p.combo-hint", { id: hintId }, `${models.length} advertised model${models.length === 1 ? "" : "s"} — type to filter, or enter any model ID.`);
  const toggle = h(
    "button.combo-toggle",
    { type: "button", "aria-label": "Show models", "aria-controls": listId, "aria-expanded": "false", disabled, on: { click: () => (isOpen ? close() : (openIn(), input.focus())) } },
    icon("chevron", 16),
  );

  let isOpen = false;
  let visible = options.slice();
  let activeIndex = -1;
  /** The owner is typing: their text narrows the list. Picking (or opening a chosen value) shows everything again. */
  let filtering = restore?.filtering ?? false;
  let skipNextFocus = skipFocusOpen;

  const exactChoice = () => byModelId.has(input.value.trim());
  const query = () => (filtering ? input.value : "");

  function reflectExpanded() {
    input.setAttribute("aria-expanded", isOpen ? "true" : "false");
    toggle.setAttribute("aria-expanded", isOpen ? "true" : "false");
    toggle.classList.toggle("is-open", isOpen);
    if (!isOpen) input.removeAttribute("aria-activedescendant");
  }

  function setOptionState() {
    for (const el of options) el.classList.remove("is-active");
    if (activeIndex >= 0 && visible[activeIndex]) {
      visible[activeIndex].classList.add("is-active");
      input.setAttribute("aria-activedescendant", visible[activeIndex].id);
    } else input.removeAttribute("aria-activedescendant");
  }

  function setSelected() {
    const selectedId = byModelId.get(input.value.trim());
    for (const el of options) el.setAttribute("aria-selected", el.id === selectedId ? "true" : "false");
  }

  function renderList() {
    // Recorded on the field itself: a rebuild (a model event) restores the query mode from this, not from how many
    // options happened to be hidden.
    input.dataset.filtering = filtering ? "true" : "false";
    const matched = new Set(filterModels(models, query()).map((model) => model.id));
    visible = options.filter((el) => matched.has(el.dataset.id));
    for (const el of options) el.hidden = !matched.has(el.dataset.id);
    setSelected();
    if (!visible.length) {
      // Nothing to show: the combobox is not expanded (its popup is gone), and the status line explains why.
      activeIndex = -1;
      isOpen = false;
      list.hidden = true;
      noMatch.hidden = false;
      noMatch.textContent = `No advertised model matches “${input.value.trim()}”. Switch still uses the typed ID.`;
    } else {
      noMatch.hidden = true;
      list.hidden = !isOpen;
    }
    reflectExpanded();
    setOptionState();
  }

  function openIn() {
    isOpen = true;
    // Opening (focus, the toggle, or an arrow key) always shows the catalog, even when the field holds an ID the
    // endpoint does not list. Typing is what narrows it again.
    filtering = false;
    renderList();
    activeIndex = visible.findIndex((el) => el.id === byModelId.get(input.value.trim()));
    if (activeIndex < 0 && input.value.trim() !== "") activeIndex = 0;
    setOptionState();
  }

  function close() {
    isOpen = false;
    activeIndex = -1;
    list.hidden = true;
    noMatch.hidden = true;
    for (const el of options) el.classList.remove("is-active");
    reflectExpanded();
  }

  function pick(modelId) {
    input.value = modelId;
    filtering = false;
    if (typeof onDraft === "function") onDraft(modelId, "pick");
    // Focus first: focusing opens the list, and a pick ends with it closed and the field ready for editing.
    input.focus();
    close();
  }

  function move(delta) {
    if (!visible.length) return;
    activeIndex = activeIndex < 0 ? (delta > 0 ? 0 : visible.length - 1) : (activeIndex + delta + visible.length) % visible.length;
    setOptionState();
    const el = visible[activeIndex];
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }

  input.addEventListener("input", () => {
    // Open first: opening infers the query mode from the text, and typing must win over that inference.
    if (!isOpen) openIn();
    filtering = true;
    renderList();
    activeIndex = visible.length ? 0 : -1;
    setOptionState();
    if (typeof onDraft === "function") onDraft(input.value, "type");
  });
  input.addEventListener("focus", () => {
    if (skipNextFocus) {
      skipNextFocus = false;
      return;
    }
    if (!isOpen) openIn();
  });
  input.addEventListener("blur", (event) => {
    if (event.relatedTarget && (event.relatedTarget === toggle || list.contains(event.relatedTarget))) return;
    close();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!isOpen) openIn();
      move(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) openIn();
      move(-1);
    } else if (event.key === "Enter") {
      if (!isOpen) {
        // Never let Enter submit the form from here: switching is the explicit Switch button's job.
        event.preventDefault();
        return;
      }
      event.preventDefault();
      const el = visible[activeIndex];
      if (el) pick(el.dataset.id);
      else close();
    } else if (event.key === "Tab") {
      close();
    }
  });

  // A rebuild (a model event) keeps what the owner was looking at: the same filter, the same highlighted option.
  if (restore?.open) {
    isOpen = true;
    renderList();
    // Option element ids belong to the previous instance, so the highlighted option is restored by its model id.
    const wantedId = restore.activeModelId ?? (exactChoice() ? input.value.trim() : undefined);
    const wantedOption = wantedId ? byModelId.get(wantedId) : undefined;
    activeIndex = wantedOption ? visible.findIndex((el) => el.id === wantedOption) : -1;
    reflectExpanded();
    list.hidden = !isOpen;
    setOptionState();
  }

  const root = h("div.combo", null, h("div.combo-field", null, input, toggle), list, noMatch, hint);
  // The toggle can hold focus too, so Escape closes the list wherever the owner is in the field.
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  return root;
}
