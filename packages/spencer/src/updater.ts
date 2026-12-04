/**
 * Update checks and one-click self-update.
 *
 * Every install can check GitHub Releases for a newer version and read the release notes in between. Only the
 * single-file binary on Linux (what install.sh puts in ~/.local/bin) can replace itself: it downloads the release
 * tarball, checks it against the release's SHA256SUMS, makes sure the new binary starts and reports the expected
 * version, and renames it over the running file (the running process keeps the old inode). The daemon then stops
 * cleanly and re-executes itself in place (same PID, same arguments), so systemd, launchd and terminals all keep it.
 * Nix and source installs only get the notice: they update through Nix or git.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isBinary } from "./sea.ts";
import { spencerVersion } from "./version.ts";

export const RELEASES_URL = "https://api.github.com/repos/PJalv/spencer/releases?per_page=30";
const TIMEOUT_MS = 15_000;
const MAX_NOTES = 20_000;
const MAX_DOWNLOAD = 300 * 1024 * 1024;
/** Downloads come over HTTPS (or loopback HTTP, for a local test feed via SPENCER_UPDATE_FEED). */
const SAFE_URL = /^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/)/;

export type InstallKind = "binary" | "nix" | "source";
export type UpdatePhase = "idle" | "checking" | "downloading" | "installing" | "restarting" | "error";

export interface ReleaseNote {
  version: string;
  name: string;
  body: string;
  url: string;
  publishedAt?: string;
}

export interface UpdateStatus {
  current: string;
  install: InstallKind;
  /** Newest published release, once checked. */
  latest?: string;
  available: boolean;
  /** Releases newer than `current`, newest first. */
  notes: ReleaseNote[];
  checkedAt?: number;
  /** This install can replace itself (one-click update). */
  canApply: boolean;
  /** Why it can't, in words for the owner. */
  how?: string;
  phase: UpdatePhase;
  error?: string;
  auto: boolean;
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface UpdaterOptions {
  current?: string;
  fetch?: FetchLike;
  feedUrl?: string;
  /** The file to replace. Default: process.execPath. */
  execPath?: string;
  install?: InstallKind;
  platform?: string;
  arch?: string;
  /** Runs `<file> --version`, resolving stdout. */
  probe?: (file: string) => Promise<string>;
  onChange?: (s: UpdateStatus) => void;
  /** Called after a successful install; restarts the process. */
  restart?: () => void;
  auto?: boolean;
  /** Owner busy: auto-install waits. */
  busy?: () => boolean;
  log?: (m: string) => void;
}

/** [major, minor, patch, prerelease] of "v1.2.3-rc.1+abc", or undefined. */
export function parseVersion(v: string): [number, number, number, string] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ""] : undefined;
}

/** >0 when a is newer than b. Unparseable versions compare as equal (no update offered). */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  if (x[3] === y[3]) return 0;
  if (!x[3]) return 1; // a release beats its prereleases
  if (!y[3]) return -1;
  return x[3] < y[3] ? -1 : 1;
}

export function installKind(): InstallKind {
  if (isBinary()) return "binary";
  try {
    if (fileURLToPath(import.meta.url).startsWith("/nix/store/")) return "nix";
  } catch {
    /* bundled */
  }
  return "source";
}

function defaultProbe(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, ["--version"], { timeout: 30_000, env: { ...process.env, SPENCER_BUILD: "" } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

function untar(tgz: string, member: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("tar", ["-xzf", tgz, "-C", into, member], { timeout: 60_000 }, (err) => (err ? reject(new Error(`could not unpack the update: ${err.message}`)) : resolve()));
  });
}

interface Release {
  tag: string;
  version: string;
  name: string;
  body: string;
  url: string;
  publishedAt?: string;
  assets: Map<string, string>;
}

export class Updater {
  private o: UpdaterOptions;
  private fetch: FetchLike;
  private latestRelease?: Release;
  private s: UpdateStatus;
  private timer?: NodeJS.Timeout;
  private autoTimer?: NodeJS.Timeout;

  constructor(o: UpdaterOptions = {}) {
    this.o = o;
    this.fetch = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const install = o.install ?? installKind();
    const can = this.canApply(install);
    this.s = { current: o.current ?? spencerVersion(), install, available: false, notes: [], canApply: can.ok, phase: "idle", auto: o.auto === true, ...(can.how ? { how: can.how } : {}) };
  }

