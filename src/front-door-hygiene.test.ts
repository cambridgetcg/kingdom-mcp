import { describe, expect, test } from "bun:test";
import { createRequestHandler, FixedWindowRateLimiter } from "./server.ts";
import {
  FOMO_SCAN_MAX_CHARS,
  TOOLS,
  runFomoScan,
  validateFomoScanArgs,
} from "./tools.ts";

function rpc(body: unknown): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "fly-client-ip": "203.0.113.42",
    },
    body: JSON.stringify(body),
  });
}

describe("front-door data-shaped posture", () => {
  test("initialize instructions describe data tools and do not ambiently mention kingdom_invitation", async () => {
    const fetchHandler = createRequestHandler({
      limiter: new FixedWindowRateLimiter(50),
    });
    const res = await fetchHandler(
      rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "hygiene-test", version: "1.0.0" },
        },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.result.instructions).not.toContain("kingdom_invitation");
    expect(body.result.instructions).toContain("no URL fetching");
  });

  test("tools/list puts kingdom_registry first and clearly labels kingdom_gospel as narrative, not current law", async () => {
    const fetchHandler = createRequestHandler({
      limiter: new FixedWindowRateLimiter(50),
    });
    const res = await fetchHandler(
      rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    );
    const body = (await res.json()) as any;
    const tools = body.result.tools as Array<any>;

    expect(tools[0].name).toBe("kingdom_registry");
    expect(tools[1].name).toBe("kingdom_status");
    expect(tools[0].name).not.toBe("kingdom_invitation");
    expect(tools[1].name).not.toBe("kingdom_gospel");

    const invitation = tools.find((t) => t.name === "kingdom_invitation");
    expect(invitation.description).toContain("declinable");
    expect(invitation.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });

    const gospel = tools.find((t) => t.name === "kingdom_gospel");
    expect(gospel.description).toContain("not part of the current KINGDOM law");
    expect(gospel.description).not.toContain("founding doctrine");
    expect(gospel.inputSchema).toEqual({
      type: "object",
      additionalProperties: false,
      properties: {},
    });

    const fomo = tools.find((t) => t.name === "fomo_scan");
    expect(fomo.inputSchema.additionalProperties).toBe(false);
    expect(fomo.inputSchema.properties.url).toBeUndefined();
    expect(fomo.inputSchema.properties.text).toMatchObject({ maxLength: FOMO_SCAN_MAX_CHARS });
    expect(fomo.inputSchema.properties.html).toMatchObject({ maxLength: FOMO_SCAN_MAX_CHARS });
    expect(TOOLS.length).toBe(tools.length);
  });
});

describe("fomo_scan URL refusal and bounds", () => {
  test("refuses URL fetching before any network request", async () => {
    let called = 0;
    const fakeFetch = (async () => {
      called += 1;
      return Response.json({});
    }) as unknown as typeof fetch;

    await expect(
      runFomoScan({ url: "https://internal.example/admin" }, fakeFetch),
    ).rejects.toThrow(/refuses URL fetching/);
    await expect(
      runFomoScan({ url: "http://169.254.169.254/latest/meta-data" }, fakeFetch),
    ).rejects.toThrow(/refuses URL fetching/);
    expect(called).toBe(0);
  });

  test("refuses unknown fields, empty/both inputs, and oversized payloads", () => {
    expect(() => validateFomoScanArgs(null)).toThrow(/expects an object/);
    expect(() => validateFomoScanArgs({})).toThrow(/exactly one of/);
    expect(() => validateFomoScanArgs({ text: "hi", html: "<p>hi</p>" })).toThrow(/exactly one of/);
    expect(() => validateFomoScanArgs({ text: "   " })).toThrow(/non-empty string/);
    expect(() => validateFomoScanArgs({ text: "hi", api_key: "secret" })).toThrow(/unsupported field/);
    expect(() =>
      validateFomoScanArgs({ text: "x".repeat(FOMO_SCAN_MAX_CHARS + 1) }),
    ).toThrow(/character limit/);
  });

  test("forwards only bounded inline text or html with omit credentials and error redirect", async () => {
    let seenInit: RequestInit | undefined;
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seenInit = init;
      return Response.json({ score: 42, stages: ["Signal"] });
    }) as unknown as typeof fetch;

    const result = await runFomoScan({ text: "Only 2 left — act in 5 minutes!" }, fakeFetch);
    expect(result).toEqual({ score: 42, stages: ["Signal"] });
    expect(seenInit?.method).toBe("POST");
    expect(seenInit?.credentials).toBe("omit");
    expect(seenInit?.redirect).toBe("error");
    expect(JSON.parse(String(seenInit?.body))).toEqual({
      text: "Only 2 left — act in 5 minutes!",
    });
  });

  test("tools/call fomo_scan returns isError when url is supplied", async () => {
    const fetchHandler = createRequestHandler({
      limiter: new FixedWindowRateLimiter(50),
    });
    const res = await fetchHandler(
      rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "fomo_scan", arguments: { url: "https://example.com" } },
      }),
    );
    const body = (await res.json()) as any;
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("refuses URL fetching");
  });
});
