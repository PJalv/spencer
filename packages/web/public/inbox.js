// "Needs you": everything waiting for the owner's decision, in one place.
// Pending ask_owner requests, outgoing files to approve, incoming files to accept.
import { h, icon } from "./dom.js";
import { api, attempt } from "./api.js";
import { S, on, needsAction, pendingRequests, setTransfers, pendingContextResetsForMe, upsertContextReset, channelTitle } from "./state.js";
import { viewHeader, emptyState } from "./common.js";
import { requestCard, secretRequestCard } from "./requests.js";
import { transferCard } from "./transfers.js";

export function inboxView(main) {
  const body = h("div.page-body");
  main.append(viewHeader([h("span.title-icon.attn", { "aria-hidden": "true" }, icon("inbox", 18)), h("div.title-stack", null, h("h1", null, "Needs you"), h("span.subtitle", null, "Decisions your Spencer is waiting on"))]), h("div.page", null, body));

  const render = () => {
    const resets = pendingContextResetsForMe();
    const pending = pendingRequests();
    const files = [...S.transfers.values()].filter(needsAction).sort((a, b) => a.createdAt - b.createdAt);
    const decided = [...S.requests.values()].filter((r) => r.state !== "pending").sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt)).slice(0, 8);
    const secrets = [...S.secretRequests.values()].filter(r => r.state === "pending");
    const nodes = secrets.map(secretRequestCard);
    if (!pending.length && !files.length && !secrets.length && !resets.length) {
      nodes.push(
        emptyState({
          icon: "check",
          title: "Nothing needs you",
          text: "When another person's Spencer asks yours to do something, or a file needs your approval, it shows up here.",
        }),
      );
    }
    if (resets.length) nodes.push(h("section.inbox-section", { "aria-label": "Context resets" }, h("h2.section-title", null, "Context resets"), resets.map((p) => {
      const decide = async (accept) => { const result = await attempt(() => api.decideContextReset(p.ch, p.proposalId, accept)); if (result) upsertContextReset(result); };
      return h("div.callout.info.context-reset-banner", null, h("div", null, h("strong", null, channelTitle(S.channels.get(p.ch))), p.reason ? h("p", null, p.reason) : null), h("div", null, h("button.btn.sm.primary", { type: "button", on: { click: () => decide(true) } }, "Approve"), h("button.btn.sm", { type: "button", on: { click: () => decide(false) } }, "Decline")));
    })));
    if (pending.length) {
      nodes.push(h("section.inbox-section", { "aria-label": "Requests" }, h("h2.section-title", null, "Requests", h("span.count", null, String(pending.length))), pending.map((r) => requestCard(r.id))));
    }
    if (files.length) {
      nodes.push(h("section.inbox-section", { "aria-label": "Files" }, h("h2.section-title", null, "Files", h("span.count", null, String(files.length))), files.map((t) => transferCard(t, { showChannel: true }))));
    }
    if (decided.length) {
      nodes.push(h("section.inbox-section.quiet", { "aria-label": "Decided" }, h("h2.section-title", null, "Decided"), decided.map((r) => requestCard(r.id))));
    }
    body.replaceChildren(...nodes);
  };
  render();
  attempt(() => api.transfers()).then((r) => r && Array.isArray(r.items) && setTransfers(r.items));
  const offs = [on("requests", render), on("secretRequests", render), on("transfers", render), on("channels", render), on("contextResets", render)];
  return { destroy: () => offs.forEach((f) => f()) };
}
