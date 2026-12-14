/** The cross-PR release gates (scripts/release-gates.json): their format, and the checks a release and main's tree make with them. */
export const GATES_FILE = "scripts/release-gates.json";
type Half = { path: string; contains: string };
/**
 * `pending` names the issue whose pull request lands the rest, and the day it must have landed by: main may hold the
 * first half alone until then, a release may not. Like a browser quarantine it ends at most PENDING_GATE_MAX_DAYS ahead,
 * so a stalled rest fails main instead of hiding. `applies` names the artifact kinds that carry the gate's halves: a
 * workflow that publishes outside a release checks only the gates that apply to a kind it ships, and a gate without it
 * applies to every kind. A release ships every kind, so it checks every gate.
 */
export type Gate = { id: string; what: string; when: Half; requires: Half[]; pending?: { issue: number; until: string }; applies?: ArtifactKind[] };
export const PENDING_GATE_MAX_DAYS = 30;

export const ARTIFACT_KINDS = ["relay", "site", "host", "bridge", "desktop", "mobile"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
const kindList = (value: unknown): value is ArtifactKind[] =>
  Array.isArray(value) && value.length > 0 && value.every((kind) => (ARTIFACT_KINDS as readonly unknown[]).includes(kind)) && new Set(value).size === value.length;

/** `--artifact`'s value: a comma-separated list of known kinds, each once. */
export function readArtifactKinds(text: string): ArtifactKind[] {
  const kinds = text.split(",");
  if (!kindList(kinds)) throw new Error(`--artifact takes the kinds a workflow ships, comma-separated and each once, from ${ARTIFACT_KINDS.join(", ")}: got "${text}".`);
  return kinds;
}

/** The gates that apply to at least one of `kinds`. */
export const gatesFor = (gates: readonly Gate[], kinds: readonly ArtifactKind[]): Gate[] =>
  gates.filter((gate) => gate.applies === undefined || gate.applies.some((kind) => kinds.includes(kind)));

/** Each gate whose `when` half the tree holds and whose `requires` halves it does not all hold, as one problem. */
export function gateProblems(read: (path: string) => string | null, gates: readonly Gate[]): string[] {
  const holds = (half: Half) => read(half.path)?.includes(half.contains) ?? false;
  return gates.flatMap((gate) => {
    if (!holds(gate.when)) return [];
    const missing = gate.requires.filter((half) => !holds(half));
    return missing.length ? [`Release gate ${gate.id}: ${gate.what} ${gate.when.path} holds "${gate.when.contains}", but ${missing.map((half) => `${half.path} lacks "${half.contains}"`).join(" and ")}. Land the missing half first (${GATES_FILE}).`] : [];
  });
}

/** gateProblems as main must keep them: a pending gate's first half may wait there for its rest, until its end date. */
export function treeGateProblems(read: (path: string) => string | null, gates: readonly Gate[], today = new Date().toISOString().slice(0, 10)): string[] {
  const limit = new Date(Date.parse(`${today}T00:00:00Z`) + PENDING_GATE_MAX_DAYS * 86_400_000).toISOString().slice(0, 10);
  const ends = gates.flatMap(({ id, pending }) => {
    if (pending === undefined) return [];
    if (pending.until < today) return [`Release gate ${id}: pending on #${pending.issue} ran out after ${pending.until}. Land the rest, or move the date at most ${PENDING_GATE_MAX_DAYS} days ahead (${GATES_FILE}).`];
    return pending.until > limit ? [`Release gate ${id}: pending until ${pending.until} is more than ${PENDING_GATE_MAX_DAYS} days ahead (${limit} at most).`] : [];
  });
  return [...ends, ...gateProblems(read, gates.filter((gate) => gate.pending === undefined))];
}

// a release candidate must carry its gates: a lost file would turn every gate off without a word
export const missingGates = (): never => { throw new Error(`${GATES_FILE} is missing: a release reads its cross-PR gates from it. Restore it (an empty list is {"gates": []}).`); };

export function readGates(text: string): Gate[] {
  const gates = (JSON.parse(text) as { gates?: unknown }).gates;
  const half = (value: unknown): value is Half => !!value && typeof (value as Half).path === "string" && typeof (value as Half).contains === "string" && (value as Half).contains !== "";
  const day = (value: unknown): boolean => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  const pending = (value: unknown): boolean => value === undefined || (!!value && Number.isInteger((value as { issue: unknown }).issue) && (value as { issue: number }).issue > 0 && day((value as { until: unknown }).until) && Object.keys(value).length === 2);
  if (!Array.isArray(gates) || !gates.every((gate) => gate && typeof gate.id === "string" && typeof gate.what === "string" && half(gate.when) && Array.isArray(gate.requires) && gate.requires.length > 0 && gate.requires.every(half) && pending(gate.pending) && (gate.applies === undefined || kindList(gate.applies)))) {
    throw new Error(`${GATES_FILE}: every gate needs an id, what, a when half and at least one requires half, each a path and a non-empty "contains"; a pending mark, if any, is { issue, until } with an issue number and a YYYY-MM-DD date; applies, if any, lists artifact kinds from ${ARTIFACT_KINDS.join(", ")}, each once`);
  }
  return gates as Gate[];
}
