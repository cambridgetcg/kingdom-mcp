// Each test here stands for something a visiting agent was told wrongly, or paid too much for.
import { afterEach, describe, expect, test } from "bun:test";
import { publicMoney, publicService } from "../scripts/embed-registry.ts";
import { rankCommonsResources } from "./commons.ts";
import { MAX_UPSTREAM_BYTES, getJson, readBoundedText } from "./http.ts";
import { runInvitation } from "./invitation.ts";
import { shapeListings } from "./listings.ts";
import { metricsText, resetMetrics } from "./metrics.ts";
import { RESEARCH_REPORT_CONTRACT, RESEARCH_REPORT_CONTRACT_URI } from "./research.ts";
import { resourceIndex } from "./resources.ts";
import { createRequestHandler, FixedWindowRateLimiter, handleRequest, networkKey, VERSION } from "./server.ts";
import LISTING from "../server.json";
import { TOOLS, publishedOutputSchema, registryMap, runFomoScan, toolIndex, type RegistryService } from "./tools.ts";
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

  test("the handoff shape that KINGDOM-OS checks at each hub release stays published", async () => {
    const body = await (await door()(post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }))).json() as any;
    const handoff = body.result.tools.find(({ name }: any) => name === "kingdom_commons").outputSchema.properties.matches.items.properties.agent_handoff;
    expect(handoff.properties.mode.enum).toEqual(["api", "bulk", "docs", "human", "local"]);
    expect(handoff.required).toEqual(["mode", "url", "instruction"]);
  });

  test("a client that shows only text still gets the whole research plan to pass on", async () => {
    const result = await call("kingdom_research_plan", { question: "Is it open?", facets: ["Is it open now?"], as_of: "2026-12-26" });
    expect(result.content).toHaveLength(2);
    const plan = JSON.parse(result.content[1].text);
    expect(plan).toEqual(result.structuredContent);
    expect((await call("kingdom_research_check", { plan })).content[0].text).toContain("report is missing");
  });

  test("a browser may ask permission at every address the door answers", async () => {
    for (const path of ["/", "/mcp/", "/mcp"]) {
      const response = await door()(new Request(`http://localhost${path}`, { method: "OPTIONS", headers: { origin: "https://thekingdom.dev" } }));
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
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
      ["agenttool_listings", { limit: 201 }, "limit must be a whole number from 1 to 200"],
      ["kingdom_registry", { include_operator: true }, "unsupported field: include_operator"],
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

  test("a scan in which no rule fired is not passed on as a clean bill", async () => {
    const scan = (marks: object[]) => runFomoScan({ text: "x" }, (async () => Response.json({ score: 0, verdict: "CLEAN", rulesFired: 0, rhetoric: { marks } })) as unknown as typeof fetch) as any;
    const pressed = await scan([{ match: "Today only" }, { match: "Today only" }]);
    expect(Object.keys(pressed)[0]).toBe("plain_reading");
    expect(pressed.plain_reading).toContain('presses the reader: "Today only". CLEAN below means only');
    expect(pressed.verdict).toBe("CLEAN"); // the scanner's own words stay as they are
    expect((await scan([])).plain_reading).toContain("misses shaming");
  });

  test("a money error says which tool here can help", async () => {
    globalThis.fetch = (async () => Response.json({ title: "unknown asset" }, { status: 422 })) as unknown as typeof fetch;
    expect((await call("money_convert", { amount_minor: "1", from: "GBP", to: "JPY" })).content[0].text).toContain("money_rate gives the rate for any other currency");
    expect((await call("money_rate", { base: "GBP", quote: "NGN" })).content[0].text).toContain("about 30 currencies");
  });

  test("the invitation and the scanner refuse an oversized reply too", async () => {
    const huge = (async () => new Response(`{"x":"${"y".repeat(MAX_UPSTREAM_BYTES)}"}`, { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    globalThis.fetch = huge;
    expect((await call("fomo_scan", { text: "hello" })).content[0].text).toContain("larger than");
    const full = await runInvitation({ choice: "look_only", detail: "full" }, huge) as any;
    expect(full.sources.every(({ ok, error }: any) => !ok && error.includes("larger than"))).toBe(true);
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
  });

  test("a price or payment address that is no longer in use is not published", () => {
    expect(publicMoney("x402 pricing retired: History: /scan cost money (PayAI facilitator, payTo CeQqNBX5…)")).toBeUndefined();
    expect(publicMoney("PayAI facilitator; payTo CeQqNBX5…")).toBe("PayAI facilitator; payTo CeQqNBX5…");
    expect(publicService({ id: "c", block_max_age_sec: 300, rest_file: "/secret/path" })).toMatchObject({ block_max_age_sec: 300 });
    expect(publicService({ id: "c", rest_file: "/secret/path" })).not.toHaveProperty("rest_file");
    expect(publicService({ id: "c", expect_type: "application/json", expect_json: { non_empty_array: "a" } }))
      .toMatchObject({ expect_type: "application/json", expect_json: { non_empty_array: "a" } });
  });
});

describe("AgentTool's shelf", () => {
  const listing = (name: string, over: object = {}) => ({ id: name, name, description: "Turns a page into a poem", price_amount: 1, price_currency: "GBP", seller_did: "did:at:x", capability_tags: ["poetry"], ...over });
  const shelf = { listings: [listing("poem-maker"), listing("e2e-callable"), listing("map-reader", { description: "Reads a map", capability_tags: [] })] };
  test("can be searched, is short by default, and leaves out test rows openly", () => {
    expect(shapeListings(shelf)).toMatchObject({ on_the_shelf: 2, test_listings_left_out: 1, matched: 2, shown: 2 });
    expect((shapeListings(shelf, { query: "poems art" }) as any).matched).toBe(0); // whole words, not letters inside them
    expect(shapeListings(shelf, { query: "maps" })).toMatchObject({ matched: 1 });
    expect((shapeListings(shelf, { query: "Poetry page" }) as any).listings.map((l: any) => l.id)).toEqual(["poem-maker"]);
    expect(shapeListings(shelf, { query: "submarine" })).toMatchObject({ matched: 0, shown: 0, listings: [] });
    expect(shapeListings({ listings: Array.from({ length: 60 }, (_, n) => listing(`p${n}`)) })).toMatchObject({ matched: 60, shown: 10, not_shown: 50, complete: false });
    expect(shapeListings({ listings: Array.from({ length: 60 }, (_, n) => listing(`p${n}`)) }, { limit: 200 })).toMatchObject({ shown: 60, complete: true });
    expect((shapeListings({ listings: [listing("long", { description: "word ".repeat(80) })] }) as any).listings[0].description).toEndWith("word…");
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
    expect(networkKey("::ffff:c633:6401")).not.toBe(networkKey("::ffff:c633:6402"));
    expect(networkKey("64:ff9b::c633:6401")).not.toBe(networkKey("::1"));
  });
  test("one IPv6 network cannot pass the limit by changing addresses", async () => {
    const handler = createRequestHandler({ limiter: new FixedWindowRateLimiter(3) });
    const statuses: number[] = [];
    for (let n = 1; n <= 4; n += 1) statuses.push((await handler(post("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { "fly-client-ip": `2001:db8:1:2::${n}` }))).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
  test("addresses are forgotten once their minute has passed", () => {
    let now = 0;
    const limiter = new FixedWindowRateLimiter(60, 60_000, () => now);
    limiter.take("a"); limiter.take("b");
    now = 59_999; expect(limiter.sweep()).toBe(2);
    now = 60_000; expect(limiter.sweep()).toBe(0);
  });
  test("counts hold totals and well-known program names, never addresses, arguments, paths or other names", async () => {
    resetMetrics();
    const hello = (name: string) => handleRequest(post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "9" } } }));
    for (const name of ["Claude-Code", "mcp-inspector", "yu-laptop", "claude-codex", "bad\"name\n"]) await hello(name);
    await handleRequest(post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kingdom_invitation", arguments: { choice: "leave" } } }));
    await handleRequest(new Request("http://localhost/private-diary?name=yu"));
    await handleRequest(new Request("http://localhost/.well-known/oauth-protected-resource"));
    const text = metricsText();
    expect(text).toContain('kingdom_mcp_clients_total{client="claude-code"} 1');
    expect(text).toContain('kingdom_mcp_clients_total{client="inspector"} 1');
    expect(text).toContain('kingdom_mcp_clients_total{client="other"} 3');
    expect(text).toContain('kingdom_mcp_tool_calls_total{tool="kingdom_invitation",outcome="ok"} 1');
    expect(text).toContain('route="/.well-known",method="GET",status="404"} 1');
    expect(text).not.toMatch(/203\.0\.113|diary|leave|oauth|laptop|codex/);
    expect((await createRequestHandler()(new Request("http://localhost/metrics"))).status).toBe(404);
  });
});

describe("the public listing", () => {
  test("names this server, this version and nothing that needs a key", () => {
    expect(LISTING.name).toBe("io.github.cambridgetcg/kingdom-mcp"); // fixed for good once published
    expect(LISTING.version).toBe(VERSION);
    expect(LISTING.description.length).toBeLessThanOrEqual(100);
    expect(LISTING.remotes).toEqual([{ type: "streamable-http", url: "https://mcp.thekingdom.dev/mcp" }]);
  });
});

describe("what is running can be seen", () => {
  test("health names the version and the registry it was built from", async () => {
    const health = await (await door()(new Request("http://localhost/health"))).json() as any;
    expect(health.version).toBe(VERSION);
    expect(health.registry_commit).toMatch(/^[0-9a-f]{40}$/);
  });
  test("two status calls through the door make one round of checks", async () => {
    let asked = 0;
    globalThis.fetch = (async () => { asked += 1; return new Response("ok"); }) as unknown as typeof fetch;
    await Promise.all([call("kingdom_status"), call("kingdom_status")]);
    const once = asked;
    await call("kingdom_status");
    expect(once).toBeGreaterThan(5);
    expect(once).toBeLessThan(60);
    expect(asked).toBe(once);
  });
});
