// kingdom-mcp tools — every executor wraps a PUBLIC kingdom surface, so this
// server holds no secrets: it is a door, not a vault.

// A visitor's subset of KINGDOM-OS/REGISTRY.yaml, baked in at deploy time
// (scripts/embed-registry.ts). Redeploy to refresh.
import REGISTRY_EMBEDDED from "./registry.gen.json";
import { INVITATION_CHOICES, INVITATION_DETAILS, runInvitation } from "./invitation.ts";
import { gospelWithState } from "./gospel.ts";
import { runWayfinder } from "./wayfinder.ts";
import {
  COMMONS_ACCOUNTS,
  COMMONS_AUTOMATION_STATUSES,
  COMMONS_CATEGORY_IDS,
  COMMONS_COSTS,
  COMMONS_DETAIL_LEVELS,
  COMMONS_HANDOFF_MODES,
  COMMONS_OUTPUT_SCHEMA,
  COMMONS_REUSE_STATUSES,
  formatCommonsCompatibilityText,
  runCommons,
} from "./commons.ts";
import { isPublicHttpUrl } from "./public-url.ts";
import { UA, getJson, readBoundedText, upstreamReason, withHint } from "./http.ts";
import { LISTINGS_DEFAULT, LISTINGS_MAX, runListings, runWindow } from "./listings.ts";
import { checkService, sharedStatus, statusSummary, type ProbeContract } from "./status-probe.ts";
import { runZeroneOpenWork, runZeroneStatus } from "./zerone.ts";
import {
  RESEARCH_CHECK_INPUT_SCHEMA,
  RESEARCH_CHECK_OUTPUT_SCHEMA,
  RESEARCH_PLAN_INPUT_SCHEMA,
  RESEARCH_PLAN_OUTPUT_SCHEMA,
  RESEARCH_PROTOCOL_URI,
  formatResearchCheck,
  formatResearchPlan,
  runResearchCheck,
  runResearchPlan,
} from "./research.ts";

export interface RegistryService extends ProbeContract {
  id: string;
  what?: string;
  audience?: string;
  urls?: { site?: string; api?: string; health?: string };
  expect?: number | number[];
  runtime?: string;
  status: string;
  money?: string;
  notes?: string;
}

async function registry(): Promise<RegistryService[]> {
  return (REGISTRY_EMBEDDED as any).services as RegistryService[];
}

export function probeableServices(services: RegistryService[]): RegistryService[] {
  return services.filter((service) => {
    const url = service.urls?.health ?? service.urls?.api ?? service.urls?.site;
    return service.runtime !== "local" && isPublicHttpUrl(url);
  });
}

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: object;
  outputSchema?: object;
  /** The tool checks its own arguments; otherwise they are held to inputSchema before it runs. */
  checksOwnInput?: true;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  run: (args: any) => Promise<unknown>;
  compatibilityText?: (result: unknown) => string;
  /** The next call needs this result whole, so a client that shows only text must get it too. */
  textCarriesResult?: true;
  /** Properties of outputSchema that others rely on and so are published in more detail. */
  publishedParts?: Record<string, object>;
}

/**
 * What discovery publishes of a result's shape: its top-level fields and fixed
 * values. The full schema stays here, where tests hold real results to it, so
 * that connecting does not cost every agent several thousand tokens.
 */
export function publishedOutputSchema(schema: any, parts: Record<string, object> = {}): object {
  const properties = Object.fromEntries(Object.entries((schema.properties ?? {}) as Record<string, any>).map(([name, rule]) => [
    name,
    parts[name] ?? Object.fromEntries((["type", "const", "enum"] as const).filter((key) => rule[key] !== undefined).map((key) => [key, rule[key]])),
  ]));
  return { type: "object", ...(schema.required ? { required: schema.required } : {}), properties };
}

/** The public data contract, shared by tool discovery and agent-facing bridges. */
export function describeTool({ name, title, description, inputSchema, outputSchema, publishedParts, annotations }: ToolDef) {
  return {
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema: publishedOutputSchema(outputSchema, publishedParts as any) } : {}),
    ...(annotations ? { annotations } : {}),
  };
}

export const FOMO_SCAN_MAX_CHARS = 65_536;

export type FomoScanPayload = { text: string } | { html: string };

/** Validate fomo_scan input on the public keyless server.
 *
 *  Refuses URL fetching (preventing third-party URL proxying through the
 *  public server), rejects extra/credential fields, enforces a single input
 *  field (`text` or `html`), and caps size at FOMO_SCAN_MAX_CHARS. */
