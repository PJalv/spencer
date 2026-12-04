// "What's new": release notes for every version between this Spencer and the newest release, and the
// one-click update (single-file binary installs). Notes come from GitHub Releases and are rendered as
// Markdown with md.js (text nodes only, no remote loads).
import { h, icon, ago } from "./dom.js";
import { api, attempt, toast } from "./api.js";
import { S, on, setUpdate } from "./state.js";
import { viewHeader } from "./common.js";
import { markdown } from "./md.js";

const when = (ts) => { const a = ago(ts); return a === "now" ? "just now" : `${a} ago`; };
const v = (s) => (s && /^\d/.test(s) ? `v${s.replace(/\+.*$/, "")}` : s || "?");
const BUSY = new Set(["checking", "downloading", "installing", "restarting"]);
const PHASE_TEXT = {
  checking: "Checking for updates…",
  downloading: "Downloading and verifying the release…",
  installing: "Installing…",
  restarting: "Restarting into the new version…",
};

export function updateView(main) {
  const subtitle = h("span.subtitle");
  const bar = h("section.model-card.update-bar", { "aria-live": "polite" });
  const notes = h("div.release-notes");
  const autoBox = h("input", { type: "checkbox", role: "switch" });
  const auto = h(
    "label.switch-row",
    null,
    autoBox,
    h("span", null, h("strong", null, "Install updates automatically"), h("span.hint.block", null, "Spencer checks once a day. With this on it installs a new release by itself, when it isn't busy, and restarts.")),
  );

  main.append(
    viewHeader([h("span.title-icon", { "aria-hidden": "true" }, icon("spark", 18)), h("div.title-stack", null, h("h1", null, "What's new"), subtitle)]),
    h("div.page", null, h("div.page-body", null, bar, auto, h("h2.section-title", null, "Release notes"), notes)),
  );

  autoBox.addEventListener("change", async () => {
    autoBox.disabled = true;
    const r = await attempt(() => api.setAutoUpdate(autoBox.checked));
    autoBox.disabled = false;
    if (r) setUpdate(r);
    render();
  });

  const check = async () => {
    const r = await attempt(() => api.checkUpdate());
    if (r) setUpdate(r);
  };
  const install = async () => {
    const r = await attempt(() => api.applyUpdate());
    if (r) setUpdate(r);
  };

  const render = () => {
    const u = S.update;
    if (!u) {
      subtitle.textContent = `You have ${v(S.version)}`;
      bar.replaceChildren(h("p.hint", null, "Update status is not available from this Spencer."));
      auto.hidden = true;
      notes.replaceChildren();
      return;
    }
    const busy = BUSY.has(u.phase);
    subtitle.textContent = u.available ? `You have ${v(u.current)} · ${v(u.latest)} is out` : `You have ${v(u.current)}`;
    const checkBtn = h("button.btn", { type: "button", disabled: busy, on: { click: check } }, icon("search", 14), "Check now");
    const rows = [];
    if (busy) rows.push(h("p.update-status", null, icon("clock", 14), PHASE_TEXT[u.phase] ?? "Working…"));
    else if (u.phase === "error") rows.push(h("p.update-status.bad", null, icon("warn", 14), u.error || "Something went wrong"));
    else if (u.available) rows.push(h("p.update-status", null, h("strong", null, `Spencer ${v(u.latest)} is available.`), ` ${u.notes.length > 1 ? `${u.notes.length} releases since yours.` : ""}`));
    else if (u.checkedAt) rows.push(h("p.update-status.ok", null, icon("check", 14), `You're on the newest version. Checked ${when(u.checkedAt)}.`));
    else rows.push(h("p.update-status", null, "Not checked yet."));

    const actions = [checkBtn];
    if (u.available && u.canApply) {
      actions.unshift(h("button.btn.primary", { type: "button", disabled: busy, on: { click: install } }, icon("down", 14), `Update to ${v(u.latest)}`));
    }
    rows.push(h("div.update-actions", null, ...actions));
    if (!u.canApply && u.how) rows.push(h("p.hint", null, u.how));
    else if (u.canApply) rows.push(h("p.hint", null, "The download is checked against the release's SHA-256 sums, then Spencer restarts in place. Your data, channels and settings stay as they are."));
    bar.replaceChildren(...rows);

    auto.hidden = !u.canApply;
    autoBox.checked = !!u.auto;

    if (!u.notes?.length) {
      notes.replaceChildren(h("p.hint", null, u.checkedAt ? "No newer releases." : "Notes appear here once Spencer has checked for updates."));
      return;
    }
    notes.replaceChildren(
      ...u.notes.map((n) =>
        h(
          "article.release-note",
          null,
          h(
            "header.release-head",
            null,
            h("h3", null, n.name && n.name !== `v${n.version}` ? `${v(n.version)} — ${n.name}` : v(n.version)),
            n.publishedAt ? h("span.hint", null, new Date(n.publishedAt).toLocaleDateString()) : null,
            n.url ? h("a.release-link", { href: n.url, target: "_blank", rel: "noopener noreferrer" }, "On GitHub", icon("link", 12)) : null,
          ),
          h("div.md.release-body", null, ...(n.body?.trim() ? markdown(n.body, undefined, { htmlPreview: false }) : [h("p.hint", null, "No notes for this release.")])),
        ),
      ),
    );
  };

  render();
  if (S.update && !S.update.checkedAt && !BUSY.has(S.update.phase)) void check();
  const off = on("update", render);
  return { destroy: () => off() };
}

/** One line for Settings › About. */
export function updateSummary(u) {
  if (!u) return null;
  if (BUSY.has(u.phase)) return PHASE_TEXT[u.phase];
  if (u.phase === "error") return "Update check failed";
  if (u.available) return `${v(u.latest)} available`;
  if (u.checkedAt) return "Up to date";
  return "Not checked yet";
}

/** After a reconnect: say so when the daemon came back on another version. */
let lastVersion = "";
export function noteVersion(version) {
  if (lastVersion && version && version !== lastVersion) toast(`Spencer updated to ${v(version.replace(/\+.*$/, ""))}`, "info");
  if (version) lastVersion = version;
}
