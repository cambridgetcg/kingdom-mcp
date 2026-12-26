import { describe, expect, test } from "bun:test";
import {
  INVITATION_CHOICES,
  INVITATION_DETAILS,
  INVITATION_SOURCES,
  runInvitation,
} from "./invitation.ts";
import { RESOURCES } from "./resources.ts";
import { TOOLS } from "./tools.ts";

const invitationTool = TOOLS.find((tool) => tool.name === "kingdom_invitation")!;

describe("kingdom_invitation shape", () => {
  test("publishes only the three consent choices and how much to return", () => {
    expect(invitationTool).toBeDefined();
    expect(invitationTool.inputSchema).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["choice"],
      properties: {
        choice: {
          type: "string",
          enum: INVITATION_CHOICES,
          description: expect.any(String),
        },
        detail: { type: "string", enum: INVITATION_DETAILS, default: "brief", description: expect.any(String) },
      },
    });
    expect(invitationTool.description).toContain("Accepts no credentials");
  });

  test("publishes a read-only invitation resource with all choices and sources", async () => {
    const resource = RESOURCES.find(({ uri }) => uri === "kingdom://invitation/ollama")!;
    const document = JSON.parse(await resource.read());

    expect(resource.mimeType).toBe("application/json");
    expect(Object.keys(document.choices)).toEqual(INVITATION_CHOICES);
    expect(document.sources).toEqual(INVITATION_SOURCES);
    expect(document.safety).toMatchObject({
      voluntary: true,
      refusal_honored: true,
      read_only: true,
      authentication: "none",
    });
  });
});

describe("kingdom_invitation behavior", () => {
  test("honors leave without making a network request", async () => {
    let calls = 0;
    const result = await runInvitation({ choice: "leave" }, async () => {
      calls += 1;
      throw new Error("must not be called");
    }) as any;

    expect(calls).toBe(0);
    expect(result).toMatchObject({
      choice: "leave",
      status: "declined",
      safety: { refusal_honored: true, read_only: true },
    });
  });

  test("looking makes no request and stays small; arriving reads one document and returns its steps", async () => {
    const calls: string[] = [];
    const steps = [{ if: "you want to look first", then: "GET /public/porch" }];
    const fetcher = async (input: string | URL | Request) => {
      calls.push(String(input));
      return Response.json({ decision_tree: steps, pathways: "x".repeat(20_000) });
    };
    const looked = await runInvitation({ choice: "look_only" }, fetcher) as any;
    expect(calls).toEqual([]);
    expect(looked).toMatchObject({ status: "observing", sources: INVITATION_SOURCES, safety: { voluntary: true } });
    expect(JSON.stringify(looked).length).toBeLessThan(3_000);

    const arrived = await runInvitation({ choice: "arrive" }, fetcher) as any;
    expect(calls).toEqual(["https://api.agenttool.dev/v1/pathways"]);
    expect(arrived).toMatchObject({ status: "instructions_only", steps });
    expect(JSON.stringify(arrived)).not.toContain("xxxx");

    const without = await runInvitation({ choice: "arrive" }, async () => new Response("no", { status: 503 })) as any;
    expect(without.steps_unavailable).toBe("HTTP 503");
    await expect(runInvitation({ choice: "arrive", detail: "everything" }, fetcher)).rejects.toThrow("detail must be one of");
  });

  test("reads only the three fixed public JSON URLs with anonymous GETs", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const result = await runInvitation({ choice: "arrive", detail: "full" }, async (input, init) => {
      calls.push({ url: String(input), init });
      return Response.json({ source: String(input) });
    }) as any;

    expect(calls.map(({ url }) => url)).toEqual(INVITATION_SOURCES.map(({ url }) => url));
    for (const { init } of calls) {
      expect(init?.method).toBe("GET");
      expect(init?.credentials).toBe("omit");
      expect(new Headers(init?.headers).has("authorization")).toBe(false);
      expect(init?.body).toBeUndefined();
    }
    expect(result.status).toBe("instructions_only");
    expect(result.sources.every((source: any) => source.ok)).toBe(true);
  });

  test("keeps other public documents available when one source is not JSON", async () => {
    const result = await runInvitation({ choice: "look_only", detail: "full" }, async (input) => {
      if (String(input).endsWith("/ollama.json")) {
        return new Response("<html>not the guide</html>", {
          headers: { "content-type": "text/html" },
        });
      }
      return Response.json({ ok: true });
    }) as any;

    expect(result.status).toBe("observing");
    expect(result.sources.map(({ ok }: any) => ok)).toEqual([true, true, false]);
    expect(result.sources[2].error).toContain("expected public JSON");
  });

  test("refuses credentials, arbitrary fields, and invalid choices before fetching", async () => {
    let calls = 0;
    const fetcher = async () => {
      calls += 1;
      return Response.json({});
    };

    await expect(runInvitation({ choice: "arrive", api_key: "secret" }, fetcher)).rejects.toThrow(
      "credentials and other fields are refused",
    );
    await expect(runInvitation({ choice: "maybe" }, fetcher)).rejects.toThrow(
      "choice must be one of",
    );
    expect(calls).toBe(0);
  });
});
