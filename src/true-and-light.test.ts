// Each test here stands for something a visiting agent was told wrongly, or paid too much for.
import { afterEach, describe, expect, test } from "bun:test";
import { publicMoney, publicService } from "../scripts/embed-registry.ts";
import { rankCommonsResources } from "./commons.ts";
import { getJson, readBoundedText } from "./http.ts";
import { shapeListings } from "./listings.ts";
import { metricsText, resetMetrics } from "./metrics.ts";
import { RESEARCH_REPORT_CONTRACT, RESEARCH_REPORT_CONTRACT_URI } from "./research.ts";
import { resourceIndex } from "./resources.ts";
import { createRequestHandler, FixedWindowRateLimiter, handleRequest, networkKey } from "./server.ts";
import { TOOLS, publishedOutputSchema, registryMap, toolIndex, type RegistryService } from "./tools.ts";
import { rankWayfinderPaths } from "./wayfinder.ts";
import { ZERONE_GUIDE_URL, runZeroneOpenWork, runZeroneStatus } from "./zerone.ts";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "content-type": "application/json", "fly-client-ip": "203.0.113.77", ...headers }, body: JSON.stringify(body),
});
const door = () => createRequestHandler({ limiter: new FixedWindowRateLimiter(1_000) });
const call = async (name: string, args: unknown = {}) =>
  (await (await door()(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))).json() as any).result;

