// Local daemon API client (docs/PROTOCOL.md §8) and the events WebSocket.
import { h, icon, iconButton } from "./dom.js";

const token = document.querySelector('meta[name="spencer-token"]')?.getAttribute("content") ?? "";

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body) {
  const headers = { "X-Spencer-Token": token, Accept: "application/json" };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError("Can't reach Spencer. Is the daemon running?", 0);
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const msg = data && typeof data.error === "string" ? data.error : `${res.status} ${res.statusText}`;
    throw new ApiError(msg, res.status);
  }
  return data ?? {};
}

const enc = encodeURIComponent;

export const api = {
  proposeContextReset: (ch, reason) => request("POST", `/api/channels/${enc(ch)}/context-reset`, reason ? { reason } : {}),
  decideContextReset: (ch, proposalId, accept) => request("POST", `/api/channels/${enc(ch)}/context-reset/${enc(proposalId)}`, { accept }),
  resetOwner: (cancelFollowups = true) => request("POST", "/api/owner/reset", { cancelFollowups }),
  typing: (ch, active) => { void request("POST", `/api/channels/${ch}/typing`, { active }).catch(() => {}); },
  workBrief: () => request("GET", "/api/work-brief"),
  addWorkBrief: item => request("POST", "/api/work-brief", item),
  patchWorkBrief: (id, patch) => request("PATCH", `/api/work-brief/${enc(id)}`, patch),
  deleteWorkBrief: id => request("DELETE", `/api/work-brief/${enc(id)}`),
  toolPolicies: (kind, id) => request("GET", policyPath(kind, id)),
  setToolPolicies: (kind, id, rules) => request("PUT", policyPath(kind, id), { rules }),
  memoir: (kind, id, markSeen = false) => request("GET", `/api/${kind === "peer" ? "peers" : "channels"}/${enc(id)}/memoir${markSeen ? "?markSeen=1" : ""}`),
  setRules: (kind, id, text) => request("PUT", `/api/${kind === "peer" ? "peers" : "channels"}/${enc(id)}/rules`, { text }),
  addMemoirNote: (kind, id, text, pinned = false) => request("POST", `/api/${kind === "peer" ? "peers" : "channels"}/${enc(id)}/notes`, { text, pinned }),
  patchMemoirNote: (id, patch) => request("PATCH", `/api/memoir/notes/${enc(id)}`, patch),
  deleteMemoirNote: id => request("DELETE", `/api/memoir/notes/${enc(id)}`),
  bio: () => request("GET", "/api/bio"),
  setBio: text => request("PUT", "/api/bio", { text }),
  peers: () => request("GET", "/api/peers"),
  state: () => request("GET", "/api/state"),
  ownerMessages: (limit = 200) => request("GET", `/api/owner/messages?limit=${limit}`),
  ownerSend: (text, attachments = [], requestId, mode) => request("POST", "/api/owner/messages", { text, attachments, ...(requestId ? { requestId } : {}), ...(mode ? { mode } : {}) }),
  ownerStop: () => request("POST", "/api/owner/stop"),
  ownerContinue: () => request("POST", "/api/owner/continue"),
  ownerCompact: () => request("POST", "/api/owner/compact"),
  ownerWithdraw: (id) => request("DELETE", `/api/owner/queue/${enc(id)}`),
  uploadOwnerFile: (file, uploadId, onProgress) => new Promise((resolve, reject) => {
    const params = new URLSearchParams({ name: file.name, uploadId });
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/owner/attachments/upload?${params}`);
    xhr.setRequestHeader("X-Spencer-Token", token);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(e.loaded / e.total);
    });
    xhr.addEventListener("load", () => {
      let data;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve(data ?? {});
      } else reject(new ApiError(data && typeof data.error === "string" ? data.error : `${xhr.status} ${xhr.statusText}`, xhr.status));
    });
    xhr.addEventListener("error", () => reject(new ApiError("Can't reach Spencer. Is the daemon running?", 0)));
    xhr.addEventListener("abort", () => reject(new ApiError("Upload was cancelled", 0)));
    xhr.send(file);
  }),
  channelMessages: (ch, limit = 100, before, markRead = true) =>
    request("GET", `/api/channels/${enc(ch)}/messages?limit=${limit}${before !== undefined ? `&before=${enc(before)}` : ""}${markRead ? "" : "&markRead=false"}`),
  channelSend: (ch, text, mentions) => request("POST", `/api/channels/${enc(ch)}/messages`, mentions?.length ? { text, mentions } : { text }),
  previewChannel: (ch) => request("GET", `/api/channels/${enc(ch)}/preview`),
  patchChannel: (ch, patch) => request("PATCH", `/api/channels/${enc(ch)}`, patch),
  leaveChannel: (ch) => request("DELETE", `/api/channels/${enc(ch)}`),
  createInvite: (kind, name, relay) => request("POST", "/api/invites", { kind, name, ...(relay ? { relay } : {}) }),
  acceptInvite: (link) => request("POST", "/api/invites/accept", { link }),
  transfers: () => request("GET", "/api/transfers"),
  sendFile: (ch, path, to) => request("POST", "/api/transfers", to ? { ch, path, to } : { ch, path }),
  uploadFile: (ch, file, to, uploadId, onProgress) => new Promise((resolve, reject) => {
    const params = new URLSearchParams({ ch, name: file.name, uploadId });
    if (to) params.set("to", to);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/transfers/upload?${params}`);
    xhr.setRequestHeader("X-Spencer-Token", token);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable && e.total > 0) onProgress?.(e.loaded / e.total);
    });
    xhr.addEventListener("load", () => {
      let data;
      try { data = JSON.parse(xhr.responseText); } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress?.(1);
        resolve(data ?? {});
      }
      else reject(new ApiError(data && typeof data.error === "string" ? data.error : `${xhr.status} ${xhr.statusText}`, xhr.status));
    });
    xhr.addEventListener("error", () => reject(new ApiError("Can't reach Spencer. Is the daemon running?", 0)));
    xhr.addEventListener("abort", () => reject(new ApiError("Upload was cancelled", 0)));
    xhr.send(file);
  }),
  transferAction: (tid, action) => request("POST", `/api/transfers/${enc(tid)}/${action}`),
  resetP2p: (ch) => request("POST", "/api/p2p/reset", ch ? { ch } : {}),
  deleteTransferFile: (tid) => request("DELETE", `/api/transfers/${enc(tid)}/file`),
  transferDownload: async (tid, name) => {
    const response = await fetch(`/api/transfers/${enc(tid)}/download`, { headers: { "X-Spencer-Token": token } });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(typeof body?.error === "string" ? body.error : "Download failed");
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a"); link.href = url; link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  ownerAttachmentImage: (id) => request("GET", `/api/owner/attachments/${enc(id)}/image`),
  transferPreview: (tid) => request("GET", `/api/transfers/${enc(tid)}/preview`),
  mcp: () => request("GET", "/api/mcp"),
  saveMcpServer: (name, config) => request("PUT", `/api/mcp/servers/${encodeURIComponent(name)}`, config),
  removeMcpServer: (name) => request("DELETE", `/api/mcp/servers/${encodeURIComponent(name)}`),
  testMcpServer: (name) => request("POST", `/api/mcp/servers/${encodeURIComponent(name)}/test`),
  signInMcpServer: (name) => request("POST", `/api/mcp/servers/${encodeURIComponent(name)}/signin`),
  signOutMcpServer: (name) => request("POST", `/api/mcp/servers/${encodeURIComponent(name)}/signout`),
  setExperimental: (enabled) => request("PUT", "/api/experimental", { enabled }),
  checkUpdate: () => request("POST", "/api/update/check"),
  applyUpdate: () => request("POST", "/api/update/apply"),
  setAutoUpdate: (enabled) => request("PUT", "/api/update/auto", { enabled }),
  soul: () => request("GET", "/api/soul"),
  setSoul: (text) => request("PUT", "/api/soul", { text }),
  cancelAllFollowups: (conv) => request("POST", "/api/followups/cancel-all", conv ? { conv } : {}),
  cancelFollowup: (id) => request("POST", `/api/followups/${enc(id)}/cancel`),
  decideSecretRequest: (id, body) => request("POST", `/api/secret-requests/${enc(id)}`, body),
  decideRequest: (id, approve) => request("POST", `/api/requests/${enc(id)}/${approve ? "approve" : "deny"}`),
  model: () => request("GET", "/api/model"),
  saveProviderAuth: (provider, opts = {}) => request("PUT", "/api/model/auth", { provider, ...opts }),
  setModel: (provider, modelId, opts = {}) => request("PUT", "/api/model", { provider, modelId, ...opts }),
  setConversationModel: (provider, modelId, opts = {}) => request("PUT", "/api/model/conversation", provider === null ? { provider } : { provider, modelId, ...opts }),
  conversation: (ch) => request("GET", `/api/channels/${enc(ch)}/conversation`),
  startConversation: (ch) => request("POST", `/api/channels/${enc(ch)}/conversation/start`),
  copilotLogin: () => request("POST", "/api/auth/github-copilot/login"),
  copilotCancel: () => request("POST", "/api/auth/github-copilot/cancel"),
  copilotRefresh: () => request("POST", "/api/auth/github-copilot/refresh"),
  refreshCustomModels: () => request("POST", "/api/model/custom/refresh"),
  copilotLogout: () => request("POST", "/api/auth/github-copilot/logout"),
  copilotCli: (login) => request("POST", "/api/auth/github-copilot/cli", { login }),
};

