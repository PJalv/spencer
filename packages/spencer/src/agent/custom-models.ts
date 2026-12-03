/**
 * Model discovery for the custom OpenAI-compatible provider: one `GET <baseUrl>/models` read.
 *
 * The endpoint's API base path is kept as the owner typed it: a base URL ending in `/v1` asks `/v1/models`, never
 * `/v1/v1/models`, and a trailing slash is ignored. This is the only request discovery ever makes — Spencer never
 * probes a model with an inference call, because an advertised model is no promise that the account may use it or
 * that it can chat.
 *
 * Failures are short, human messages for the Model page. The endpoint's response body is never copied into them: some
 * servers echo request headers (including `Authorization`) in their errors, and the saved key must never reach the
 * browser. Servers without a model list keep working exactly as before: the owner types the model ID.
 */
import { rememberableCustomProviderSetup } from "../config.ts";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_MODELS = 1000;
/** A model list is small; anything past this is refused unread, so a broken endpoint cannot exhaust memory. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export type CustomModelsErrorCode = "url" | "network" | "timeout" | "status" | "shape";

export class CustomModelsError extends Error {
  readonly code: CustomModelsErrorCode;
  constructor(code: CustomModelsErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface DiscoveredCustomModel {
  id: string;
  name: string;
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** The endpoint URL discovery may call: ordinary HTTP(S), no user info, query string, or fragment. */
export function safeCustomEndpoint(baseUrl: string): string | undefined {
  if (typeof baseUrl !== "string") return undefined;
  return rememberableCustomProviderSetup({ baseUrl, authMode: "keyless", ready: true })?.baseUrl;
}

/** `<baseUrl>/models`, with the API base path (such as `/v1`) kept intact. */
export function customModelsUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, "")}/models`;
}

/**
 * An OpenAI `/models` body (`{data: [{id, name?}]}`), or the `{models: [...]}` shape some local servers send.
 * Undefined when the body is something else, so the caller can fall back to a typed model ID.
 */
export function parseCustomModelList(body: unknown): DiscoveredCustomModel[] | undefined {
  const root = rec(body);
  const rows = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : undefined;
  if (!rows) return undefined;
  const seen = new Set<string>();
  const models: DiscoveredCustomModel[] = [];
  for (const raw of rows) {
    const m = rec(raw);
    if (!m) continue;
    // OpenAI-compatible servers use `id`; Ollama-style lists use `model`, and minimal ones only `name`.
    const id = [m.id, m.model, m.name].find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof m.name === "string" ? m.name.trim() : "";
    models.push({ id, name: label && label !== id ? label : id });
    if (models.length >= MAX_MODELS) break;
  }
  return models.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface CustomModelTarget {
  baseUrl: string;
  /** Absent for a keyless endpoint: then no `Authorization` header is sent at all. */
  apiKey?: string;
}

export interface FetchCustomModelsOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Asks the endpoint for its model list. Never sends an inference request, and never throws an HTTP status message. */
export async function fetchCustomProviderModels(
  target: CustomModelTarget,
  opts: FetchCustomModelsOptions = {},
): Promise<DiscoveredCustomModel[]> {
  const baseUrl = safeCustomEndpoint(target.baseUrl);
  if (!baseUrl) {
    throw new CustomModelsError("url", "the endpoint URL must be an ordinary http(s) URL without user info, query strings, or fragments");
  }
  const url = customModelsUrl(baseUrl);
  const host = new URL(url).host;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    // redirect: "manual" — a redirect would leave the endpoint the owner saved, and its target is never validated
    // (query strings, userinfo, another host), so a redirect is reported as "no model list" instead of followed.
    res = await fetch(url, { method: "GET", headers, signal, redirect: "manual" });
  } catch (e) {
    if (opts.signal?.aborted) throw new CustomModelsError("network", `listing models at ${host} was cancelled`);
    if (timeout.aborted || (e as { name?: unknown })?.name === "TimeoutError") {
      throw new CustomModelsError("timeout", `${host} did not list its models in time`);
    }
    throw new CustomModelsError("network", `could not reach ${host} to list its models`);
  }
  const text = await readBoundedBody(res, host);
  if (res.status >= 300 && res.status < 400) {
    throw new CustomModelsError("status", `${host} redirects its model list elsewhere (HTTP ${res.status}); type the model ID instead`);
  }
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    throw new CustomModelsError("status", `${host} does not list its models (HTTP ${res.status}); type the model ID instead`);
  }
  if (!res.ok) throw new CustomModelsError("status", `${host} could not list its models (HTTP ${res.status})`);
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  const models = parseCustomModelList(body);
  if (!models) throw new CustomModelsError("shape", `${host} answered something other than a model list; type the model ID instead`);
  return dropEchoedCredential(models, target.apiKey, host);
}

/** Reads at most MAX_BODY_BYTES of the answer; a larger body is a discovery failure, not something to buffer. */
async function readBoundedBody(res: Response, host: string): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new CustomModelsError("shape", `${host} answered with far more than a model list; type the model ID instead`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * A server that echoes the request (or part of it) back as model IDs would carry the API key into the browser with a
 * perfectly successful `200`. Anything containing the key we sent is dropped, and a list that was only such echoes is
 * treated as no model list at all.
 */
function dropEchoedCredential(models: DiscoveredCustomModel[], apiKey: string | undefined, host: string): DiscoveredCustomModel[] {
  if (!apiKey) return models;
  const safe = models.filter((m) => !m.id.includes(apiKey) && !m.name.includes(apiKey));
  if (safe.length === models.length) return models;
  if (safe.length === 0) throw new CustomModelsError("shape", `${host} answered something other than a model list; type the model ID instead`);
  return safe;
}