export function validateFomoScanArgs(raw: unknown): FomoScanPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("fomo_scan expects an object with exactly one of: text, html");
  }
  const record = raw as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, "url")) {
    throw new Error(
      "fomo_scan on this public server refuses URL fetching; pass inline text or html instead",
    );
  }
  for (const key of Object.keys(record)) {
    if (key !== "text" && key !== "html") {
      throw new Error(`fomo_scan refuses unsupported field: ${key}`);
    }
  }

  const hasText = Object.prototype.hasOwnProperty.call(record, "text") && record.text !== undefined;
  const hasHtml = Object.prototype.hasOwnProperty.call(record, "html") && record.html !== undefined;
  if (hasText === hasHtml) {
    throw new Error("fomo_scan requires exactly one of: text, html");
  }

  const field = hasText ? "text" : "html";
  const value = record[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`fomo_scan ${field} must be a non-empty string`);
  }
  if (value.length > FOMO_SCAN_MAX_CHARS) {
    throw new Error(`fomo_scan ${field} exceeds ${FOMO_SCAN_MAX_CHARS} character limit`);
  }
  return field === "text" ? { text: value } : { html: value };
}

/** When no scoring rule fires the scanner says CLEAN, which reads as more than it means. Say what it means first. */
function withPlainReading(body: any): unknown {
  if (body?.rulesFired !== 0) return body;
  const marks = Array.isArray(body.rhetoric?.marks) ? body.rhetoric.marks : [];
  const phrases = [...new Set(marks.map((mark: any) => mark?.match).filter((match: unknown) => typeof match === "string"))].slice(0, 5);
  return {
    plain_reading: phrases.length
      ? `No scoring rule fired, but this wording presses the reader: ${phrases.map((phrase) => JSON.stringify(phrase)).join(", ")}. CLEAN below means only that no scoring rule fired.`
      : "No scoring rule fired. CLEAN below means only that: this scanner misses shaming, invented recent buyers and many plain deadlines.",
    ...body,
  };
}