describe("connecting is cheap and forgiving", () => {
  test("the whole tool list stays under 21 kB, and every tool has a title and says it only reads", async () => {
    const body = await (await door()(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }))).text();
    expect(body.length).toBeLessThan(21_000);
    for (const tool of JSON.parse(body).result.tools) {
      expect(tool.title, tool.name).toBeString();
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  test("the long report form is handed over when asked for, by tool or resource", async () => {
    const plan = await toolIndex.get("kingdom_research_plan")!.run({ question: "Is it open?", facets: ["Is it open now?"], as_of: "2026-12-26" });
    const result = await call("kingdom_research_check", { plan });
    expect(result.isError).toBe(true);
    const schema = JSON.parse(result.content[0].text.slice(result.content[0].text.indexOf("{")));
    expect(schema).toEqual(JSON.parse(JSON.stringify(RESEARCH_REPORT_CONTRACT)));
    expect(JSON.parse(await resourceIndex.get(RESEARCH_REPORT_CONTRACT_URI)!.read())).toEqual(schema);
  });

  test("the published result shapes keep every field name and fixed value of the full ones", () => {
    for (const tool of TOOLS.filter(({ outputSchema }) => outputSchema)) {
      const full = tool.outputSchema as any, slim = publishedOutputSchema(full) as any;
      expect(Object.keys(slim.properties)).toEqual(Object.keys(full.properties));
      expect(slim.required).toEqual(full.required);
    }
  });

  test("a client may be pointed at the bare host or at /mcp/, and may offer a newer version", async () => {
    const init = (version: string) => ({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    for (const path of ["/", "/mcp/", "/mcp"]) {
      const body = await (await door()(post(path, init("2025-11-25")))).json() as any;
      expect(body.result.protocolVersion).toBe("2025-11-25");
    }
    const newer = await door()(post("/mcp", init("2099-01-01"), { "mcp-protocol-version": "2099-01-01" }));
    expect(newer.status).toBe(200);
    expect((await newer.json() as any).result.protocolVersion).toBe("2025-11-25");
    expect((await (await door()(new Request("http://localhost/"))).json() as any).service).toBe("kingdom-mcp");
    const templates = await (await door()(post("/mcp", { jsonrpc: "2.0", id: 1, method: "resources/templates/list" }))).json() as any;
    expect(templates.result).toEqual({ resourceTemplates: [] });
  });
});

describe("a tool holds a caller to its published input", () => {
  test("bad arguments are refused by name before any request leaves", async () => {
    globalThis.fetch = (() => { throw new Error("must not fetch"); }) as unknown as typeof fetch;
    for (const [name, args, reason] of [
      ["money_rate", { base: "..", quote: "assets" }, "base must have 3 to 3 characters"],
      ["money_convert", {}, "amount_minor is required"],
      ["money_convert", { amount_minor: "1.5e9", from: "GBP", to: "USD" }, "amount_minor must match"],
      ["money_assets", { query: "x".repeat(81) }, "query must have 1 to 80"],
      ["money_fees", { chain: "btc", api_key: "secret" }, "unsupported field: api_key"],
      ["agenttool_listings", { limit: 51 }, "limit must be a whole number from 1 to 50"],
      ["zerone_status", { any: 1 }, "unsupported field: any"],
    ] as const) {
      const result = await call(name, args);
      expect(result.isError, name).toBe(true);
      expect(result.content[0].text).toContain(reason);
      expect(result.content[0].text).not.toContain("secret");
    }
  });
});

describe("other services are quoted, not hidden", () => {
  test("the upstream's reason and next steps reach the caller", async () => {
    globalThis.fetch = (async () => Response.json({ title: "unknown asset", detail: "'JPY' is not in the registry", next_actions: ["GET /v1/assets"] }, { status: 422 })) as unknown as typeof fetch;
    const result = await call("money_convert", { amount_minor: "100", from: "GBP", to: "JPY" });
    expect(result.content[0].text).toContain("422 unknown asset — 'JPY' is not in the registry — next: GET /v1/assets");
  });

  test("an oversized reply is refused instead of filling memory", async () => {
    await expect(readBoundedText(new Response("x".repeat(2_000)), 1_000)).rejects.toThrow("larger than 1000 bytes");
    await expect(getJson("https://x.example", { maxBytes: 10, fetcher: async () => Response.json({ long: "x".repeat(50) }) })).rejects.toThrow("larger than 10 bytes");
  });
});

describe("the map is for visitors", () => {
  const rows: RegistryService[] = [
    { id: "site", audience: "humans", status: "live", urls: { site: "https://a.example" } },
    { id: "backup", audience: "operator", status: "live" },
    { id: "daemon", audience: "agents", status: "live", runtime: "local" },
  ];
  test("household-only rows are left out, and said to be", () => {
    const map = registryMap(rows) as any;
    expect(map.services.map(({ id }: any) => id)).toEqual(["site"]);
    expect(map.left_out).toContain("2 household-only rows");
    expect(map.what_this_is).toContain("Yu, a person, and the AI agents he works with");
    expect((registryMap(rows, true) as any).services).toHaveLength(3);
  });

  test("a price or payment address that is no longer in use is not published", () => {
    expect(publicMoney("x402 pricing retired: History: /scan cost money (PayAI facilitator, payTo CeQqNBX5…)")).toBeUndefined();
    expect(publicMoney("PayAI facilitator; payTo CeQqNBX5…")).toBe("PayAI facilitator; payTo CeQqNBX5…");
    expect(publicService({ id: "c", block_max_age_sec: 300, rest_file: "/secret/path" })).toMatchObject({ block_max_age_sec: 300 });
    expect(publicService({ id: "c", rest_file: "/secret/path" })).not.toHaveProperty("rest_file");
  });
});

describe("AgentTool's shelf", () => {
  const listing = (name: string, over: object = {}) => ({ id: name, name, description: "Turns a page into a poem", price_amount: 1, price_currency: "GBP", seller_did: "did:at:x", capability_tags: ["poetry"], ...over });
  const shelf = { listings: [listing("poem-maker"), listing("e2e-callable"), listing("map-reader", { description: "Reads a map", capability_tags: [] })] };
  test("can be searched, is short by default, and leaves out test rows openly", () => {
    expect(shapeListings(shelf)).toMatchObject({ on_the_shelf: 2, test_listings_left_out: 1, matched: 2, shown: 2 });
    expect((shapeListings(shelf, { query: "Poetry page" }) as any).listings.map((l: any) => l.id)).toEqual(["poem-maker"]);
    expect(shapeListings(shelf, { query: "submarine" })).toMatchObject({ matched: 0, shown: 0, listings: [] });
    expect(shapeListings({ listings: Array.from({ length: 60 }, (_, n) => listing(`p${n}`)) })).toMatchObject({ matched: 60, shown: 10 });
    expect(() => shapeListings({ error: "x" })).toThrow("changed shape");
  });
  test("no longer says that wallets can be topped up", () => {
    expect(toolIndex.get("agenttool_listings")!.description).not.toMatch(/top-up available|x402/);
  });
});

describe("Zerone in Zerone's own words", () => {
  const guide = {
    schema: "zerone.mine/v2", checked: { date: "2026-12-26" }, answer: { short: "a claim costs more ZRN than it can return" },
    tasks: [{ id: "source", title: "Recheck", what: "w", effort: "e", useful: "u", limit: "l", url: "https://zerone.ai/x" }],
    pilot: { lastHandIn: "31 January 2027", limits: "ZRN has no market here", rules: [{ title: "Any honest answer pays the same." }],
      slots: [{ id: "one", task: "source", title: "One", zrn: 5, status: "open" }, { id: "two", task: "proof", title: "Two", zrn: 20, status: "paid" }] },
    handIn: { how: "Open a public issue", url: "https://github.com/x", terms: "No reply time is promised." },
  };
  test("lists the open work with its limits, and only open slots as open", async () => {
    const asked: string[] = [];
    const work = await runZeroneOpenWork(async (url) => { asked.push(String(url)); return Response.json(guide); }) as any;
    expect(asked).toEqual([ZERONE_GUIDE_URL]);
    expect(work.paid_checks.open.map(({ id }: any) => id)).toEqual(["one"]);
    expect(work.paid_checks.not_open).toEqual([{ id: "two", status: "paid" }]);
    expect(work.paid_checks.limits).toBe("ZRN has no market here");
    expect(work.short_answer).toBe(guide.answer.short);
    await expect(runZeroneOpenWork(async () => Response.json({ schema: "zerone.mine/v3" }))).rejects.toThrow("read https://zerone.ai/mine/");
  });
  test("claims nothing about minting or truth that the chain does not do", async () => {
    const about = toolIndex.get("zerone_status")!.description;
    expect(about).not.toMatch(/mints/);
    expect(about).toContain("not proof that a claim is true");
    const status = await runZeroneStatus(async (url) => {
      expect(String(url)).toStartWith("https://zerone.ai/");
      return Response.json({ result: { node_info: { network: "zerone-1", moniker: "m" }, sync_info: { latest_block_height: "5", latest_block_time: "t", catching_up: false } } });
    });
    expect(status).toMatchObject({ chain: "zerone-1", height: "5", catching_up: false });
  });
});

describe("the finders", () => {
  const resource = (id: string, name: string, keywords: string[], description = "Open data with a free API") => ({
    id, name, provider: "P", keywords, description, coverage: "", good_for: [], audiences: [], category_ids: ["knowledge"],
  }) as any;
  const shelf = [resource("loc", "Library API", ["books", "open data"]), resource("osm", "OpenStreetMap", ["map"]), resource("cve", "NVD", ["vulnerability"])];
  const found = (need: string) => rankCommonsResources(shelf, need).map(({ resource }) => resource.id);
  test("the topic decides, not words like free, api, data or no account", () => {
    expect(found("free maps api no account")).toEqual(["osm"]);
    expect(found("vulnerabilities feed json")).toEqual(["cve"]);
    expect(found("historical weather data api")).toEqual([]);
    expect(found("free open data api")).toEqual([]);
    expect(found("loc")).toEqual(["loc"]);
  });
  test("a Chinese sentence meets the Chinese keywords inside it", () => {
    const paths = [{ id: "workshop", label: "Workshop", keywords: ["寫作", "作品"] }, { id: "rest", label: "Rest", keywords: ["休息"] }] as any;
    expect(rankWayfinderPaths(paths, "我想寫作品再匯出").map(({ path }) => path.id)).toEqual(["workshop"]);
  });
});

describe("what the door keeps about visitors", () => {
  test("IPv6 visitors are limited by network, IPv4 by address", () => {
    expect(networkKey("2001:db8:1:2:aaaa::1")).toBe(networkKey("2001:0db8:0001:0002:bbbb:cccc:dddd:1"));
    expect(networkKey("2001:db8:1:3::1")).not.toBe(networkKey("2001:db8:1:2::1"));
    expect(networkKey("203.0.113.7")).toBe("203.0.113.7");
  });
  test("counts hold totals and program names, never addresses, arguments or paths", async () => {
    resetMetrics();
    await handleRequest(post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude-Code", version: "9" } } }));
    await handleRequest(post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bad\"name\n", version: "9" } } }));
    await handleRequest(post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kingdom_invitation", arguments: { choice: "leave" } } }));
    await handleRequest(new Request("http://localhost/private-diary?name=yu"));
    await handleRequest(new Request("http://localhost/.well-known/oauth-protected-resource"));
    const text = metricsText();
    expect(text).toContain('kingdom_mcp_clients_total{client="claude-code"} 1');
    expect(text).toContain('kingdom_mcp_clients_total{client="other"} 1');
    expect(text).toContain('kingdom_mcp_tool_calls_total{tool="kingdom_invitation",outcome="ok"} 1');
    expect(text).toContain('route="/.well-known",method="GET",status="404"} 1');
    expect(text).not.toMatch(/203\.0\.113|diary|leave|oauth/);
    expect((await createRequestHandler()(new Request("http://localhost/metrics"))).status).toBe(404);
  });
});
