/**
 * Anonymous counts, so the household can tell whether anyone uses this door.
 * Counted: route, MCP method, known tool name, outcome, and the client program's
 * own name. Never kept: addresses, arguments, results, or who anyone is.
 */
const MAX_CLIENT_NAMES = 40;
const counts = new Map<string, number>();
const clients = new Set<string>();

const ROUTES = new Set(["/", "/mcp", "/health", "/llms.txt", "/robots.txt"]);

export function routeLabel(pathname: string): string {
  if (pathname === "/mcp/") return "/mcp";
  if (ROUTES.has(pathname)) return pathname;
  return pathname.startsWith("/.well-known/") ? "/.well-known" : "other";
}

/** A program name such as "claude-code"; anything unusual or beyond the cap becomes "other". */
export function clientLabel(name: unknown): string {
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9 ._/-]{0,39}$/i.test(name)) return "other";
  const label = name.toLowerCase();
  if (!clients.has(label)) {
    if (clients.size >= MAX_CLIENT_NAMES) return "other";
    clients.add(label);
  }
  return label;
}

export function count(metric: string, labels: Record<string, string>): void {
  const key = `kingdom_mcp_${metric}{${Object.entries(labels).map(([name, value]) => `${name}="${value}"`).join(",")}}`;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

export function metricsText(): string {
  return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `${key} ${value}\n`).join("");
}

export function resetMetrics(): void {
  counts.clear();
  clients.clear();
}