  status(): UpdateStatus {
    return { ...this.s, notes: [...this.s.notes] };
  }

  private set(patch: Partial<UpdateStatus>): void {
    this.s = { ...this.s, ...patch };
    if (patch.error === undefined && "error" in patch) delete this.s.error;
    this.o.onChange?.(this.status());
  }

  private canApply(install: InstallKind): { ok: boolean; how?: string } {
    if (install === "nix") return { ok: false, how: "Installed with Nix: update with `nix profile upgrade` or your flake input." };
    if (install === "source") return { ok: false, how: "Running from source: update with `git pull && npm ci`." };
    const platform = this.o.platform ?? process.platform;
    const arch = this.o.arch ?? process.arch;
    if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return { ok: false, how: "Prebuilt updates are published for Linux x64 and arm64 only." };
    const file = this.o.execPath ?? process.execPath;
    try {
      accessSync(dirname(file), constants.W_OK);
    } catch {
      return { ok: false, how: `Spencer can't write to ${dirname(file)}. Update with: curl -fsSL https://raw.githubusercontent.com/PJalv/spencer/main/install.sh | sh` };
    }
    return { ok: true };
  }

  /** Checks now, then every `everyMs`. The first check waits `firstMs`. */
  schedule(firstMs = 60_000, everyMs = 24 * 3600_000): void {
    this.stop();
    const tick = () => {
      void this.check().catch(() => {});
      this.timer = setTimeout(tick, everyMs);
      this.timer.unref?.();
    };
    this.timer = setTimeout(tick, firstMs);
    this.timer.unref?.();
  }

  stop(): void {
    clearTimeout(this.timer);
    clearTimeout(this.autoTimer);
  }

  setAuto(on: boolean): UpdateStatus {
    this.set({ auto: on });
    if (on) this.maybeAuto();
    return this.status();
  }

