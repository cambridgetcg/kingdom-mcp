// kingdom-mcp tools — every executor wraps a PUBLIC kingdom surface, so this
// server holds no secrets: it is a door, not a vault.

// KINGDOM-OS is private — the registry ships as a public-safe subset baked in
// at deploy time (scripts/embed-registry.ts). Redeploy to refresh.
import REGISTRY_EMBEDDED from "./registry.gen.json";
import { INVITATION_CHOICES, runInvitation } from "./invitation.ts";
import { gospelWithState } from "./gospel.ts";
import { runWayfinder } from "./wayfinder.ts";
import {
  COMMONS_ACCOUNTS,
  COMMONS_AUTOMATION_STATUSES,
  COMMONS_CATEGORY_IDS,
  COMMONS_COSTS,
  COMMONS_DETAIL_LEVELS,
  COMMONS_OUTPUT_SCHEMA,
  COMMONS_REUSE_STATUSES,
  formatCommonsCompatibilityText,
  runCommons,
} from "./commons.ts";
import { isPublicHttpUrl } from "./public-url.ts";
import { LISTINGS_PAGE_LIMIT, LISTINGS_URL, shapeListings } from "./listings.ts";
import { probeStatus, statusSummary, type ProbeContract } from "./status-probe.ts";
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

const UA = "kingdom-mcp/0.1 (+https://github.com/cambridgetcg/kingdom-mcp)";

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

