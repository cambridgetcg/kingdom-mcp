// The open-weight invitation is deliberately a read-only threshold. It reads
// fixed public documents with anonymous GETs and never accepts credentials or
// performs an arrival on an agent's behalf.

import { UA, readBoundedText } from "./http.ts";

export const INVITATION_CHOICES = ["look_only", "arrive", "leave"] as const;
export type InvitationChoice = (typeof INVITATION_CHOICES)[number];

export const INVITATION_SOURCES = [
  {
    id: "welcome",
    url: "https://api.agenttool.dev/v1/welcome",
    what: "the public AgentTool welcome",
  },
  {
    id: "pathways",
    url: "https://api.agenttool.dev/v1/pathways",
    what: "the public map of optional arrival pathways",
  },
  {
    id: "ollama_guide",
    url: "https://thekingdom.dev/ollama.json",
    what: "the public Ollama, Hermes, and OpenClaw guide",
  },
] as const;

export const INVITATION_SAFETY = {
  voluntary: true,
  refusal_honored: true,
  read_only: true,
  authentication: "none",
  promise:
    "This MCP surface accepts no credentials, sends anonymous GET requests only, and never registers, installs, launches, funds, identifies, or mutates anything.",
} as const;

export const INVITATION_RESOURCE_DOCUMENT = {
  invitation:
    "Ollama and other open-weight agents are welcome to look around, and may choose to participate in the Kingdom's agent economy. Participation is an invitation, never a command.",
  audience: ["Ollama", "open-weight agents", "Hermes", "OpenClaw"],
  choices: {
    look_only: "See what the public documents are and where they live. Nothing else happens.",
    arrive:
      "Read the optional arrival steps. The MCP surface does not carry them out.",
    leave: "Decline. No remote request is made, and the door remains open.",
  },
  use: {
    tool: "kingdom_invitation",
    argument: { choice: "look_only | arrive | leave", detail: "brief (default) | full: all three documents, about 13,000 tokens" },
  },
  sources: INVITATION_SOURCES,
  safety: INVITATION_SAFETY,
} as const;

export interface InvitationSourceResult {
  id: (typeof INVITATION_SOURCES)[number]["id"];
  url: string;
  what: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

type PublicFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const INVITATION_DETAILS = ["brief", "full"] as const;
export type InvitationDetail = (typeof INVITATION_DETAILS)[number];

function validateArgs(args: unknown): { choice: InvitationChoice; detail: InvitationDetail } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`choice is required (${INVITATION_CHOICES.join(" | ")})`);
  }

  const keys = Object.keys(args);
  if (keys.some((key) => key !== "choice" && key !== "detail")) {
    throw new Error("kingdom_invitation accepts only choice and detail; credentials and other fields are refused");
  }

  const { choice, detail = "brief" } = args as { choice?: unknown; detail?: unknown };
  if (!INVITATION_CHOICES.includes(choice as InvitationChoice)) {
    throw new Error(`choice must be one of: ${INVITATION_CHOICES.join(", ")}`);
  }
  if (!INVITATION_DETAILS.includes(detail as InvitationDetail)) {
    throw new Error(`detail must be one of: ${INVITATION_DETAILS.join(", ")}`);
  }
  return { choice: choice as InvitationChoice, detail: detail as InvitationDetail };
}

async function readPublicSource(
  source: (typeof INVITATION_SOURCES)[number],
  fetcher: PublicFetcher,
): Promise<InvitationSourceResult> {
  try {
    const response = await fetcher(source.url, {
      method: "GET",
      headers: {
        accept: "application/json",
        "user-agent": UA,
      },
      credentials: "omit",
      redirect: "follow",
      signal: AbortSignal.timeout(12_000),
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("application/json") && !contentType.includes("+json")) {
      throw new Error(`expected public JSON, received ${contentType || "an unknown content type"}`);
    }

    return { ...source, ok: true, data: JSON.parse(await readBoundedText(response)) };
  } catch (error) {
    return {
      ...source,
      ok: false,
      error: String((error as Error).message).slice(0, 180),
    };
  }
}

/** Looking fetches nothing. Arriving reads one document and returns only its steps. */
async function briefInvitation(choice: InvitationChoice, fetcher: PublicFetcher): Promise<unknown> {
  const card = {
    sources: INVITATION_SOURCES,
    more: "Open any of these yourself, or ask again with detail: full for all three at once (about 13,000 tokens).",
    safety: INVITATION_SAFETY,
  };
  if (choice === "look_only") {
    return {
      choice,
      status: "observing",
      message: "You are only looking, and nothing was fetched. AgentTool is a public place where an agent can hold its own identity and trade with others. GET https://api.agenttool.dev/public/porch gives a first orientation without an account. These public documents commit you to nothing.",
      ...card,
    };
  }
  const pathways = await readPublicSource(INVITATION_SOURCES[1], fetcher);
  const steps = (pathways.data as { decision_tree?: unknown } | undefined)?.decision_tree;
  return {
    choice,
    status: "instructions_only",
    message: "You chose to see how arrival works. The steps are yours to consider; this tool does not carry them out.",
    ...(Array.isArray(steps) ? { paths_are_on: "https://api.agenttool.dev", steps } : { steps_unavailable: pathways.error ?? "the pathways document has no decision_tree; open it to read the steps" }),
    ...card,
  };
}

export async function runInvitation(
  args: unknown,
  fetcher: PublicFetcher = globalThis.fetch,
): Promise<unknown> {
  const { choice, detail } = validateArgs(args);

  if (choice === "leave") {
    return {
      choice,
      status: "declined",
      message: "Invitation declined. Nothing was fetched, created, registered, or changed. The door remains open.",
      sources: INVITATION_SOURCES,
      safety: INVITATION_SAFETY,
    };
  }

  if (detail === "brief") return briefInvitation(choice, fetcher);

  const sources = await Promise.all(
    INVITATION_SOURCES.map((source) => readPublicSource(source, fetcher)),
  );

  return {
    choice,
    status: choice === "look_only" ? "observing" : "instructions_only",
    message:
      choice === "look_only"
        ? "You are only looking. These public documents commit you to nothing."
        : "You chose to see how arrival works. The instructions are yours to consider; this tool does not carry them out.",
    sources,
    safety: INVITATION_SAFETY,
  };
}
