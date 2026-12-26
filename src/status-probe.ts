import { stat } from "node:fs/promises";
import { UA, type Fetcher } from "./http.ts";

const PROBE_TIMEOUT = 6_000;
const MAX_JSON_BYTES = 256 * 1024;

/** Opt-in registry contract; absent fields retain the status-code-only check. */
export interface ProbeContract {
  /** Exact media type, case-insensitive, without parameters (e.g. application/json). */
  expect_type?: string;
  /** One minimal assertion: an own-property dotted path must hold a non-empty array. */
  expect_json?: { non_empty_array: string };
  /** Literal path on THIS probe host; only stat it, never read or publish its contents/path. */
  rest_file?: string;
  /** CometBFT result.sync_info (or sync_info) latest_block_time age, in seconds. */
  block_max_age_sec?: number;
}

export interface ProbeService extends ProbeContract {
  id: string;
  status: string;
  urls?: { site?: string; api?: string; health?: string };
  expect?: number | number[];
}

export interface StatusProbe {
  id: string;
  expected: string;
  observed: "up" | "down" | "partly up" | "resting" | "not checked";
  /** What was asked. Absent when nothing was fetched. */
  url?: string;
  code?: number;
  ms: number;
  error?: string;
  note?: string;
}

/** Declared off by the registry. They are reported as declared and never contacted. */
export const DECLARED_OFF = new Set(["resting", "dormant", "suspended", "retired"]);

/** Rest wins before any HTTP/body check; no inferred rest from missing models or stale blocks. */
export async function restFilePresent(path: string | undefined): Promise<boolean> {
  if (path === undefined) return false;
  if (typeof path !== "string" || path.length === 0) throw new Error("invalid rest_file");
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error("not a regular file");
    return true;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    // Do not expose an operator path or OS error through the public MCP response.
    throw new Error("cannot check rest_file");
  }
}