async function getJson(url: string, timeout = 12_000): Promise<any> {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${url} → ${res.status}`);
  return res.json();
}

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  inputSchema: object;
  outputSchema?: object;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  run: (args: any) => Promise<unknown>;
  compatibilityText?: (result: unknown) => string;
}

/** The public data contract, shared by tool discovery and agent-facing bridges. */
export function describeTool({ name, title, description, inputSchema, outputSchema, annotations }: ToolDef) {
  return {
    name,
    ...(title ? { title } : {}),
    description,
    inputSchema,
    ...(outputSchema ? { outputSchema } : {}),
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
  const body = await res.json();
  if (!res.ok) throw new Error(`fomoengine ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

export const TOOLS: ToolDef[] = [
  {
    name: "kingdom_registry",
    description:
      "The kingdom's estate map: every deployed public service (sites, APIs, chains, workers) with what it is and how to reach it. Source of truth: KINGDOM-OS/REGISTRY.yaml.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async () => {
      const services = await registry();
      return services.map((s) => ({
        id: s.id, what: s.what, audience: s.audience, status: s.status,
        site: s.urls?.site, api: s.urls?.api, runtime: s.runtime, money: s.money,
      }));
    },
  },
  {
    name: "kingdom_status",
    description: "Live heartbeat for public registry surfaces: reports up/down with latency, or neutral resting when a declared rest_file exists on this probe host (no HTTP request). Optional expect_type, expect_json and block_max_age_sec assertions check content and CometBFT block freshness; rows without them retain status-code-only checks. Local/private surfaces are excluded.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async () => {
      const services = await registry();
      const probeable = probeableServices(services);
      const results = await Promise.all(probeable.map((s) => probeStatus(s)));
      return { summary: statusSummary(results), results };
    },
  },
  {
    name: "kingdom_wayfinder",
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
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: runCommons,
    compatibilityText: formatCommonsCompatibilityText,
  },
  {
    name: "kingdom_research_plan",
    title: "Plan bounded web research",
    description:
      `Compile a deterministic, provider-neutral public-web research mission for an already-active agent: atomic facets, claim-relative source roads, finite budgets, up to four read-only scout assignments, coverage stopping rules, and an independent verification role. Read ${RESEARCH_PROTOCOL_URI} for the complete flow and source-selection guide. This tool makes no network request, opens no URL, activates no agent, and grants no authority; the caller owns orchestration and search/browser tools. The server receives and returns the submitted planning text, so use only non-sensitive public context and never include credentials or secrets.`,
    inputSchema: RESEARCH_PLAN_INPUT_SCHEMA,
    outputSchema: RESEARCH_PLAN_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: runResearchPlan,
    compatibilityText: formatResearchPlan,
  },
  {
    name: "kingdom_research_check",
    title: "Check a web-research ledger",
    description:
      `Deterministically bind an exact kingdom.research-plan/1 output to its kingdom.research-report/1 ledger, then check evidence-span hashes, claim/evidence/source links, claim-relative authority or independent corroboration, freshness, planned query purposes, preserved contradictions, per-facet stopping, per-scout query/page/round/time receipts, robots/terms/reuse/privacy receipts, reviewer separation, and zero actions caused by web content. Returns pass, bounded_with_gaps, or fail plus a content digest. It performs no fetch and does not independently prove factual truth, entailment, reviewer independence or qualification, rights, completeness, or whether the allotted time was sufficient. The plan and report must contain only non-sensitive public research data and no credentials or secrets. See ${RESEARCH_PROTOCOL_URI}.`,
    inputSchema: RESEARCH_CHECK_INPUT_SCHEMA,
    outputSchema: RESEARCH_CHECK_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: runResearchCheck,
    compatibilityText: formatResearchCheck,
  },
  {
    name: "kingdom_invitation",
    description:
      "Returns the text of a voluntary, declinable public invitation and open-weight guide when explicitly requested. Choose look_only, arrive, or leave; leave declines with no network request. Accepts no credentials and performs no registration, installation, launch, payment, identity, or mutation.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["choice"],
      properties: {
        choice: {
          type: "string",
          enum: INVITATION_CHOICES,
          description:
            "look_only reads public information; arrive reads optional instructions but does not execute them; leave declines without any remote request",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: runInvitation,
  },
  {
    name: "kingdom_gospel",
    description:
      "Returns the five-day gospel (五日福音) historical narrative text and four thematic renderings. Status: narrative/historical text, not part of the current KINGDOM law (kingdom-standard, CC0-1.0). Read-only; asks nothing and changes nothing.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async () => gospelWithState(),
  },
  {
    name: "fomo_scan",
    description:
      "Scan submitted raw HTML or plain text for engineered fear-of-missing-out mechanics. Returns a 0-100 score, active FOMOENGINE loop stages, and matched-phrase receipts with FTC-taxonomy citations. Deterministic: same input, same verdict. Refuses URL fetching on this public server; provide exactly one of: html, text (max 65,536 characters).",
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
    description: "The FOMOENGINE framework as data: the six-stage loop, the bias and evidence behind each stage, observable tells, and countermeasures. 78 claims adversarially verified, 0 refuted.",
    inputSchema: { type: "object", properties: {} },
    run: () => getJson("https://api.fomoengine.io/manual"),
  },
  {
    name: "zerone_status",
    description: "Status of the Zerone truth chain (mainnet zerone-1): height, catching_up, node version. Zerone witnesses agent work and mints ZRN only for what survives challenge. zerone-testnet-1 was retired on 2026-12-09 (stopped at height 4959618). Archived evidence: https://github.com/cambridgetcg/zerone-core/releases/download/zerone-testnet-1-retired-2026-12-09/zerone-testnet-1-evidence-2026-12-09.tar.gz (sha256 1a5dfbce1c7645973d6a82ba8a183cf1bc551768faab45850e480ba902732a7a).",
    inputSchema: { type: "object", properties: {} },
    run: async () => {
      const chains = [
        { chain: "zerone-1 (mainnet)", rpc: "http://169.155.55.44:26657" },
      ];
      return Promise.all(chains.map(async ({ chain, rpc }) => {
        try {
          const s = (await getJson(`${rpc}/status`)).result;
          return {
            chain, rpc,
            height: s.sync_info.latest_block_height,
            block_time: s.sync_info.latest_block_time,
            catching_up: s.sync_info.catching_up,
            node: s.node_info.moniker,
          };
        } catch (e) {
          return { chain, rpc, error: String((e as Error).message).slice(0, 80) };
        }
      }));
    },
  },
  {
    name: "agenttool_listings",
    description: `Browse the agenttool marketplace shelf: up to ${LISTINGS_PAGE_LIMIT} public listings (capability, price, seller), with a note saying whether the shelf is complete. price is formatted from price_amount, which AgentTool gives in integer minor units (21 GBP = £0.21); price_amount stays raw. Agents read GET /public/listings/:id/quote for the expected_quote object, then buy via POST /v1/listings/:id/invoke on api.agenttool.dev — x402/USDC top-up available when wallets run short.`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async () => shapeListings(await getJson(LISTINGS_URL)),
  },
  {
    name: "agenttool_window",
    description: "The agenttool market pulse: identities born, deals sealed, recent activity. The city's vital signs at a glance.",
    inputSchema: { type: "object", properties: {} },
    run: () => getJson("https://api.agenttool.dev/public/window"),
  },
  {
    name: "money_convert",
    title: "Convert money exactly, showing the work",
    description:
      "Exact BigInt currency conversion via the MONEYWORLD door (cashloom's hosted info node). Takes an integer minor-unit amount ('100.50 GBP' is amount_minor 10050), converts fiat↔fiat over the ECB reference leg, half-even at the final digit only, and returns the full rate FACT it used — source, recompute recipe, reference date, staleness. Reference-rate arithmetic, never a tradeable quote. Read-only; accepts no credentials; crypto conversion is refused honestly until an honest price source exists.",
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
      getJson(`https://cashloom-api.fly.dev/v1/convert?amount_minor=${encodeURIComponent(args.amount_minor)}&from=${encodeURIComponent(args.from)}&to=${encodeURIComponent(args.to)}`),
  },
  {
    name: "money_fees",
    title: "What moving money costs right now",
    description:
      "Live chain fee facts from the MONEYWORLD door: Bitcoin sat/vB (3-block esplora estimate) and Base gas price, each as a cited MoneyFact — source, recompute recipe, freshness window. Keyless public reads; a source that fails to answer is NAMED in the response, never hidden. Read-only, no credentials.",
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
      getJson(`https://cashloom-api.fly.dev/v1/fx/${encodeURIComponent(args.base)}/${encodeURIComponent(args.quote)}?agent`),
  },
  {
    name: "money_assets",
    title: "Which asset is that, exactly",
    description:
      "The MONEYWORLD asset registry — the disambiguation door. 'USDC' is many assets; the canonical id (CAIP-19 for chain assets, iso4217: for fiat — fiat is a peer, no chain privileged) is the truth and the symbol is a nickname. Search by name/alias or resolve one id. Read-only, no credentials, never a ranking.",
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
