/**
 * Anonymous counts, so the household can tell whether anyone uses this door.
 * Counted: route, method, status, known tool name, outcome, and which well-known
 * program connected. Never counted: addresses, arguments, results, or other names.
 */
const counts = new Map<string, number>();

/** Programs worth telling apart. Any other name counts as "other", since a free-text name can be a person's. */
const PROGRAMS = ["claude-code", "claude-ai", "codex", "gemini", "antigravity", "hermes", "opencode", "openclaw", "cursor", "windsurf",
  "visual studio code", "vscode", "zed", "cline", "goose", "continue", "chatgpt", "openai", "ollama", "inspector", "kingdom-hub-live-check"];

const ROUTES = new Set(["/", "/mcp", "/health", "/llms.txt", "/robots.txt"]);

export function routeLabel(pathname: string): string {
  if (pathname === "/mcp/") return "/mcp";
  if (ROUTES.has(pathname)) return pathname;
  return pathname.startsWith("/.well-known/") ? "/.well-known" : "other";
}

export function clientLabel(name: unknown): string {
  const given = typeof name === "string" ? name.toLowerCase() : "";
  return PROGRAMS.find((program) => given === program || given.startsWith(`${program}-`) || given.startsWith(`${program} `) || given === `mcp-${program}`)?.replaceAll(" ", "-") ?? "other";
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
}
