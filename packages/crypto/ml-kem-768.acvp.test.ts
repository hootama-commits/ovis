import { describe, expect, it } from "bun:test";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import rootPackage from "../../package.json";
import fixture from "./fixtures/acvp-ml-kem-768.json";
import { KEM_CIPHERTEXT_BYTES } from "./vendor/paseo-e2ee/noise/index.ts";

type Test = { tcId: number; d?: string; z?: string; ek?: string; dk?: string; m?: string; c?: string; k?: string; testPassed?: boolean };
type Fn = "keyGen" | "encapsulation" | "decapsulation" | "encapsulationKeyCheck" | "decapsulationKeyCheck";
const groups = (fixture as { groups: { function: string; tests: Test[] }[] }).groups;
const fromHex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex").toUpperCase();
const of = (fn: Fn): Test[] => groups.filter((group) => group.function === fn).flatMap((group) => group.tests);
const accepts = (run: () => unknown): boolean => {
  try {
    run();
    return true;
  } catch {
    return false;
  }
};

function failures(fn: Fn, tests: Test[]): number[] {
  return tests.filter((t) => {
    try {
      switch (fn) {
        case "keyGen": {
          const { publicKey, secretKey } = ml_kem768.keygen(fromHex(t.d! + t.z!));
          return hex(publicKey) !== t.ek || hex(secretKey) !== t.dk;
        }
        case "encapsulation": {
          const { cipherText, sharedSecret } = ml_kem768.encapsulate(fromHex(t.ek!), fromHex(t.m!));
          return hex(cipherText) !== t.c || hex(sharedSecret) !== t.k;
        }
        case "decapsulation":
          return hex(ml_kem768.decapsulate(fromHex(t.c!), fromHex(t.dk!))) !== t.k;
        case "encapsulationKeyCheck":
          return accepts(() => ml_kem768.encapsulate(fromHex(t.ek!))) !== t.testPassed;
        case "decapsulationKeyCheck":
          return accepts(() => ml_kem768.decapsulate(new Uint8Array(KEM_CIPHERTEXT_BYTES), fromHex(t.dk!))) !== t.testPassed;
      }
    } catch {
      return true;
    }
  }).map((t) => t.tcId);
}

// NIST ACVP-Server vectors for FIPS 203 (source and terms in THIRD_PARTY_NOTICES.md), cut by scripts/acvp-ml-kem-fixture.ts.
describe("NIST ACVP ML-KEM-768 against @noble/post-quantum", () => {
  const COUNTS: [Fn, number][] = [
    ["keyGen", 25], ["encapsulation", 25], ["decapsulation", 10], ["encapsulationKeyCheck", 10], ["decapsulationKeyCheck", 10],
  ];
  for (const [fn, count] of COUNTS) {
    it(`${fn}: all ${count} vectors`, () => {
      const tests = of(fn);
      expect(tests).toHaveLength(count);
      expect(failures(fn, tests)).toEqual([]);
    });
  }

  it("reports exactly the planted vector whose expected shared secret has one byte changed", () => {
    const tests = of("encapsulation");
    const target = tests[7]!;
    const k = fromHex(target.k!);
    k[0] = k[0]! ^ 0x01;
    const planted = { ...target, k: hex(k) };
    expect(failures("encapsulation", tests.map((t) => t === target ? planted : t))).toEqual([target.tcId]);
  });
});

it("pins @noble/post-quantum to exactly 0.7.1", () => {
  expect(rootPackage.dependencies["@noble/post-quantum"]).toBe("0.7.1");
});
