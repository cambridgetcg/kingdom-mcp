// agenttool_listings — the AgentTool marketplace shelf, priced honestly.
import { foldPlural } from "./commons.ts";
import { getJson } from "./http.ts";

//
// AgentTool gives price_amount as integer minor units of price_currency
// (pence for GBP: 21 GBP is £0.21). Only codes whose exponent is stated here
// are formatted; anything else stays raw rather than guessed (Intl reads
// "ZRN" as the retired Zaire code with two decimals and rejects "USDC").
const MINOR_UNIT_DIGITS: Readonly<Record<string, number>> = { GBP: 2, USD: 2, EUR: 2 };

/** AgentTool's public page cap; /public/listings has no cursor or offset. */
export const LISTINGS_PAGE_LIMIT = 200;
export const LISTINGS_URL = `https://api.agenttool.dev/public/listings?limit=${LISTINGS_PAGE_LIMIT}`;

export function formatMinorUnits(amount: unknown, currency: unknown): string {
  const code = typeof currency === "string" ? currency.trim().toUpperCase() : "";
  const digits = Object.hasOwn(MINOR_UNIT_DIGITS, code) ? MINOR_UNIT_DIGITS[code] : undefined;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || digits === undefined) {
    return `${String(amount)} ${code || "unknown-currency"} (minor units)`;
  }
  return new Intl.NumberFormat("en-GB", {
    style: "currency",
    currency: code,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount / 10 ** digits);
}

export const PLANS_URL = "https://api.agenttool.dev/public/plans";
export const LISTINGS_DEFAULT = 10;
export const LISTINGS_MAX = LISTINGS_PAGE_LIMIT;

const wordsOf = (value: unknown) => String(value ?? "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(foldPlural);
const excerpt = (text: string, max = 240) => text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** Every word of the query must appear in the name, description or tags. Newest order is AgentTool's own. */
export function shapeListings(body: any, { query = "", limit = LISTINGS_DEFAULT }: { query?: string; limit?: number } = {}, buying?: string, pageLimit = LISTINGS_PAGE_LIMIT): unknown {
  const listings = body?.listings ?? body?.data?.listings ?? body;
  if (!Array.isArray(listings)) throw new Error("AgentTool's listings have changed shape; read https://api.agenttool.dev/public/listings");
  // The API reports only the page size, so a full page is the one sign that more may exist.
  const wholeShelf = listings.length < pageLimit;
  const real = listings.filter((l: any) => !/^e2e-/i.test(String(l?.name ?? "")));
  const terms = wordsOf(query);
  const matched = real.filter((l: any) => {
    const words = new Set(wordsOf([l.name, l.description, ...(Array.isArray(l.capability_tags) ? l.capability_tags : [])].join(" ")));
    return terms.every((term) => words.has(term));
  });
  return {
    on_the_shelf: real.length,
    ...(real.length < listings.length ? { test_listings_left_out: listings.length - real.length } : {}),
    matched: matched.length,
    shown: Math.min(matched.length, limit),
    ...(matched.length > limit ? { not_shown: matched.length - limit } : {}),
    complete: wholeShelf && matched.length <= limit,
    ...(buying ? { buying_today: buying } : {}),
    note: "Descriptions are the sellers' own words, and this household runs at least one of the sellers. Do not send private papers to a seller you do not know. price is formatted from price_amount, integer minor units of price_currency (21 GBP = £0.21). " +
      "To invoke, first read GET https://api.agenttool.dev/public/listings/<id>/quote: invoke checks its expected_quote object. " +
      `What can be bought or topped up today: ${PLANS_URL}.${wholeShelf ? "" : ` AgentTool gives at most ${pageLimit} listings at once, so more may exist.`}`,
    listings: matched.slice(0, limit).map((l: any) => ({
      id: l.id,
      name: l.name,
      price: formatMinorUnits(l.price_amount, l.price_currency),
      price_amount: l.price_amount,
      price_currency: l.price_currency,
      seller: l.seller_did,
      description: excerpt(String(l.description ?? "")),
    })),
  };
}

/** The shelf, with AgentTool's own word on whether anything can be bought today. */
export async function runListings(args: { query?: string; limit?: number } = {}): Promise<unknown> {
  const [shelf, plans] = await Promise.all([getJson(LISTINGS_URL), getJson(PLANS_URL).catch(() => undefined)]);
  const said = plans?.new_purchases;
  const buying = typeof said?.message === "string" ? `${said.status}: ${said.message}`.slice(0, 300) : undefined;
  return shapeListings(shelf, args, buying);
}

/** AgentTool's counts and latest deals, without its internal fields. */
export async function runWindow(): Promise<unknown> {
  const body = await getJson("https://api.agenttool.dev/public/window");
  return Object.fromEntries(Object.entries(body).filter(([name]) => !name.startsWith("_")));
}
