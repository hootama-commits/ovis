import { describe, expect, it } from "bun:test";
import { flaggedBySuite } from "./ci-flakes.ts";

/**
 * A synthetic ceiling, not GitHub's published limit: the fake refuses a query that asks for more connection nodes than
 * this, as GitHub refused the 20 x 100 x (1 + 15) one on run 48888165593.
 */
const FAKE_NODE_LIMIT = 2_000;
/** What one query of the scan may ask for: 4 suites x 25 check runs x (1 + 15 annotations). */
const QUERY_NODE_BOUND = 1_600;
/** The query shape that failed, kept to show the fake refuses it. */
const OLD_QUERY = "query($ids: [ID!]!) { nodes(ids: $ids) { ... on CheckSuite { checkRuns(first: 100, filterBy: {checkType: ALL}) { nodes { databaseId annotations(first: 15) { totalCount nodes { title } } } } } } }";
const FLAKY = { title: "Flaky browser script: scripts/x-regression.ts" };
const OTHER = { title: "Node.js 20 actions are deprecated" };

interface FakeRun { readonly databaseId: number; readonly annotations: readonly { title: string }[] }
interface PageInfo { readonly hasNextPage: boolean; readonly endCursor?: string | null }

/** The connection nodes a query asks for: each connection's `first:` (or `ids:` list) times the nodes of the connections around it. */
function requestedNodes(query: string, variables: ReadonlyMap<string, string[]>): number {
  let total = 0;
  let pending = 1;
  const scale = [1];
  for (const token of query.matchAll(/\w+\s*\(([^)]*)\)|[{}]/g)) {
    if (token[0] === "{") scale.push(scale.at(-1)! * pending);
    if (token[0] === "{" || token[0] === "}") {
      if (token[0] === "}") scale.pop();
      pending = 1;
      continue;
    }
    const first = /\bfirst:\s*(\d+)/.exec(token[1]!)?.[1];
    const ids = /\bids:\s*\$(\w+)/.exec(token[1]!)?.[1];
    pending = first !== undefined ? Number(first) : ids !== undefined ? variables.get(ids)?.length ?? 0 : 1;
    if (first !== undefined || ids !== undefined) total += scale.at(-1)! * pending;
  }
  return total;
}

interface FakeOptions {
  /** Replaces a suite's page info as sent: `undefined` leaves it out of the answer. */
  readonly pageInfo?: (suite: string, info: PageInfo) => PageInfo | null | undefined;
  /** Requests past this fail the call, so a scan that pages without end fails instead of hanging. */
  readonly maxRequests?: number;
}

