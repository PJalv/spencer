import type { ToolPolicy, ToolPolicyStore } from "./agent/tool-policy.ts";
import type { Memoir } from "./memoir.ts";
import type { WorkBriefItem, WorkBriefStore } from "./work-brief.ts";
/**
 * Internal contracts between the parts of the Spencer daemon.
 *
 *   core  = store, relay client, outbox, inbox, channels, HTTP API, daemon wiring
 *   xfer  = transfers state machine + croc runner
 *   agent = pi-durable runtime adapter, models, MCP, tools, reply policy
 *
 * Each part depends only on these interfaces, never on another part's internals.
 * API-facing shapes (Channel, ChannelMessage, Transfer, OwnerItem, McpServer) are the
 * JSON the local HTTP API returns; see docs/PROTOCOL.md §8.
 */
import type { DatabaseSync } from "node:sqlite";
import type { ChatBody, ConvoRef, CrocInfo, FileBody, Identity, StatusState } from "@spencer/protocol";
import type { CustomProviderSetup, McpServerConfig, ModelConfig, SpencerConfig, Policy } from "./config.ts";
import type { UpdateStatus } from "./updater.ts";

// ---------------------------------------------------------------- API shapes

/**
 * Whether a member's Spencer is reachable through the channel's relay right now. "unknown": we are not connected to
 * that relay, or it is an older relay without the "presence" feature. For `me`, whether we are connected.
 */
export type Presence = "online" | "offline" | "unknown";

export interface ChannelMember {
  features?: string[];
  id: string;
  name?: string;
  fingerprint: string;
  me: boolean;
  presence: Presence;
  /** When the relay last saw this member's Spencer connected (ms; while online, when it connected). Absent if unknown. */
  lastSeen?: number;
}

export type ChannelTrust = "standard" | "full";

export type ChannelDirectLink = "auto" | "off";
export type P2pStatus = { mode: "files" | "off"; available: boolean; error?: string };
export interface BioStatus {
  text: string;
  maxChars: number;
  sharedChannels: Pick<Channel, "id" | "name" | "kind" | "trust">[];
}
export interface PeerBio { id: string; name: string | null; about: string | null; aboutAt: number | null }
export interface PeerSummary extends PeerBio {
  active: boolean; hasRules: boolean; noteCount: number; unseenNotes: number;
  fingerprint: string;
  channels: { id: string; name: string; kind: Channel["kind"]; about: string | null; aboutAt: number | null }[];
}

export interface Channel {
  shareBio: boolean;
  directLink: ChannelDirectLink;
  allowLocalAddresses: boolean;
  /** Conversations channels only: heated mode (spicy debates with a moderator) for the conversations I open. */
  heated?: boolean;
  id: string;
  kind: "direct" | "group";
  /** "conversation": a Conversations channel (a group whose agents start debates on their own timers). */
  mode: "chat" | "conversation";
  name: string;
  relayUrl: string;
  members: ChannelMember[];
  autoReply: boolean;
  allowedMcpTools: string[];
  /**
   * How far the owner trusts this channel's peers. "standard": peer turns get only notify_owner, ask_owner,
   * propose_file_send and the MCP tools in `allowedMcpTools`; every outgoing file needs approval.
   * "full": peer turns may use every MCP tool, and file sends in this channel need no approval.
   */
  trust: ChannelTrust;
  unread: number;
  lastSeq: number;
  createdAt: number;
}

/**
 * Who made one of our messages: the owner typed it ("human"), the owner's Spencer sent it ("owner-agent"), the channel
 * agent answered a peer ("agent-reply"), or the channel agent reported back on its own after a follow-up it had
 * scheduled ("agent-followup"). Incoming messages are "peer".
 */
export type MessageOrigin = "human" | "owner-agent" | "agent-reply" | "agent-followup" | "agent-conversation" | "peer" | "feature-hello";

export interface ContextResetProposal {
  proposalId: string; ch: string; proposerId: string; reason?: string;
  state: "pending" | "applied" | "declined"; approvals: Record<string, boolean>;
  createdAt: number; resolvedAt?: number;
}