async function readProbeJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_JSON_BYTES) throw new Error("JSON response exceeds 256 KiB");
  if (!response.body) throw new Error("invalid JSON response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_JSON_BYTES) throw new Error("JSON response exceeds 256 KiB");
      try { text += decoder.decode(value, { stream: true }); }
      catch { throw new Error("invalid JSON response"); }
    }
    try { return JSON.parse(text + decoder.decode()); }
    catch { throw new Error("invalid JSON response"); }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function ownPath(body: unknown, path: string): unknown {
  let value = body;
  for (const key of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function blockTimestamp(time: unknown): number {
  // CometBFT uses RFC3339Nano. Date.parse alone also accepts ambiguous local dates
  // and silently normalizes impossible calendar days; neither is a fresh block.
  if (typeof time !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(time)) return Number.NaN;
  const day = time.slice(0, 10);
  if (new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return Number.NaN;
  return Date.parse(time);
}

/** Called only after an accepted HTTP status. Reads at most one bounded JSON body. */
export async function probeResponseError(response: Response, contract: ProbeContract, now = Date.now): Promise<string | undefined> {
  const { expect_type: type, expect_json: json, block_max_age_sec: maxAge } = contract;
  if (type !== undefined) {
    if (typeof type !== "string" || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(type)) return "invalid expect_type";
    const actual = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (actual !== type.toLowerCase()) return "unexpected content-type";
  }
  if (json !== undefined && (!json || typeof json !== "object" || Array.isArray(json) ||
      Object.keys(json).length !== 1 || typeof json.non_empty_array !== "string" ||
      !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i.test(json.non_empty_array))) return "invalid expect_json";
  if (maxAge !== undefined && (typeof maxAge !== "number" || !Number.isFinite(maxAge) || maxAge <= 0)) return "invalid block_max_age_sec";

  const jsonType = type?.toLowerCase();
  if (json === undefined && maxAge === undefined && jsonType !== "application/json" && !jsonType?.endsWith("+json")) return;
  const body = await readProbeJson(response);
  if (json !== undefined) {
    const value = ownPath(body, json.non_empty_array);
    if (!Array.isArray(value) || value.length === 0) return "expected non-empty JSON array";
  }
  if (maxAge !== undefined) {
    const sync = ownPath(body, "result.sync_info") ?? ownPath(body, "sync_info");
    const time = ownPath(sync, "latest_block_time");
    const timestamp = blockTimestamp(time);
    if (!Number.isFinite(timestamp)) return "chain: invalid latest_block_time";
    const age = (now() - timestamp) / 1_000;
    if (age < 0) return "chain: latest_block_time is in the future";
    if (age > maxAge) return "chain HALTED: latest block exceeds block_max_age_sec";
    // MCP has no auth-walled state: catching up is not healthy, nor is it rest.
    if (ownPath(sync, "catching_up") === true) return "chain catching up";
  }
}

export async function probeStatus(service: ProbeService, fetcher: Fetcher = fetch, now = Date.now): Promise<StatusProbe> {
  const base = { id: service.id, expected: service.status };
  const t0 = now();
  let response: Response | undefined;
  try {
    if (await restFilePresent(service.rest_file)) return { ...base, observed: "resting", ms: now() - t0 };
    const url = service.urls?.health ?? service.urls?.api ?? service.urls?.site;
    if (!url) throw new Error("no URL in registry");
    const expected = Array.isArray(service.expect) ? service.expect : service.expect ? [service.expect] : [];
    const optedIn = service.expect_type !== undefined || service.expect_json !== undefined ||
      service.rest_file !== undefined || service.block_max_age_sec !== undefined;
    response = await fetcher(url, {
      // Never let a new assertion follow a redirect to an undeclared target.
      // Unconfigured rows retain their historical redirect policy.
      redirect: optedIn ? "error" : "follow", signal: AbortSignal.timeout(PROBE_TIMEOUT), headers: { "user-agent": UA },
    });
    const up = response.status < 400 || expected.includes(response.status);
    const error = up ? await probeResponseError(response, service, now) : undefined;
    return {
      ...base, observed: up && !error ? "up" : "down", code: response.status, ms: now() - t0,
      ...(error ? { error } : {}),
    };
  } catch (error) {
    return {
      ...base, observed: "down", ...(response ? { code: response.status } : {}), ms: now() - t0,
      error: String((error as Error).message).slice(0, 60),
    };
  } finally {
    await response?.body?.cancel().catch(() => {});
  }
}

/**
 * One row of the public status. A row declared off is not contacted. When a live
 * row's health address fails but its own site answers, that is said as it is.
 */
export async function checkService(service: ProbeService, fetcher: Fetcher = fetch, now = Date.now): Promise<StatusProbe> {
  if (DECLARED_OFF.has(service.status)) {
    return { id: service.id, expected: service.status, observed: "not checked", ms: 0, note: `the registry lists it as ${service.status}` };
  }
  const url = service.urls?.health ?? service.urls?.api ?? service.urls?.site;
  const result = { ...await probeStatus(service, fetcher, now), ...(url ? { url } : {}) };
  const site = service.urls?.site;
  if (result.observed === "up" && (result.code ?? 0) >= 400) {
    return { ...result, note: `${result.code} is the answer this address is expected to give without a sign-in or a path` };
  }
  if (result.observed !== "down" || !site || site === url || service.block_max_age_sec !== undefined) return result;
  const front = await probeStatus({ id: service.id, status: service.status, urls: { site } }, fetcher, now);
  if (front.observed !== "up") return result;
  return { ...result, observed: "partly up", note: `${site} answers; its health address does not` };
}

/** Shares one round of checks between callers, so a busy visitor cannot multiply requests to other services. */
export function sharedStatus(
  check: () => Promise<StatusProbe[]>,
  ttlMs = 45_000,
  now = Date.now,
): () => Promise<{ checked_at: string; results: StatusProbe[] }> {
  let started = -Infinity;
  let round: Promise<{ checked_at: string; results: StatusProbe[] }> | undefined;
  return () => {
    if (!round || now() - started >= ttlMs) {
      started = now();
      const checked_at = new Date(started).toISOString();
      const mine = check().then((results) => ({ checked_at, results }));
      round = mine;
      mine.catch(() => { if (round === mine) round = undefined; });
    }
    return round;
  };
}

export function statusSummary(results: StatusProbe[]): string {
  const count = (observed: StatusProbe["observed"]) => results.filter((r) => r.observed === observed).length;
  const [up, partly, resting, off] = [count("up"), count("partly up"), count("resting"), count("not checked")];
  const active = results.length - resting - off;
  const down = results.filter((r) => r.observed === "down" && r.expected === "live");
  const parts = [
    ...(active ? [`${up}/${active} up`] : []),
    ...(partly ? [`${partly} partly up (${results.filter((r) => r.observed === "partly up").map((r) => r.id).join(", ")})`] : []),
    ...(resting ? [`${resting} resting`] : []),
    ...(off ? [`${off} declared off, not checked`] : []),
  ];
  return `${parts.join(", ")}${down.length ? ` — ⚠ ${down.map((d) => d.id).join(", ")} DOWN` : partly ? "" : " — all quiet"}`;
}
