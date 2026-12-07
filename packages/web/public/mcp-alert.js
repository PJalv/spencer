// A bar on every page when an MCP server's sign-in expired, is about to expire, or is missing, so the owner finds out
// before a tool call fails. Hidden on the MCP servers page itself (its cards say the same) and until the state changes
// after the owner closes it.
import { h, icon } from "./dom.js";
import { S, on } from "./state.js";
import { navigate } from "./router.js";
import { authProblem, signInMcp } from "./mcp.js";

const dismissed = new Set(); // `${name}:${state}` the owner closed in this page load

const key = (s) => `${s.name}:${s.auth?.state}`;

/** Servers whose sign-in needs the owner, worst first. */
export function mcpAuthProblems(servers = S.mcp) {
  const rank = { expired: 0, signin_required: 1, expiring: 2 };
  return servers.filter((s) => authProblem(s)).sort((a, b) => (rank[a.auth.state] ?? 9) - (rank[b.auth.state] ?? 9));
}

export function mountMcpAlert(el) {
  if (!el) return;
  const render = () => {
    const open = mcpAuthProblems().filter((s) => !dismissed.has(key(s)));
    if (!open.length || S.view?.name === "mcp") {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    const first = open[0];
    const more = open.length - 1;
    const oauth = first.auth.kind === "oauth";
    el.className = `mcp-alert ${first.auth.state === "expiring" ? "attn" : "bad"}`;
    el.replaceChildren(
      icon("warn", 15),
      h("span.mcp-alert-text", null, authProblem(first), more ? ` (and ${more} more)` : ""),
      oauth ? h("button.btn.sm.primary", { type: "button", on: { click: () => signInMcp(first.name) } }, first.auth.state === "signin_required" ? "Sign in" : "Sign in again") : null,
      h("button.btn.sm", { type: "button", on: { click: () => navigate({ name: "mcp" }) } }, "MCP servers"),
      h(
        "button.icon-btn.mcp-alert-close",
        {
          type: "button",
          "aria-label": "Close",
          title: "Close until this changes",
          on: {
            click: () => {
              for (const s of open) dismissed.add(key(s));
              render();
            },
          },
        },
        icon("close", 14),
      ),
    );
    el.hidden = false;
  };
  on("mcp", render);
  window.addEventListener("hashchange", () => queueMicrotask(render));
  render();
  return render;
}