  async check(): Promise<UpdateStatus> {
    if (this.s.phase === "downloading" || this.s.phase === "installing" || this.s.phase === "restarting" || this.s.phase === "checking") return this.status();
    this.set({ phase: "checking" });
    try {
      const res = await this.fetch(this.o.feedUrl ?? process.env.SPENCER_UPDATE_FEED ?? RELEASES_URL, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: "application/vnd.github+json", "User-Agent": "spencer-updater" },
      });
      if (!res.ok) throw new Error(`release check failed: HTTP ${res.status}`);
      const raw = await res.json();
      if (!Array.isArray(raw)) throw new Error("release check failed: unexpected answer");
      const releases: Release[] = [];
      for (const r of raw as Record<string, unknown>[]) {
        if (!r || r.draft === true || r.prerelease === true || typeof r.tag_name !== "string") continue;
        const p = parseVersion(r.tag_name);
        if (!p) continue;
        const assets = new Map<string, string>();
        for (const a of Array.isArray(r.assets) ? (r.assets as Record<string, unknown>[]) : []) {
          if (typeof a?.name === "string" && typeof a.browser_download_url === "string" && SAFE_URL.test(a.browser_download_url)) assets.set(a.name, a.browser_download_url);
        }
        releases.push({
          tag: r.tag_name,
          version: r.tag_name.replace(/^v/, ""),
          name: typeof r.name === "string" && r.name.trim() ? r.name.trim().slice(0, 200) : r.tag_name,
          body: typeof r.body === "string" ? r.body.slice(0, MAX_NOTES) : "",
          url: typeof r.html_url === "string" && /^https:\/\//.test(r.html_url) ? r.html_url : "",
          ...(typeof r.published_at === "string" ? { publishedAt: r.published_at } : {}),
          assets,
        });
      }
      releases.sort((a, b) => compareVersions(b.version, a.version));
      const latest = releases[0];
      this.latestRelease = latest;
      const current = this.s.current;
      const newer = latest ? releases.filter((r) => compareVersions(r.version, current) > 0) : [];
      this.set({
        phase: "idle",
        error: undefined,
        checkedAt: Date.now(),
        available: newer.length > 0,
        notes: newer.map(({ version, name, body, url, publishedAt }) => ({ version, name, body, url, ...(publishedAt ? { publishedAt } : {}) })),
        ...(latest ? { latest: latest.version } : {}),
      });
      this.maybeAuto();
    } catch (e) {
      this.set({ phase: "error", error: (e as Error).message, checkedAt: Date.now() });
    }
    return this.status();
  }

  private maybeAuto(): void {
    if (!this.s.auto || !this.s.available || !this.s.canApply || this.s.phase !== "idle") return;
    clearTimeout(this.autoTimer);
    if (this.o.busy?.()) {
      this.autoTimer = setTimeout(() => this.maybeAuto(), 5 * 60_000);
      this.autoTimer.unref?.();
      return;
    }
    this.o.log?.(`installing Spencer ${this.s.latest} automatically`);
    void this.apply().catch(() => {});
  }

  /** Downloads, verifies and installs the latest release, then restarts. Resolves once installed. */
  async apply(): Promise<UpdateStatus> {
    if (!this.s.canApply) throw Object.assign(new Error(this.s.how ?? "this install can't update itself"), { status: 409 });
    if (this.s.phase === "downloading" || this.s.phase === "installing" || this.s.phase === "restarting") return this.status();
    if (!this.latestRelease || !this.s.available) await this.check();
    const rel = this.latestRelease;
    if (!rel || !this.s.available) throw Object.assign(new Error("Spencer is already up to date"), { status: 409 });
    const arch = this.o.arch ?? process.arch;
    const bin = `spencer-linux-${arch}`;
    const tgz = `${bin}.tar.gz`;
    const file = this.o.execPath ?? process.execPath;
    let tmp: string | undefined;
    try {
      this.set({ phase: "downloading", error: undefined });
      const sumsUrl = rel.assets.get("SHA256SUMS");
      const tgzUrl = rel.assets.get(tgz);
      if (!sumsUrl || !tgzUrl) throw new Error(`release ${rel.tag} has no ${tgz} or SHA256SUMS`);
      const sums = await this.get(sumsUrl, 64 * 1024);
      const want = sums
        .toString("utf8")
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .find((p) => p[1] === tgz || p[1] === `*${tgz}`)?.[0];
      if (!want || !/^[0-9a-f]{64}$/.test(want)) throw new Error(`SHA256SUMS of ${rel.tag} has no entry for ${tgz}`);
      const data = await this.get(tgzUrl, MAX_DOWNLOAD);
      const got = createHash("sha256").update(data).digest("hex");
      if (got !== want) throw new Error(`checksum mismatch for ${tgz} (expected ${want.slice(0, 12)}…, got ${got.slice(0, 12)}…)`);

      this.set({ phase: "installing" });
      // Unpack next to the binary so the final rename stays on one filesystem (atomic).
      tmp = mkdtempSync(join(dirname(file), ".spencer-update-"));
      writeFileSync(join(tmp, tgz), data);
      await untar(join(tmp, tgz), bin, tmp);
      const next = join(tmp, bin);
      chmodSync(next, 0o755);
      const out = await (this.o.probe ?? defaultProbe)(next).catch((e: Error) => {
        throw new Error(`the new binary did not start: ${e.message}`);
      });
      const reported = /spencer\s+(\S+)/.exec(out)?.[1] ?? "";
      if (compareVersions(reported, rel.version) !== 0) throw new Error(`the new binary reports ${reported || "no version"}, expected ${rel.version}`);
      renameSync(next, file);
      this.o.log?.(`installed Spencer ${rel.version} at ${file}`);
      this.set({ phase: this.o.restart ? "restarting" : "idle", available: false, notes: [], current: rel.version });
    } catch (e) {
      this.set({ phase: "error", error: (e as Error).message });
      throw e;
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
    if (this.o.restart) {
      const t = setTimeout(() => this.o.restart!(), 300); // let the API answer first
      t.unref?.();
    }
    return this.status();
  }

  private async get(url: string, max: number): Promise<Buffer> {
    const res = await this.fetch(url, { signal: AbortSignal.timeout(10 * 60_000), headers: { "User-Agent": "spencer-updater" } });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url.split("/").pop()}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > max) throw new Error(`download too large: ${url.split("/").pop()}`);
    return buf;
  }
}