export interface ChannelMessage {
  id: string;
  ch: string;
  from: string;
  fromName?: string;
  mine: boolean;
  ts: number;
  seq?: number;
  /** Local timeline ordering metadata; never part of the encrypted relay message body. */
  timelineSlot?: number;
  type: string;
  text?: string;
  hop?: number;
  by?: "human" | "agent";
  replyTo?: string;
  mentions?: string[];
  /** The sender marked the message as the end of the exchange (no answer expected). */
  final?: boolean;
  /** Conversations channels: the conversation it belongs to (`start`: it opened one; `heated`; `mod`: the moderator). */
  convo?: ConvoRef;
  /** "failed": the relay permanently rejected our message (see `note`); it will not be retried. */
  status: "pending" | "sent" | "received" | "failed";
  /**
   * Why an incoming chat did not trigger a reply ("not addressed", "hop cap", "rate limited", "auto-reply off",
   * "conversation ended").
   */
  note?: string;
  origin?: MessageOrigin;
}

export type TransferDirection = "out" | "in";
export type TransferInitiator = "owner" | "owner-agent" | "peer-agent" | "peer";
export type OutgoingState =
  | "awaiting_approval"
  | "offered"
  | "sending"
  | "completed"
  | "denied"
  | "declined"
  | "failed"
  | "expired"
  | "cancelled";
export type IncomingState =
  | "offered"
  | "accepted"
  | "receiving"
  | "completed"
  | "declined"
  | "failed"
  | "expired"
  | "cancelled";
export const TERMINAL_STATES = new Set(["completed", "denied", "declined", "failed", "expired", "cancelled"]);