// ---------------------------------------------------------------- toasts

/**
 * toast(message, kind = "error" | "info" | "attn", {action: {label, onClick}, timeout})
 * Errors stay longer than confirmations; hovering or focusing a toast keeps it up; every toast can be dismissed.
 */
export function toast(message, kind = "error", opts = {}) {
  const root = document.getElementById("toasts");
  if (!root) return;
  const leave = () => {
    clearTimeout(timer);
    el.classList.add("leaving");
    setTimeout(() => el.remove(), 180);
  };
  const el = h(
    `div.toast.${kind}`,
    { role: kind === "error" ? "alert" : "status" },
    icon(kind === "error" ? "warn" : kind === "attn" ? "inbox" : "check", 16),
    h("span.toast-text", null, String(message)),
    opts.action ? h("button.toast-action", { type: "button", on: { click: () => (leave(), opts.action.onClick()) } }, opts.action.label) : null,
    iconButton("close", "Dismiss", leave, "toast-close"),
  );
  const ms = opts.timeout ?? (kind === "error" ? 8000 : opts.action ? 9000 : 4200);
  let timer = setTimeout(leave, ms);
  const hold = () => clearTimeout(timer);
  const resume = () => (timer = setTimeout(leave, 2500));
  el.addEventListener("mouseenter", hold);
  el.addEventListener("mouseleave", resume);
  el.addEventListener("focusin", hold);
  el.addEventListener("focusout", resume);
  while (root.children.length >= 4) root.firstChild.remove();
  root.append(el);
}