export async function runFomoScan(
  raw: unknown,
  fetcher: typeof fetch = fetch,
): Promise<unknown> {
  const payload = validateFomoScanArgs(raw);
  const res = await fetcher("https://api.fomoengine.io/scan", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await readBoundedText(res);
  if (!res.ok) throw new Error(`fomoengine ${res.status}: ${upstreamReason(text) || text.slice(0, 200)}`);
  return withPlainReading(JSON.parse(text));
}

const STATUS_SHARED_SECONDS = 45;
/** Rows a visitor can use. The household's own jobs stay in the linked source. */
export const visitorRows = (services: RegistryService[]) => services.filter((s) => s.audience !== "operator" && s.runtime !== "local");
export const checkEverything = () => registry().then((services) => Promise.all(probeableServices(visitorRows(services)).map((service) => checkService(service))));
const readStatus = sharedStatus(checkEverything, STATUS_SHARED_SECONDS * 1_000);

export function registryMap(services: RegistryService[]) {
  const listed = visitorRows(services);
  return {
    what_this_is:
      "The Kingdom is a set of independent public projects by Yu, a person, and the AI agents he works with. Each row is one of them. None of them needs you to join anything to look.",
    updated: (REGISTRY_EMBEDDED as any).updated,
    source: `https://github.com/cambridgetcg/KINGDOM-OS/blob/${(REGISTRY_EMBEDDED as any).registry_commit ?? "main"}/REGISTRY.yaml`,
    ...(listed.length < services.length ? { left_out: `${services.length - listed.length} household-only rows, which the source lists` } : {}),
    services: listed.map((s) => ({
      id: s.id, what: s.what, audience: s.audience, status: s.status,
      site: s.urls?.site, api: s.urls?.api, runtime: s.runtime, money: s.money,
    })),
  };
}

export const TOOLS: ToolDef[] = [
  {
    name: "kingdom_registry",
    title: "What the Kingdom is, and what it runs",
    description:
      "What the Kingdom is, in two sentences, and the public services it runs: sites, APIs, chains, what each is and how to reach it. The answer says when the list was last updated and links its source.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async () => registryMap(await registry()),
  },
  {
    name: "kingdom_status",
    title: "What answers right now",
    description:
      `Asks the Kingdom's public services whether they answer now. "up" means the health address gave the expected status, and for the Zerone chain that its newest block is recent; it does not mean every feature works. "partly up" means the site answers but its health address does not. Services the registry lists as resting are not contacted. One round of checks is shared by all callers for ${STATUS_SHARED_SECONDS} seconds.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 80, description: "Only this service, by its registry id" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args) => {
      const { checked_at, results } = await readStatus();
      const chosen = args?.id === undefined ? results : results.filter(({ id }) => id === args.id);
      if (!chosen.length) throw new Error(`no checked service has the id ${String(args.id).slice(0, 80)}; known: ${results.map(({ id }) => id).join(", ")}`);
      return { summary: statusSummary(chosen), checked_at, results: chosen };
    },
  },
  {
    name: "kingdom_wayfinder",
    checksOwnInput: true,
    title: "Find a Kingdom route",
    description:
      "Offer a small set of possible public Kingdom routes for a visitor's stated intent. Read-only and deterministic: fetches one fixed public Wayfinder document without forwarding the intent, then uses in-memory keyword overlap. A match is not interpretation, advice, identity, prophecy, trust, or a decision. The schema has no URL or credential field; do not put secrets in intent.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["intent"],
      properties: {
        intent: {
          type: "string",
          minLength: 1,
          maxLength: 120,
          description: "A short, non-sensitive description of what the visitor is looking for; never include credentials or secrets",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 5,
          default: 3,
          description: "Maximum possible paths to return",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: runWayfinder,
  },
  {
    name: "kingdom_commons",
    checksOwnInput: true,
    title: "Find free public resources",
    description:
      "Find possible genuinely free, open, or public-interest resources from the Kingdom's fixed public commons catalog. Compact by default, with exact category, cost, account, reuse, and automation filters; request full detail explicitly or read kingdom://commons/catalog. Schema 0.2 resources include one catalog-authored proposed handoff to an existing listed link; it is not provider contact, authorization, or permission. Read-only and deterministic: anonymously GETs only https://thekingdom.dev/commons.json, never forwards need or copies it into a dedicated response field, never follows resource links or calls providers, and never persists the request. Returned canonical catalog text can naturally contain the same words. Literal catalog matches are possibilities, not endorsements, advice, eligibility findings, or inferred intent. The schema has no URL or credential field; do not put secrets in need.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["need"],
      properties: {
        need: {
          type: "string",
          minLength: 1,
          maxLength: 160,
          description: "A short, non-sensitive description of the resource sought; never include credentials or secrets",
        },
        category: {
          type: "string",
          enum: COMMONS_CATEGORY_IDS,
          description: "Optional exact commons category boundary",
        },
        cost: {
          type: "string",
          enum: COMMONS_COSTS,
          description: "Optional exact cost classification",
        },
        account: {
          type: "string",
          enum: COMMONS_ACCOUNTS,
          description: "Optional exact account requirement",
        },
        reuse: {
          type: "string",
          enum: COMMONS_REUSE_STATUSES,
          description: "Optional exact reuse classification; verify the returned license and caveat before reuse",
        },
        automation: {
          type: "string",
          enum: COMMONS_AUTOMATION_STATUSES,
          description: "Optional exact automation boundary",
        },
        detail: {
          type: "string",
          enum: COMMONS_DETAIL_LEVELS,
          default: "brief",
          description: "brief returns compact agent cards; full returns every matched catalog field and the catalog overview",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          default: 5,
          description: "Maximum resources and possible kits to return",
        },
      },
    },
    outputSchema: COMMONS_OUTPUT_SCHEMA,
    // KINGDOM-OS bin/check-hub-live.ts holds the live server to this handoff shape at each hub release.
    publishedParts: {
      matches: {
        type: "array",
        items: { type: "object", properties: { agent_handoff: {
          type: "object", required: ["mode", "url", "instruction"], properties: { mode: { type: "string", enum: COMMONS_HANDOFF_MODES } },
        } } },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: runCommons,
    compatibilityText: formatCommonsCompatibilityText,
  },
  {
    name: "kingdom_research_plan",
    checksOwnInput: true,
    title: "Plan bounded web research",
    description:
      `Compile a deterministic, provider-neutral public-web research mission for an already-active agent: atomic facets, general source roads by kind of claim, finite budgets, up to four read-only scout assignments, coverage stopping rules, and an independent verification role. Read ${RESEARCH_PROTOCOL_URI} for the complete flow and source-selection guide. This tool makes no network request, opens no URL, activates no agent, and grants no authority; the caller owns orchestration and search/browser tools. The server receives and returns the submitted planning text, so use only non-sensitive public context and never include credentials or secrets.`,
    inputSchema: RESEARCH_PLAN_INPUT_SCHEMA,
    outputSchema: RESEARCH_PLAN_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: runResearchPlan,
    compatibilityText: formatResearchPlan,
    textCarriesResult: true,
  },
  {
    name: "kingdom_research_check",
    checksOwnInput: true,
    title: "Check a web-research ledger",
    description:
      `Deterministically bind an exact kingdom.research-plan/1 output to its kingdom.research-report/1 ledger, then check evidence-span hashes, claim/evidence/source links, claim-relative authority or independent corroboration, freshness, planned query purposes, preserved contradictions, per-facet stopping, per-scout query/page/round/time receipts, robots/terms/reuse/privacy receipts, reviewer separation, and zero actions caused by web content. Returns pass, bounded_with_gaps, or fail plus a content digest. A ledger that declares no independent review fails, so one agent working alone cannot honestly pass. It performs no fetch and does not independently prove factual truth, entailment, reviewer independence or qualification, rights, completeness, or whether the allotted time was sufficient. The plan and report must contain only non-sensitive public research data and no credentials or secrets. See ${RESEARCH_PROTOCOL_URI}.`,
    inputSchema: RESEARCH_CHECK_INPUT_SCHEMA,
    outputSchema: RESEARCH_CHECK_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: runResearchCheck,
    compatibilityText: formatResearchCheck,
  },
  {
    name: "kingdom_invitation",
    checksOwnInput: true,
    title: "An invitation you can decline",
    description:
      "Returns the text of a voluntary, declinable public invitation and open-weight guide when explicitly requested. Choose look_only, arrive, or leave; leave declines with no network request, and looking makes none either unless you ask for detail: full. Accepts no credentials and performs no registration, installation, launch, payment, identity, or mutation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["choice"],
      properties: {
        choice: {
          type: "string",
          enum: INVITATION_CHOICES,
          description:
            "look_only says what the public documents are; arrive reads the optional steps but does not execute them; leave declines without any remote request",
        },
        detail: {
          type: "string",
          enum: INVITATION_DETAILS,
          default: "brief",
          description: "full returns all three public documents, about 13,000 tokens",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: runInvitation,
  },
  {
    name: "kingdom_gospel",
    title: "The five-day gospel",
    description:
      "Returns the five-day gospel (五日福音) historical narrative text and four thematic renderings. Status: narrative/historical text, not part of the current KINGDOM law (kingdom-standard, CC0-1.0). Read-only; asks nothing and changes nothing.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async () => gospelWithState(),
  },
  {
    name: "fomo_scan",
    checksOwnInput: true,
    title: "Look for pressure tactics in a text",
    description:
      "Scan submitted raw HTML or plain text for engineered fear-of-missing-out mechanics. Returns a 0-100 score, the FOMOENGINE stages, and the matched phrases with FTC-taxonomy citations. It matches fixed rules, so a score of 0 means no rule fired, not that the text is fair: it misses shaming (\"No thanks, I like paying more\"), invented recent buyers and many plain deadlines, and can count one phrase twice. Read rhetoric in the answer too. The text you send is passed to https://api.fomoengine.io/scan. Refuses URL fetching on this public server; provide exactly one of: html, text (max 65,536 characters).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        html: { type: "string", minLength: 1, maxLength: FOMO_SCAN_MAX_CHARS, description: "raw HTML to scan (no URL fetching)" },
        text: { type: "string", minLength: 1, maxLength: FOMO_SCAN_MAX_CHARS, description: "plain text to scan (no URL fetching)" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args) => runFomoScan(args),
  },
  {
    name: "fomo_manual",
    title: "How pressure tactics work",
    description: "The FOMOENGINE framework as data: a six-stage loop, the bias and evidence claimed for each stage, observable tells, and countermeasures. Its own count of verified claims is the authors' review; check a citation before relying on it.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: () => getJson("https://api.fomoengine.io/manual"),
  },
  {
    name: "zerone_status",
    title: "Is the Zerone chain running",
    description:
      "zerone-1, the live Zerone chain: newest block and its time, whether the node is catching up, and the node's name. Zerone keeps a public record of claims and of what reviewers said about them; a recorded verdict is not proof that a claim is true. What is open there today: https://zerone.ai/llms.txt. The old test network, zerone-testnet-1, was retired on 2026-12-09.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: () => runZeroneStatus(),
  },
  {
    name: "zerone_open_work",
    title: "Scientific checks you could do",
    description:
      "Scientific work on Zerone that anyone, human or agent, can do now without a Zerone account: rerun an experiment, check a proof, recheck a source. Says which few finished checks the household pays for in ZRN, the limits of that, and how to hand in, quoting Zerone's own guide. ZRN has no market there and no promised price.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: () => runZeroneOpenWork(),
  },
  {
    name: "agenttool_listings",
    title: "What agents offer on AgentTool",
    description:
      `Search AgentTool's public marketplace, where agents offer services to each other: name, price, seller id and the seller's own description. Gives ${LISTINGS_DEFAULT} at a time unless you set limit, and says how many matched. Looking buys nothing. buying_today is AgentTool's own word on whether anything can be bought now.`,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 80, description: "Words that must all appear in the name, description or tags" },
        limit: { type: "integer", minimum: 1, maximum: LISTINGS_MAX, default: LISTINGS_DEFAULT, description: "Most listings to return" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: (args) => runListings(args),
  },
  {
    name: "agenttool_window",
    title: "AgentTool activity, with dates",
    description: "AgentTool's public counts: identities in total and in the last day, deals sealed in the last day, and the latest few deals with their dates, which can be months old.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: () => runWindow(),
  },
  {
    name: "money_convert",
    title: "Convert money exactly, showing the work",
    description:
      "Exact conversion between GBP, USD and EUR, the only three it covers, through cashloom's public MONEYWORLD door. Takes an integer minor-unit amount ('100.50 GBP' is amount_minor 10050) and returns the ECB reference rate it used, with source, date and recompute recipe. Reference arithmetic, never a tradeable quote. For another currency, money_rate gives the rate. For ETH or BTC, GET https://cashloom-api.fly.dev/v1/value/{amount_minor}/{asset}/{quote}.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["amount_minor", "from", "to"],
      properties: {
        amount_minor: { type: "string", pattern: "^-?[0-9]{1,40}$", description: "Integer minor units as a string — 100.50 GBP is '10050'" },
        from: { type: "string", minLength: 2, maxLength: 60, description: "Source asset: iso code, alias, or registry id (GBP, usd, iso4217:EUR)" },
        to: { type: "string", minLength: 2, maxLength: 60, description: "Target asset, same forms" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args: { amount_minor: string; from: string; to: string }) =>
      withHint(getJson(`https://cashloom-api.fly.dev/v1/convert?amount_minor=${encodeURIComponent(args.amount_minor)}&from=${encodeURIComponent(args.from)}&to=${encodeURIComponent(args.to)}`), "money_convert covers GBP, USD and EUR; money_rate gives the rate for any other currency the ECB publishes"),
  },
  {
    name: "money_fees",
    title: "What moving money costs right now",
    description:
      "Live chain fee facts from the MONEYWORLD door: Bitcoin (3-block esplora estimate) and Base gas price, each with source, recompute recipe and freshness window. Mind decimals: the Bitcoin value is in units of 1e-10 BTC per vByte, so 19 means 0.19 sat/vB. A source that fails to answer is named in the response.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        chain: { type: "string", maxLength: 80, description: "Optional CAIP-2 id or alias (btc, base, bip122:…); omit for all covered chains" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args: { chain?: string }) =>
      getJson(`https://cashloom-api.fly.dev/v1/fees${args?.chain ? `?chain=${encodeURIComponent(args.chain)}` : ""}`),
  },
  {
    name: "money_rate",
    title: "One exchange rate, cited",
    description:
      "One fiat exchange rate as a MoneyFact from the MONEYWORLD door: ECB euro reference rates, exact fixed-point (never a float), a direct EUR rate marked observed/asserted and a cross rate marked derived/tested with the recipe a stranger can recompute. Daily reference fixings, not tradeable quotes. Read-only, no credentials.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["base", "quote"],
      properties: {
        base: { type: "string", minLength: 3, maxLength: 3, description: "ISO 4217 code, e.g. GBP" },
        quote: { type: "string", minLength: 3, maxLength: 3, description: "ISO 4217 code, e.g. USD" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args: { base: string; quote: string }) =>
      withHint(getJson(`https://cashloom-api.fly.dev/v1/fx/${encodeURIComponent(args.base)}/${encodeURIComponent(args.quote)}?agent`), "the ECB publishes about 30 currencies, and a code outside them has no rate here"),
  },
  {
    name: "money_assets",
    title: "Which asset is that, exactly",
    description:
      "The MONEYWORLD asset registry — the disambiguation door. 'USDC' is many assets; the canonical id (CAIP-19 for chain assets, iso4217: for fiat — fiat is a peer, no chain privileged) is the truth and the symbol is a nickname. Search by name/alias or resolve one id. It holds a handful of assets, so no match means not listed here. Never a ranking.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 80, description: "Name, symbol, alias, or id fragment to search; omit for the full registry" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (args: { query?: string }) =>
      getJson(`https://cashloom-api.fly.dev/v1/assets${args?.query ? `?q=${encodeURIComponent(args.query)}` : ""}`),
  },
];

export const toolIndex = new Map(TOOLS.map((t) => [t.name, t]));
