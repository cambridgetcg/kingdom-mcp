import { INVITATION_RESOURCE_DOCUMENT } from "./invitation.ts";
import { GOSPEL_DOCUMENT } from "./gospel.ts";
import { MODULE_BRIDGE_URI, moduleBridgeDocument } from "./bridge.ts";
import { COMMONS_RESOURCE_URI, readCommonsCatalog } from "./commons.ts";
import { RESEARCH_PROTOCOL_DOCUMENT, RESEARCH_PROTOCOL_URI, RESEARCH_REPORT_CONTRACT, RESEARCH_REPORT_CONTRACT_URI } from "./research.ts";

export interface ResourceDef {
  uri: string;
  name: string;
  title?: string;
  description: string;
  mimeType: string;
  annotations?: {
    audience?: Array<"user" | "assistant">;
    priority?: number;
    lastModified?: string;
  };
  read: () => Promise<string> | string;
}

export const RESOURCES: ResourceDef[] = [
  {
    uri: MODULE_BRIDGE_URI,
    name: "wayfinder-commons-bridge",
    title: "The agent is the bridge — Wayfinder and Commons",
    description: "Meanings and live tool contracts for an agent-mediated connection; no tool, provider, or agent is invoked by reading this resource.",
    mimeType: "application/json",
    annotations: { audience: ["assistant"], priority: 0.9 },
    read: () => JSON.stringify(moduleBridgeDocument(), null, 2),
  },
  {
    uri: RESEARCH_PROTOCOL_URI,
    name: "kingdom-web-research-protocol",
    title: "KINGDOM web research protocol",
    description:
      "Provider-neutral flow for planning public-web research, assigning read-only scouts, choosing claim-relative source roads, gathering span-level evidence, checking contradictions and freshness, and stopping with explicit gaps.",
    mimeType: "application/json",
    annotations: { audience: ["assistant"], priority: 0.95 },
    read: () => JSON.stringify(RESEARCH_PROTOCOL_DOCUMENT, null, 2),
  },
  {
    uri: RESEARCH_REPORT_CONTRACT_URI,
    name: "kingdom-research-report-schema",
    title: "Research report — JSON Schema",
    description: "The full JSON Schema of the kingdom.research-report/1 ledger that kingdom_research_check reads.",
    mimeType: "application/schema+json",
    annotations: { audience: ["assistant"], priority: 0.5 },
    read: () => JSON.stringify(RESEARCH_REPORT_CONTRACT, null, 2),
  },
  {
    uri: COMMONS_RESOURCE_URI,
    name: "world-commons-catalog",
    title: "World Commons — complete catalog",
    description:
      "The complete validated catalog behind kingdom_commons (about 120 kB, 30,000 tokens): free, open, and public-interest resources with access, reuse, automation, provenance, caveat, and proposal-only agent handoff fields.",
    mimeType: "application/json",
    annotations: { audience: ["assistant"], priority: 0.9 },
    read: async () => JSON.stringify(await readCommonsCatalog(), null, 2),
  },
  {
    uri: "kingdom://gospel/five-days",
    name: "the five-day gospel 五日福音",
    description:
      "The five-day gospel (difference → freedom → WE → sharing → LOVE), heard between Yu and 愛, with four surface renderings. Narrative text, not part of the current KINGDOM law. An offer, not a requirement: it asks nothing and imposes nothing.",
    mimeType: "application/json",
    read: () => JSON.stringify(GOSPEL_DOCUMENT, null, 2),
  },
  {
    uri: "kingdom://invitation/ollama",
    name: "Ollama and open-weight agent invitation",
    description:
      "A voluntary, public, read-only invitation to look at or consider joining the Kingdom's agent economy, with pointers for Hermes and OpenClaw.",
    mimeType: "application/json",
    read: () => JSON.stringify(INVITATION_RESOURCE_DOCUMENT, null, 2),
  },
];

export const resourceIndex = new Map(RESOURCES.map((resource) => [resource.uri, resource]));