/** `gh api graphql` against check suites held in memory: a query over FAKE_NODE_LIMIT fails as GitHub's did, others get cursor pages. */
function fakeGraphql(suites: ReadonlyMap<string, readonly FakeRun[]>, { pageInfo = (_, info) => info, maxRequests = 50 }: FakeOptions = {}) {
  const asked: number[] = [];
  const api = async (args: string[]): Promise<string> => {
    if (asked.length >= maxRequests) throw new Error(`more than ${maxRequests} requests`);
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    const variables = new Map<string, string[]>();
    let query = "";
    for (let index = 2; index < args.length; index += 2) {
      expect(args[index]).toBe("-f");
      const [, key, value] = /^([^=]+?)(?:\[\])?=(.*)$/s.exec(args[index + 1]!)!;
      if (key === "query") query = value!;
      else variables.set(key!, [...variables.get(key!) ?? [], value!]);
    }
    const nodes = requestedNodes(query, variables);
    asked.push(nodes);
    if (nodes > FAKE_NODE_LIMIT) throw new Error("GraphQL: Resource limits for this query exceeded.");
    const data: Record<string, unknown> = {};
    for (const [, alias, id, first, after, annotations] of query.matchAll(/(\w+): node\(id: \$(\w+)\) \{ \.\.\. on CheckSuite \{ checkRuns\(first: (\d+), after: \$(\w+)[^)]*\) \{ pageInfo \{ hasNextPage endCursor \} nodes \{ databaseId annotations\(first: (\d+)\)/g)) {
      const suite = variables.get(id!)![0]!;
      const runs = suites.get(suite);
      if (runs === undefined) { data[alias!] = null; continue; }
      const cursor = variables.get(after!)?.[0];
      expect(cursor === undefined || /^cursor:\d+$/.test(cursor)).toBe(true);
      const start = Number(cursor?.replace("cursor:", "") ?? 0);
      const page = runs.slice(start, start + Number(first));
      const info = pageInfo(suite, { hasNextPage: start + page.length < runs.length, endCursor: page.length > 0 ? `cursor:${start + page.length}` : null });
      data[alias!] = {
        checkRuns: {
          ...(info === undefined ? {} : { pageInfo: info }),
          nodes: page.map((run) => ({ databaseId: run.databaseId, annotations: { totalCount: run.annotations.length, nodes: run.annotations.slice(0, Number(annotations)) } })),
        },
      };
    }
    return JSON.stringify({ data });
  };
  return { api, asked };
}

const runs = (from: number, count: number, flaky: ReadonlySet<number> = new Set()): FakeRun[] =>
  Array.from({ length: count }, (_, index) => ({ databaseId: from + index, annotations: flaky.has(from + index) ? [OTHER, FLAKY] : [OTHER] }));
const flags = (list: readonly FakeRun[]): [number, boolean][] => list.map((run) => [run.databaseId, run.annotations.includes(FLAKY)]);
const sorted = (map: ReadonlyMap<number, boolean>): [number, boolean][] => [...map].sort(([a], [b]) => a - b);

describe("flaggedBySuite", () => {
  it("pages through every check suite's check runs in queries of at most 1,600 nodes", async () => {
    const suites = new Map<string, readonly FakeRun[]>([
      // more check runs than one page holds (and more than the 100 one query used to read), a warning on the last page
      ["S_big", runs(1_000, 130, new Set([1_001, 1_129]))],
      ["S_small", runs(2_000, 3, new Set([2_002]))],
      // more annotations than a page reads and no warning among them: left to REST
      ["S_crowded", [{ databaseId: 3_000, annotations: Array.from({ length: 40 }, () => OTHER) }, ...runs(3_001, 2)]],
      ["S_clean", runs(4_000, 5)],
      ["S_more", runs(5_000, 30, new Set([5_029]))],
      ["S_last", runs(6_000, 1, new Set([6_000]))],
    ]);
    const { api, asked } = fakeGraphql(suites);
    const flagged = await flaggedBySuite([...suites.keys(), "S_gone"], api);

    const expected = [...suites.values()].flatMap(flags).filter(([job]) => job !== 3_000).sort(([a], [b]) => a - b);
    expect(sorted(flagged)).toEqual(expected);
    expect(asked.length).toBeGreaterThan(1);
    for (const nodes of asked) expect(nodes).toBeLessThanOrEqual(QUERY_NODE_BOUND);
    expect(requestedNodes(OLD_QUERY, new Map([["ids", Array.from({ length: 20 }, (_, index) => `S_${index}`)]]))).toBeGreaterThan(FAKE_NODE_LIMIT);
  });

  it("keeps a page that has no page info as that suite's last and reads the other suites to the end", async () => {
    const suites = new Map<string, readonly FakeRun[]>([
      ["S_missing", runs(1_000, 30, new Set([1_003]))],
      ["S_null", runs(2_000, 30, new Set([2_029]))],
      ["S_whole", runs(3_000, 60, new Set([3_059]))],
    ]);
    const { api } = fakeGraphql(suites, { pageInfo: (suite, info) => suite === "S_missing" ? undefined : suite === "S_null" ? null : info });
    const flagged = await flaggedBySuite([...suites.keys()], api);

    expect(sorted(flagged)).toEqual([...flags(runs(1_000, 25, new Set([1_003]))), ...flags(runs(2_000, 25)), ...flags(suites.get("S_whole")!)]);
  });

  it("stops paging a suite whose cursor does not move on and leaves its other jobs to REST", async () => {
    const suites = new Map<string, readonly FakeRun[]>([
      ["S_stuck", runs(1_000, 60, new Set([1_002]))],
      ["S_cycle", runs(2_000, 80)],
      ["S_nocursor", runs(3_000, 30)],
      ["S_whole", runs(4_000, 60, new Set([4_059]))],
    ]);
    const { api } = fakeGraphql(suites, {
      maxRequests: 10,
      pageInfo: (suite, info) =>
        suite === "S_stuck" ? { hasNextPage: true, endCursor: "cursor:25" } :
        suite === "S_cycle" ? { hasNextPage: true, endCursor: info.endCursor === "cursor:50" ? "cursor:0" : info.endCursor ?? null } :
        suite === "S_nocursor" ? { hasNextPage: true } :
        info,
    });
    const flagged = await flaggedBySuite([...suites.keys()], api);

    expect(sorted(flagged)).toEqual([...flags(runs(1_000, 50, new Set([1_002]))), ...flags(runs(2_000, 50)), ...flags(runs(3_000, 25)), ...flags(suites.get("S_whole")!)]);
  });

  it("asks nothing for no check suites", async () => {
    const { api, asked } = fakeGraphql(new Map());
    expect(await flaggedBySuite([], api)).toEqual(new Map());
    expect(asked).toEqual([]);
  });
});
