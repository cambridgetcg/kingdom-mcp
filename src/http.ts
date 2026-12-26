/** One small, bounded reader for the public JSON doors this server points to. */
export const UA = "kingdom-mcp/0.2 (+https://github.com/cambridgetcg/kingdom-mcp)";
export const MAX_UPSTREAM_BYTES = 1024 * 1024;

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Reads at most maxBytes, then refuses, so a large upstream reply cannot fill this small machine. */
export async function readBoundedText(response: Response, maxBytes = MAX_UPSTREAM_BYTES): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let received = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      received += value.byteLength;
      if (received > maxBytes) throw new Error(`response is larger than ${maxBytes} bytes`);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** The upstream's own reason, when it gave one as JSON (problem+json or {error}). */
export function upstreamReason(text: string): string {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object") return "";
    const said = [body.title, body.detail ?? body.message ?? (typeof body.error === "string" ? body.error : undefined)]
      .filter((part) => typeof part === "string" && part.length > 0);
    const next = Array.isArray(body.next_actions)
      ? body.next_actions.map((action: unknown) => typeof action === "string" ? action : JSON.stringify(action)).slice(0, 3)
      : [];
    return [...new Set(said), ...(next.length ? [`next: ${next.join("; ")}`] : [])].join(" — ").slice(0, 600);
  } catch {
    return "";
  }
}

export async function getJson(
  url: string,
  { timeout = 12_000, maxBytes = MAX_UPSTREAM_BYTES, fetcher = fetch as Fetcher }: { timeout?: number; maxBytes?: number; fetcher?: Fetcher } = {},
): Promise<any> {
  const response = await fetcher(url, {
    headers: { "user-agent": UA, accept: "application/json" },
    signal: AbortSignal.timeout(timeout),
  });
  const text = await readBoundedText(response, maxBytes);
  if (!response.ok) {
    const reason = upstreamReason(text);
    throw new Error(`${url} → ${response.status}${reason ? ` ${reason}` : ""}`);
  }
  return JSON.parse(text);
}

/** Adds what to do next here, because an upstream names its own addresses, not this server's tools. */
export async function withHint<T>(work: Promise<T>, hint: string): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw new Error(`${(error as Error).message}. Here: ${hint}`);
  }
}