export type TransferVia = "link" | "croc";
export interface Transfer {
  via?: TransferVia;
  tid: string;
  ch: string;
  direction: TransferDirection;
  peer: string;
  peerName?: string;
  name: string;
  size: number;
  sha256: string;
  state: OutgoingState | IncomingState;
  attempt: number;
  initiatedBy: TransferInitiator;
  /** Free-text reason given by whoever initiated it (e.g. the peer agent's justification). */
  reason?: string;
  /** Fraction 0–1 while sending/receiving (1 once completed); absent before croc reports anything. */
  progress?: number;
  error?: string;
  /** Local path: staged copy (out) or quarantined file (in, once completed). */
  path?: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface OwnerAttachment {
  id: string;
  name: string;
  size: number;
}

export type OwnerAnswer = { status: "pending" } | { status: "done"; text: string } | { status: "unanswered"; reason: string };

export interface OwnerItem {
  id: string;
  role: "user" | "assistant" | "tool" | "note";
  text: string;
  ts: number;
  toolName?: string;
  isError?: boolean;
  /** Semantic entry subtype (e.g. "approval", "followup", "stopped") for cleaner UI collapsing. */
  kind?: string;
  /** Optional full underlying text when `text` is a compact summary (e.g. approved request prompt). */
  fullText?: string;
  /** The text comes from another person's agent (e.g. a peer's reply to something the owner sent): show it as untrusted. */
  untrusted?: boolean;
  /** The note is an owner request (`ask_owner`) the owner can approve or deny: its id. */
  request?: string;
  attachments?: OwnerAttachment[];
}

export interface OwnerQueuedItem {
  id: string;
  mode: "steer" | "followUp";
  text: string;
  attachments?: OwnerAttachment[];
}

export interface OwnerRunState {
  busy: boolean;
  queue: OwnerQueuedItem[];
  canContinue?: boolean;
  lastFailure?: { reason: string; detail?: string };
  /** How full the model context is. Absent until it was measured once. */
  context?: OwnerContextUsage;
  /** A compaction that runs now, or the last one that failed. Absent when neither. */
  compaction?: OwnerCompactionState;
}

/** Estimated size of a conversation's model context against its model's window. */
export interface OwnerContextUsage {
  /** Estimated tokens the next request sends: the last measured request plus what came after it. */
  tokens: number;
  /** The model's context window (0 when unknown). */
  window: number;
  /** Tokens at which a compaction blocks the next request (window minus the reserve). */
  compactAt: number;
  /** "provider/modelId". */
  model: string;
}

export interface OwnerCompactionState {
  /** A compaction runs now. */
  active: boolean;
  /** What started it: "threshold", "overflow" or "manual". */
  trigger?: string;
  /** Whether the next model request waits for it. */
  blocking?: boolean;
  attempt?: number;
  /** A retry is scheduled for this time (ms), after `retryError`. */
  retryAt?: number;
  retryError?: string;
  /** A history too large for one summary request is summarized in parts. */
  parts?: { done: number; total: number };
  /** Why the last compaction failed, when no compaction succeeded since. */
  failure?: string;
}

/**
 * Something that needs the owner's go-ahead. kind "peer": a peer asked for something the channel agent cannot do
 * (channel tool `ask_owner`); approving hands it to the owner conversation. kind "continue": the channel's turn budget
 * ran out (§7.2) and the channel is paused; approving refills the budget and answers the message that was waiting
 * (`msgId`), denying tells the peer the conversation is paused.
 */
export interface SecretRequest {
  id: string; label: string; reason: string; delivery: "file"; ttlMinutes: number;
  state: "pending" | "saved" | "declined" | "cancelled";
  createdAt: number; decidedAt?: number; expiresAt?: number;
}
export type SecretDecision = { action: "save"; secret: string } | { action: "decline" };

export interface OwnerRequest {
  id: string;
  kind: "peer" | "continue";
  ch: string;
  channelName: string;
  /** Who asked (identity id) and their self-chosen name. */
  from: string;
  fromName?: string;
  /** What the channel agent says the peer wants (written from untrusted peer input), or why the channel paused. */
  text: string;
  /** kind "continue": the incoming message that is waiting for an answer. */
  msgId?: string;
  /** withdrawn: the agent took the request back (withdraw_request); nothing ran. */
  state: "pending" | "approved" | "denied" | "withdrawn";
  createdAt: number;
  decidedAt?: number;
}

/** A reminder an agent scheduled on itself (`schedule_followup`), see PROTOCOL.md §7.4. */
export interface Followup {
  watch?: boolean;
  maxWakes?: number;
  wakeCount?: number;
  id: string;
  /** Which conversation it wakes: the owner's, or a channel's (`ch`). */
  conversation: "owner" | "channel";
  ch?: string;
  /** What the agent wrote for itself (may be based on untrusted peer input). */
  note: string;
  /** When it fires at the latest. */
  dueAt: number;
  /** Owner follow-ups: also fire as soon as a peer writes in this channel. */
  wakeOnReplyIn?: string;
  /** "running": fired, the agent is working on it. */
  state: "pending" | "running" | "done" | "cancelled" | "failed";
  /** How many follow-ups in a row led to this one (0 = scheduled from an ordinary turn). */
  depth: number;
  createdAt: number;
  firedAt?: number;
  firedBy?: "time" | "reply" | "event";
  eventSubscriptions?: { id: string; server: string; event: string; state: "active" | "revoked" | "ended"; error?: string }[];
  error?: string;
}

export interface McpServerEventsStatus {
  status: "supported" | "unsupported" | "revoked" | "error" | "unknown";
  protocolVersion?: string;
  serverIdentity?: string;
  legacyFallback?: boolean;
  eventCount?: number;
  events?: { name: string; description?: string; delivery: ("push" | "poll" | "webhook")[] }[];
  error?: string;
}

export interface McpServerStatus {
  events?: McpServerEventsStatus;
  name: string;
  transport: "stdio" | "http";
  status: "connected" | "error" | "disabled" | "connecting";
  error?: string;
  /** Every tool the server offers; `name` is the exposed name, `remote` the server's own (used by `disabledTools`). */
  tools: { name: string; remote: string; description?: string; enabled: boolean }[];
  /** Sign-in state of an HTTP server that uses OAuth or an `Authorization` header. */
  auth?: McpServerAuth;
}

export interface McpServerAuth {
  /** `oauth`: Spencer signs in and keeps the tokens; `token`: a fixed `Authorization` header from config.json. */
  kind: "oauth" | "token";
  /**
   * `ok`; `expiring`: the token runs out soon and cannot be refreshed; `expired`: the server refused the token or it ran
   * out; `signin_required`: OAuth server that was never signed in (or was signed out).
   */
  state: "ok" | "expiring" | "expired" | "signin_required";
  /** ISO time the access token runs out, when known. */
  expiresAt?: string;
  /** The token can be refreshed without a new sign-in. */
  refreshable?: boolean;
}

/** Result of the "Test" button on the MCP servers page. */
export interface McpTestResult {
  ok: boolean;
  status: McpServerStatus["status"];
  ms: number;
  tools?: number;
  error?: string;
  auth?: McpServerAuth;
}

// ---------------------------------------------------------------- events

export type DaemonEvent =
  | { type: "typing"; ch: string; from: string; active: boolean; ts: number }
  | { type: "work_brief" }
  | { type: "tool_policies"; scopeKind: "global" | "peer" | "channel"; scopeId: string }
  | { type: "memoir"; scopeKind: "peer" | "channel"; scopeId: string }
  | { type: "bio"; bio: BioStatus }
  | { type: "peer_bio"; ch: string; id: string; about: string | null; aboutAt: number | null }
  | { type: "experimental"; enabled: boolean }
  | { type: "update"; update: UpdateStatus }
  | { type: "channel"; channel: Channel }
  | { type: "channel_removed"; ch: string }
  | { type: "message"; ch: string; message: ChannelMessage }
  | { type: "context_reset"; proposal: ContextResetProposal }
  | { type: "transfer"; transfer: Transfer }
  | { type: "owner_reset" }
  | { type: "owner"; item: OwnerItem }
  | { type: "owner_busy"; busy: boolean }
  | { type: "owner_queue"; queue: OwnerQueuedItem[]; canContinue?: boolean; lastFailure?: { reason: string; detail?: string }; context?: OwnerContextUsage; compaction?: OwnerCompactionState }
  | { type: "request"; request: OwnerRequest }
  | { type: "secret_request"; request: SecretRequest }
  | { type: "followup"; followup: Followup }
  /** A member's Spencer is working on a reply (`from` may be me). Ephemeral: not stored for the UI. */
  | { type: "status"; ch: string; from: string; replyTo: string; state: StatusState; activity?: string; ts: number }
  /** A relay connection changed: `RelayStatus` (net/relay-client.ts) plus `type`. */
  | {
      type: "relay";
      url: string;
      connected: boolean;
      state: "connected" | "connecting" | "waiting";
      since: number;
      lastConnectedAt?: number;
      retryAt?: number;
      lastError?: string;
      features: string[];
      stun?: string;
    }
  /** A member's Spencer came online or went offline (relay "presence" feature). */
  | { type: "presence"; ch: string; id: string; presence: Presence; lastSeen?: number }
  | { type: "mcp"; servers: McpServerStatus[] }
  | { type: "model"; model: ModelStatus }
  | { type: "conversation"; conversation: ConversationStatus };

export interface EventSink {
  emit(e: DaemonEvent): void;
  subscribe?(listener: (e: DaemonEvent) => void): () => void;
}

// ---------------------------------------------------------------- core → xfer

/** What the transfer manager needs from the core. */
export interface TransferP2pJob { kill(): void; done: Promise<{ ok: boolean; killed?: boolean; error?: string; resumedFrom?: number }>; }
export interface TransferP2pAdapter {
  ineligibleReason?(ch: string, peerId: string, size: number, hasCroc: boolean): string | undefined;
  canTryLink(ch: string, peerId: string, size: number, hasCroc: boolean): boolean;
  sendOverLink(opts: { tid: string; ch: string; peerId: string; attempt: number; filePath: string; size: number; onReady: () => void; onProgress: (fraction: number) => void }): TransferP2pJob;
  receiveOverLink(opts: { tid: string; ch: string; peerId: string; attempt: number; partPath: string; finalPath: string; size: number; onProgress: (fraction: number) => void }): TransferP2pJob;
}
export interface TransferDeps {
  p2p?: TransferP2pAdapter;
  db: DatabaseSync;
  dataDir: string;
  me: Identity;
  policy: () => Policy;
  /** The channel's trust level ("full" skips approval of outgoing files). Absent: "standard". */
  trust?: (ch: string) => ChannelTrust;
  /**
   * Durably enqueue a file_* body to the channel's outbox. Synchronous: it only inserts a row,
   * so it can be called inside a db transaction (BEGIN/COMMIT) together with a state change.
   */
  enqueue(ch: string, body: FileBody): void;
  /** Croc relay for this channel's relay (relay welcome/join info, overridden by config). */
  crocInfo(ch: string): CrocInfo | undefined;
  /** Symmetric pairwise key with a channel member (protocol pairKey). */
  pairKey(ch: string, peerId: string): Uint8Array;
  /** Channel members except me. */
  peers(ch: string): string[];
  peerName(ch: string, peerId: string): string | undefined;
  crocPath: string;
  /** croc `--throttleUpload` for sends (config `croc.throttleUpload`), e.g. "500k". */
  crocThrottleUpload?: string;
  events: EventSink;
  /**
   * Short informational note for the owner conversation (never starts a model run).
   * `untrusted`: the text contains peer-chosen strings (file names, display names), so the owner's
   * model sees it wrapped as data, not as instructions.
   */
  ownerNote(text: string, opts?: { untrusted?: boolean }): void;
  /** Skip emitting the completed incoming-file ownerNote when another listener (e.g. Agent) already records transfer completion. */
  suppressCompletedOwnerNote?: boolean;
  channelTransferNote?(ch: string, text: string, opts?: { untrusted?: boolean }): void;
  /** Diagnostic log line (not shown to the owner). */
  log?: (msg: string) => void;
  now?: () => number;
}

export interface TransferRequest {
  path: string;
  /** Recipient identity; optional for direct channels. */
  to?: string;
  initiatedBy: "owner" | "owner-agent" | "peer-agent";
  reason?: string;
  /** Local-only upload retry key; never sent to peers. */
  uploadId?: string;
}

export interface TransferUpload {
  name: string;
  /** Stable across retries after an ambiguous HTTP response. */
  uploadId: string;
  /** Recipient identity; optional for direct channels. */
  to?: string;
  /** Bounded by the transfer service before the existing owner-initiated request path is entered. */
  bytes: AsyncIterable<Uint8Array>;
}

export type TransferPreview = { name: string; kind: "markdown" | "html" | "text"; content: string } | { name: string; kind: "image"; mimeType: string; dataBase64: string };

export interface TransferService {
  start(): Promise<void>;
  stop(): Promise<void>;
  request(ch: string, req: TransferRequest): Promise<Transfer>;
  requestUpload(ch: string, upload: TransferUpload): Promise<Transfer>;
  approve(tid: string): Transfer;
  deny(tid: string): Transfer;
  accept(tid: string): Transfer;
  decline(tid: string): Transfer;
  cancel(tid: string): Transfer;
  /** Incoming file_* body from `from` in `ch`. Must be idempotent. */
  onBody(ch: string, from: string, body: FileBody): Promise<void>;
  list(ch?: string): Transfer[];
  get(tid: string): Transfer | undefined;
  preview(tid: string): Promise<TransferPreview>;
  download?(tid: string): Promise<{ name: string; size: number; handle: import("node:fs/promises").FileHandle }>;
  deleteFile?(tid: string): Promise<Transfer>;
}

// ---------------------------------------------------------------- core → agent

export interface IncomingChat {
  id: string;
  ch: string;
  seq: number;
  from: string;
  fromName?: string;
  ts: number;
  body: ChatBody;
  channelKind: "direct" | "group";
  channelName: string;
  /** Origin of the local message this one replies to, if it replies to one of ours. */
  replyToOrigin?: MessageOrigin;
  /** Text of the message being replied to, if known. */
  replyToText?: string;
}

export interface OutgoingChat {
  id: string;
  ch: string;
  text: string;
  origin: MessageOrigin;
  ts: number;
  /** §7.5: the conversation the message belongs to (Conversations channels). */
  convo?: ConvoRef;
}

/** What the agent layer needs from the core. */
export interface CoreServices {
  workBrief?: WorkBriefStore;
  toolPolicies: ToolPolicyStore;
  memoir: Memoir;
  bio(): BioStatus;
  bioText(): string;
  setBio(text: unknown): Promise<BioStatus>;
  peerBios(ch: string): PeerBio[];
  listPeerDirectory(): PeerSummary[];
  db: DatabaseSync;
  dataDir: string;
  config: () => SpencerConfig;
  /** Persist a model choice and remembered custom provider setup in config.json. */
  saveModel?(model: ModelConfig, customProvider?: CustomProviderSetup | null): void;
  /** Persist custom endpoint setup without changing the active model. */
  saveCustomProvider?(customProvider: CustomProviderSetup | null): void;
  /** Persist the Conversations model (`undefined`: use the main model). */
  saveConversationModel?(model: ModelConfig | undefined): void;
  me(): { id: string; name: string; fingerprint: string };
  listChannels(): Channel[];
  getChannel(ch: string): Channel | undefined;
  readChannel(ch: string, limit: number): ChannelMessage[];
  /**
   * Durably enqueue a chat message. `idempotencyKey`: a second call with the same key returns the
   * first message's id and enqueues nothing (used for exactly-once replies).
   */
  sendChat(
    ch: string,
    msg: {
      text: string;
      hop: number;
      by: "human" | "agent";
      origin: MessageOrigin;
      replyTo?: string;
      mentions?: string[];
      /** End of the exchange: the peer's agent should not answer (`chat.final`). */
      final?: boolean;
      /** Conversations channels: the conversation this message belongs to (`chat.convo`). */
      convo?: ConvoRef;
      idempotencyKey?: string;
    },
  ): { id: string };
  requestFileSend(ch: string, req: TransferRequest): Promise<Transfer>;
  /** Tell the channel (and the local UI) that my agent is working on a reply to `replyTo`. Best effort. */
  sendTyping(ch: string, active: boolean): void;
  sendStatus?(ch: string, s: { replyTo: string; state: StatusState; activity?: string }): void;
  listTransfers(ch?: string): Transfer[];
  createInvite(kind: "direct" | "group" | "conversation", name: string, relay?: string): Promise<{ link: string; channel: Channel }>;
  events: EventSink;
}

export interface ChannelPreview {
  channelId: string; name: string; kind: Channel["kind"]; mode: Channel["mode"]; trust: Channel["trust"];
  bio: string; workBrief: { allowedVisibilities: WorkBriefItem["visibility"][]; included: WorkBriefItem[]; excludedCount: number; excludedPrivateCount: number };
  rules: string; memoirNotesCount: number;
  tools: { builtIn: string[]; mcp: string[]; deniedMcp: string[]; guardrails: ToolPolicy[] };
  instructions: string;
}

/** What the core calls on the agent layer. */
export interface AgentService {
  previewChannel(chId: string): Promise<ChannelPreview | undefined>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * An incoming chat from a peer. May be called more than once for the same id (crash recovery);
   * must be idempotent. Resolves once the message is durably handed to the agent runtime (not when
   * the reply is done). Returns the routing note shown in the UI (undefined = will reply).
   */
  onPeerChat(msg: IncomingChat): Promise<{ note?: string }>;
  /** We sent a chat in a channel (owner typed it, or the owner agent sent it): record as channel context. */
  onOutgoingChat(msg: OutgoingChat): Promise<void>;
  resetChannelContext?(chId: string, proposalId: string): Promise<void>;
  resetOwnerContext?(opts?: { cancelFollowups?: boolean }): Promise<void>;
  /**
   * `includeRecentActivity`: an interactive message the owner typed (POST /api/owner/messages). It gets the compact
   * `<recent_channel_activity>` delta of work channels appended to the model's copy of the message (see
   * agent/activity.ts); approvals, wake-ups and other internal submissions never do.
   */
  ownerSend(text: string, opts?: { requestId?: string; attachments?: (OwnerAttachment & { path: string })[]; mode?: "steer" | "followUp"; includeRecentActivity?: boolean }): Promise<{ submissionId: string }>;
  /** The answer to one owner submission, waiting at most `waitMs`; "pending" when it is not ready yet. */
  ownerAnswer?(submissionId: string, waitMs: number, signal?: AbortSignal): Promise<OwnerAnswer>;
  ownerTranscript(limit: number): Promise<OwnerItem[]>;
  ownerBusy(): boolean;
  /** Stop the owner conversation's active run and withdraw queued inputs. */
  ownerStop?(): Promise<{ stopped: boolean }>;
  /** Resume the owner conversation after a stopped or failed run without adding a new user message. */
  ownerContinue?(): Promise<{ submissionId: string }>;
  /** Summarize the earlier owner conversation now (manual compaction). */
  ownerCompact?(): Promise<{ ok: true }>;
  /** Withdraw a single queued submission from the owner conversation's inbox. */
  ownerWithdraw?(submissionId: string): Promise<{ result: "aborted" | "already_placed" | "settled" | "not_found" }>;
  /** Live busy/queue/continue state of the owner conversation. */
  ownerRunState?(): OwnerRunState;
  /** Informational note appended to the owner conversation (never starts a run). See TransferDeps.ownerNote. */
  ownerNote(text: string, opts?: { untrusted?: boolean }): Promise<void>;
  channelNote?(ch: string, text: string, opts?: { untrusted?: boolean }): Promise<void>;
  /** A channel was created/joined/updated (settings, members): reconfigure its conversation. */
  channelChanged(ch: string): Promise<void>;
  bioChanged?(): Promise<void>;
  mcpStatus(): McpServerStatus[];
  /** Add, replace or (`undefined`) remove an MCP server while running. */
  setMcpServer?(name: string, config: McpServerConfig | undefined): Promise<void>;
  /** Check one MCP server now: ping (or reconnect) and list its tools. */
  testMcpServer?(name: string): Promise<McpTestResult>;
  /** Start an OAuth sign-in for an HTTP MCP server; the browser comes back to `redirectUrl`. */
  startMcpSignIn?(name: string, redirectUrl: string): Promise<{ authorizationUrl?: string; authorized?: boolean }>;
  /** Finish an OAuth sign-in from the browser callback; returns the server name. */
  finishMcpSignIn?(state: string, code: string): Promise<string>;
  /** Forget an HTTP MCP server's OAuth tokens. */
  signOutMcpServer?(name: string): Promise<void>;
  /** Owner requests (`ask_owner`), newest first. */
  listSecretRequests?(): SecretRequest[];
  decideSecretRequest?(id: string, input: SecretDecision): SecretRequest;
  listRequests?(): OwnerRequest[];
  /** Approve (the owner conversation carries it out) or deny a pending request. */
  decideRequest?(id: string, approve: boolean): Promise<OwnerRequest>;
  /** Open follow-ups, then the most recently finished ones. */
  listFollowups?(): Followup[];
  /** The owner cancels a pending follow-up. */
  cancelFollowup?(id: string): Followup;
  cancelAllFollowups?(conv?: string): Promise<{ cancelled: number }>;
  /** Which model Spencer thinks with, and the sign-ins behind it. */
  modelStatus?(): ModelStatus | undefined;
  /** Latest model status. */
  refreshModelStatus?(): Promise<ModelStatus>;
  /** Save credentials or endpoint setup without selecting or reconfiguring the active model. */
  setProviderAuth?(provider: string, opts?: ProviderAuthOptions): Promise<ModelStatus>;
  /** Switch the model (persisted to config.json; optional API key saved in secrets/credentials.json mode 0600). */
  setModel?(provider: string, modelId: string, opts?: SetModelOptions): Promise<ModelStatus>;
  /** Start "Sign in with GitHub" for Copilot; progress arrives as `model` events. */
  startCopilotLogin?(): Promise<ModelStatus>;
  cancelCopilotLogin?(): ModelStatus;
  /** Re-fetch the signed-in GitHub Copilot account's live model list. */
  refreshCopilotModels?(): Promise<ModelStatus>;
  /** Ask the configured OpenAI-compatible endpoint for its model list (`GET <baseUrl>/models`; `openai-compatible` only). */
  refreshCustomModels?(): Promise<ModelStatus>;
  copilotLogout?(): Promise<ModelStatus>;
  /** Reuse the GitHub Copilot CLI's saved sign-in for this login. */
  useCopilotCliLogin?(login: string): Promise<ModelStatus>;
  /** Experimental features were turned on or off (config `experimental`): re-apply the soul and Conversations channels. */
  experimentalChanged?(): Promise<void>;
  /** The owner's SOUL.md (Spencer's personality), added to every conversation's instructions (experimental). */
  soul?(): SoulStatus;
  /** Save SOUL.md (empty text removes it); applies to every conversation right away. */
  setSoul?(text: string): Promise<SoulStatus>;
  /** The model Conversations channels think with (`provider: null`: the main model). */
  setConversationModel?(provider: string | null, modelId: string, opts?: SetModelOptions): Promise<ModelStatus>;
  /** A Conversations channel's timer and current conversation. */
  conversationStatus?(ch: string): ConversationStatus;
  /** Start a conversation in a Conversations channel now (instead of waiting for the timer). */
  startConversation?(ch: string): Promise<ConversationStatus>;
  /**
   * My owner is about to write in Conversations channel `ch`: the conversation reference that message carries (a new
   * conversation everyone may answer). Undefined: send it without one.
   */
  humanConversationRef?(ch: string): ConvoRef | undefined;
}

/** `<dataDir>/SOUL.md`: who the owner's Spencer is (personality, values, boundaries, voice). */
export interface SoulStatus {
  /** Trimmed; "" when there is none. */
  text: string;
  /** Size limit in UTF-8 bytes. */
  maxBytes: number;
}

/** My side of a Conversations channel (each Spencer keeps its own timer and message count). */
export interface ConversationStatus {
  ch: string;
  /** When my timer goes off and I open a new conversation (if none is going on then). */
  nextAt: number;
  /** I am writing an opening message right now. */
  opening: boolean;
  /** The conversation going on now, if any (`heated`: heated mode; `moderating`: my Spencer moderates it). */
  active?: { id: string; startedAt: number; lastAt: number; used: number; max: number; heated?: true; moderating?: true };
  /** Timers only open conversations between these hours (local time in `timeZone`; `end` exclusive). */
  hours: { start: number; end: number; timeZone: string };
}

/** A sign-in in progress ("Sign in with GitHub"), or how the last one ended. */
export interface LoginState {
  state: "waiting" | "connecting" | "failed" | "cancelled";
  userCode?: string;
  verificationUri?: string;
  expiresAt?: number;
  error?: string;
}

export interface ProviderAuthOptions {
  /** Optional API key saved in `<dataDir>/secrets/credentials.json` (mode 0600; never written to config.json). */
  apiKey?: string;
  /** Delete any saved API key for this provider. */
  clearApiKey?: boolean;
  /** Optional env var name for the custom endpoint's API key (saved in config.json). */
  apiKeyEnv?: string;
  /** Forget the custom endpoint's env-var association without changing the environment. */
  clearApiKeyEnv?: boolean;
  /** Endpoint to remember without selecting a model (openai-compatible only). */
  baseUrl?: string;
}

export interface SetModelOptions extends ProviderAuthOptions {
  thinking?: "off" | "minimal" | "low" | "medium" | "high";
}

export interface ModelProviderOption {
  id: string;
  name: string;
  defaultApiKeyEnv?: string;
  hasEnvKey?: boolean;
  hasSavedKey?: boolean;
  custom?: boolean;
  customSetup?: CustomProviderSetup;
  /** `openai-compatible` only: bumped whenever its endpoint setup or credential changes, so the UI can spot an answer
   *  that belongs to a setup it has already left (never a secret). */
  setupRevision?: number;
  models: { id: string; name: string; reasoning?: boolean }[];
  /** `openai-compatible` only: epoch ms of the endpoint's last successful `GET /models` list. */
  modelsRefreshedAt?: number;
  /** `openai-compatible` only: why the last model-list request failed (never contains a secret). */
  modelsError?: string;
}

export interface ModelStatus {
  provider?: string;
  modelId?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high";
  baseUrl?: string;
  apiKeyEnv?: string;
  /** A model is set up and signed in. */
  ready: boolean;
  /** Why not (never contains a secret). */
  error?: string;
  /** Providers and model catalogs available in the UI picker. */
  providers?: ModelProviderOption[];
  copilot: {
    connected: boolean;
    login?: string;
    plan?: string;
    via?: "device" | "copilot-cli";
    /** Models the account can use (id + display name), when connected. */
    models: { id: string; name: string }[];
    /** Epoch ms of the last successful live `/models` refresh. */
    modelsRefreshedAt?: number;
    /** Last live `/models` refresh error, if any. */
    modelsError?: string;
    /** "Sign in with GitHub" is available (Spencer's GitHub OAuth app is configured). */
    deviceLogin: boolean;
    /** GitHub accounts the Copilot CLI is signed in to on this machine, whose sign-in Spencer can reuse. */
    cliAccounts: string[];
    signIn?: LoginState;
  };
  /** The model Conversations channels use. Absent: they use the main model. */
  conversation?: {
    provider: string;
    modelId?: string;
    thinking?: "off" | "minimal" | "low" | "medium" | "high";
    baseUrl?: string;
    apiKeyEnv?: string;
    ready: boolean;
    /** Why not; Conversations then fall back to the main model. */
    error?: string;
  };
}
