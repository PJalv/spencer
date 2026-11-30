import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { UserError } from "../channels.ts";
import type { SecretRequest } from "../contracts.ts";

type Result = { status: "saved"; id: string; path: string; expiresAt: number } | { status: "declined" | "cancelled" };
type Decision = { action: "save"; secret: string } | { action: "decline" };
export class SecretStore {
  private dir: string;
  private requests = new Map<string, SecretRequest>();
  private waiting = new Map<string, (result: Result) => void>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private values = new Set<string>();
  private emit: (request: SecretRequest) => void;
  constructor(dataDir: string, emit: (request: SecretRequest) => void) { this.dir = join(dataDir, "secrets", "ephemeral"); this.emit = emit; }
  open() { rmSync(this.dir, { recursive: true, force: true }); mkdirSync(this.dir, { recursive: true, mode: 0o700 }); chmodSync(this.dir, 0o700); }
  stop() { for (const [id] of this.waiting) this.cancel(id); for (const timer of this.timers.values()) clearTimeout(timer); this.timers.clear(); rmSync(this.dir, { recursive: true, force: true }); }
  list() { return [...this.requests.values()].map(r => ({ ...r })); }
  private update(r: SecretRequest) { this.requests.set(r.id, r); this.emit({ ...r }); }
  request(input: { label: string; reason: string; delivery: "file"; ttlMinutes: number }, signal?: AbortSignal): Promise<Result> {
    const r: SecretRequest = { ...input, id: randomUUID(), state: "pending", createdAt: Date.now() };
    return new Promise(resolve => {
      const abort = () => this.cancel(r.id);
      this.waiting.set(r.id, result => { signal?.removeEventListener("abort", abort); resolve(result); });
      this.update(r);
      if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    });
  }
  private cancel(id: string) { const r = this.requests.get(id); if (!r || r.state !== "pending") return; this.update({ ...r, state: "cancelled", decidedAt: Date.now() }); const resolve = this.waiting.get(id); this.waiting.delete(id); resolve?.({ status: "cancelled" }); }
  decide(id: string, input: Decision): SecretRequest {
    const r = this.requests.get(id);
    if (!r) throw new UserError(404, "unknown secret request");
    if (r.state !== "pending") throw new UserError(409, "secret request already decided");
    if (input.action === "save" && !input.secret) throw new UserError(400, "secret is required");
    let result: Result;
    let updated: SecretRequest;
    if (input.action === "save") {
      const path = join(this.dir, id); writeFileSync(path, input.secret, { mode: 0o600, flag: "wx" });
      const expiresAt = Date.now() + r.ttlMinutes * 60_000;
      const timer = setTimeout(() => this.deleteSecret(id), r.ttlMinutes * 60_000); timer.unref(); this.timers.set(id, timer);
      this.values.add(input.secret); updated = { ...r, state: "saved", decidedAt: Date.now(), expiresAt }; result = { status: "saved", id, path, expiresAt };
    } else { updated = { ...r, state: "declined", decidedAt: Date.now() }; result = { status: "declined" }; }
    this.update(updated); const resolve = this.waiting.get(id); this.waiting.delete(id); resolve?.(result); return { ...updated };
  }
  deleteSecret(id: string) { const timer = this.timers.get(id); if (timer) clearTimeout(timer); this.timers.delete(id); if (this.requests.has(id)) rmSync(join(this.dir, id), { force: true }); }
  redact(text: string) { for (const value of this.values) if (value.length >= 4) text = text.split(value).join("[redacted]"); return text; }
}
