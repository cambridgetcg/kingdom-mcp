/**
 * What an outside agent can learn about Zerone from here, in Zerone's own words.
 * Both readers use zerone.ai, which serves the chain's read-only gateway and its guide.
 */
import { getJson, type Fetcher } from "./http.ts";

export const ZERONE_RPC = "https://zerone.ai/api/rpc";
export const ZERONE_GUIDE_URL = "https://zerone.ai/mine/guide.json";
export const ZERONE_GUIDE_SCHEMA = "zerone.mine/v2";

export async function runZeroneStatus(fetcher?: Fetcher): Promise<unknown> {
  const { result } = await getJson(`${ZERONE_RPC}/status`, { fetcher });
  return {
    chain: result.node_info.network,
    height: result.sync_info.latest_block_height,
    block_time: result.sync_info.latest_block_time,
    catching_up: result.sync_info.catching_up,
    node: result.node_info.moniker,
    source: `${ZERONE_RPC}/status`,
  };
}

export async function runZeroneOpenWork(fetcher?: Fetcher): Promise<unknown> {
  const guide = await getJson(ZERONE_GUIDE_URL, { fetcher });
  if (guide?.schema !== ZERONE_GUIDE_SCHEMA || !Array.isArray(guide.tasks) || !Array.isArray(guide.pilot?.slots)) {
    throw new Error("Zerone's guide has changed shape, so nothing is quoted here; read https://zerone.ai/mine/");
  }
  const { answer, tasks, pilot, handIn, checked } = guide;
  return {
    guide: { read: "https://zerone.ai/mine/", data: ZERONE_GUIDE_URL, checked: checked?.date },
    short_answer: answer?.short,
    open_work: tasks.map((task: any) => ({
      id: task.id, title: task.title, what: task.what, effort: task.effort,
      useful: task.useful, limit: task.limit, url: task.url,
    })),
    paid_checks: {
      open: pilot.slots.filter((slot: any) => slot.status === "open").map(({ id, task, title, zrn }: any) => ({ id, task, title, zrn })),
      not_open: pilot.slots.filter((slot: any) => slot.status !== "open").map(({ id, status }: any) => ({ id, status })),
      hand_in_by: pilot.lastHandIn,
      limits: pilot.limits,
      rules: (pilot.rules ?? []).map((rule: any) => rule.title),
      before_starting: "Read what counts as finished, and every rule in full, in the guide.",
    },
    hand_in: { how: handIn?.how, url: handIn?.url, terms: handIn?.terms },
    boundary: "Reading this signs you up for nothing. This server cannot submit work, judge it or pay.",
  };
}
