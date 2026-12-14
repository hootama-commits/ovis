// Cuts packages/crypto/fixtures/acvp-ml-kem-768.json from NIST's ACVP-Server vectors for FIPS 203.
//
//   bun scripts/acvp-ml-kem-fixture.ts                 fetch the six files at COMMIT and write the fixture
//   bun scripts/acvp-ml-kem-fixture.ts --from <dir>    read them from <dir> instead, named <set>-<part>.json
//   ... --check                                        compare with the committed fixture, write nothing
//
// <set> is ML-KEM-keyGen-FIPS203 or ML-KEM-encapDecap-FIPS203, <part> is prompt, expectedResults or
// internalProjection: the files under gen-val/json-files/<set>/ in the ACVP-Server repository.
// The cut keeps the ML-KEM-768 groups of internalProjection.json in their order, and of each test the
// tcId and the fields its function uses, in that order. Every kept value is first checked against
// prompt.json (the inputs) and expectedResults.json (the answers), so the fixture holds what NIST
// publishes as the test and its answer, not only the projection.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const COMMIT = "c719d09ba78c58c8a2083f0967c23fafb2e088bc";
const SOURCE = `https://github.com/usnistgov/ACVP-Server/tree/${COMMIT}/gen-val/json-files`;
const RAW = `https://raw.githubusercontent.com/usnistgov/ACVP-Server/${COMMIT}/gen-val/json-files`;
const OUT = join(import.meta.dir, "../packages/crypto/fixtures/acvp-ml-kem-768.json");
const PARAMETER_SET = "ML-KEM-768";

/** The inputs (from prompt.json) and answers (from expectedResults.json) kept for each function. */
const FIELDS: Record<string, { inputs: string[]; answers: string[] }> = {
  keyGen: { inputs: ["d", "z"], answers: ["ek", "dk"] },
  encapsulation: { inputs: ["ek", "m"], answers: ["c", "k"] },
  decapsulation: { inputs: ["dk", "c"], answers: ["k"] },
  decapsulationKeyCheck: { inputs: ["dk"], answers: ["testPassed"] },
  encapsulationKeyCheck: { inputs: ["ek"], answers: ["testPassed"] },
};

type Test = Record<string, unknown> & { tcId: number };
type Group = { tgId: number; parameterSet?: string; function?: string; tests: Test[] };
type File = { testGroups: Group[] };

const args = process.argv.slice(2);
const from = args.includes("--from") ? args[args.indexOf("--from") + 1] : undefined;
if (args.includes("--from") && !from) throw new Error("--from needs a directory");

async function load(set: string, part: string): Promise<File> {
  if (from) return JSON.parse(readFileSync(join(from, `${set}-${part}.json`), "utf8")) as File;
  const response = await fetch(`${RAW}/${set}/${part}.json`);
  if (!response.ok) throw new Error(`${set}/${part}.json: HTTP ${response.status}`);
  return (await response.json()) as File;
}

async function cut(set: string): Promise<{ function: string; tests: Test[] }[]> {
  const [prompt, expected, projection] = await Promise.all([
    load(set, "prompt"), load(set, "expectedResults"), load(set, "internalProjection"),
  ]);
  const find = (file: File, tgId: number, tcId: number, label: string): Test => {
    const test = file.testGroups.find((group) => group.tgId === tgId)?.tests.find((t) => t.tcId === tcId);
    if (!test) throw new Error(`${set} ${label}: no tgId ${tgId} tcId ${tcId}`);
    return test;
  };
  return projection.testGroups.filter((group) => group.parameterSet === PARAMETER_SET).map((group) => {
    const fn = group.function ?? "keyGen";
    const fields = FIELDS[fn];
    if (!fields) throw new Error(`${set}: unknown function ${fn}`);
    return {
      function: fn,
      tests: group.tests.map((test) => {
        const kept: Test = { tcId: test.tcId };
        for (const [file, names] of [[prompt, fields.inputs], [expected, fields.answers]] as const) {
          const published = find(file, group.tgId, test.tcId, file === prompt ? "prompt" : "expectedResults");
          for (const name of names) {
            if (published[name] !== test[name]) throw new Error(`${set} tcId ${test.tcId}: ${name} differs from the published file`);
            kept[name] = test[name];
          }
        }
        return kept;
      }),
    };
  });
}

const groups = [...await cut("ML-KEM-keyGen-FIPS203"), ...await cut("ML-KEM-encapDecap-FIPS203")];
const text = JSON.stringify({ source: SOURCE, commit: COMMIT, parameterSet: PARAMETER_SET, groups });
const counts = groups.map((group) => `${group.function} ${group.tests.length}`).join(", ");
if (args.includes("--check")) {
  if (readFileSync(OUT, "utf8") !== text) throw new Error(`${OUT} differs from the cut: run without --check to rewrite it`);
  console.log(`acvp-ml-kem-768.json matches the cut (${text.length} bytes; ${counts})`);
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT} (${text.length} bytes; ${counts})`);
}
