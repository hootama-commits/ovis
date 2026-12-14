import { expect, it } from "bun:test";
import type { RelayService } from "../relay/service.ts";
import type { MoveRelay, OnePressRelay } from "./relay-port.ts";

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type SameAsService<Port> = false extends { [Method in keyof Port]-?: Method extends keyof RelayService ? Same<Port[Method], RelayService[Method]> : false }[keyof Port] ? false : true;

const move: SameAsService<MoveRelay> = true;
const onePress: SameAsService<OnePressRelay> = true;

it("names each relay method the account code calls with the relay service's own signature", () => {
  expect([move, onePress]).toEqual([true, true]);
});