/** Run an API call; on failure show a toast and return undefined. */
export async function attempt(fn) {
  try {
    return await fn();
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

// ---------------------------------------------------------------- events

/**
 * Connect the events WebSocket with exponential backoff.
 * onOpen(isReconnect) runs after every successful connect; onEvent(event) for each event.
 */
export function connectEvents({ onEvent, onOpen, onStatus }) {
  let delay = 1000;
  let connectedOnce = false;
  let ws;
  const connect = () => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/api/events?token=${enc(token)}`);
    ws.addEventListener("open", () => {
      delay = 1000;
      onStatus?.(true);
      onOpen?.(connectedOnce);
      connectedOnce = true;
    });
    ws.addEventListener("message", (e) => {
      let ev;
      try {
        ev = JSON.parse(e.data);
      } catch {
        return;
      }
      if (ev && typeof ev.type === "string") onEvent(ev);
    });
    ws.addEventListener("close", () => {
      onStatus?.(false);
      setTimeout(connect, delay + Math.random() * 300);
      delay = Math.min(delay * 2, 15000);
    });
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* closing anyway */
      }
    });
  };
  connect();
}

function policyPath(kind, id) { return kind === "global" ? "/api/tool-policies/global" : `/api/${kind === "peer" ? "peers" : "channels"}/${enc(id)}/tool-policies`; }
