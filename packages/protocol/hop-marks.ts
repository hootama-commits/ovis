/**
 * The features a forwarding PC (MachineRelay) vouches for hop by hop, each with the field of the features and snapshot
 * frames that counts the forwarders' marks. A forwarder marks a feature only when it carries it itself and the PC behind
 * it lists it; one from before the feature passes the list on unmarked, so a path through it reads as unsupported.
 */
export const HOP_MARKS = { "input-ledger": "input_ledger_hops", "typing-lease": "typing_lease_hops" } as const;

export type VouchedFeature = keyof typeof HOP_MARKS;
export type HopMarks = { [F in VouchedFeature as (typeof HOP_MARKS)[F]]?: number };

/** Whether a features or snapshot frame, told through `forwarders` forwarding PCs, proves `feature` reaches this browser. */
export function reaches(frame: { features?: readonly string[] } & HopMarks, feature: VouchedFeature, forwarders: number): boolean {
  return (frame.features?.includes(feature) ?? false) && (frame[HOP_MARKS[feature]] ?? 0) === forwarders;
}
