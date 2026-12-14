import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROBE = join(import.meta.dir, "flake-ledger-probe.sh");
const dir = mkdtempSync(join(tmpdir(), "flake-ledger-probe-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// a gh that answers the probe's two questions as FAKE_JOBS and the FAKE_TITLES file say; "fail" makes that call fail
// (the titles are a file: one environment string holds at most 128 KiB)
const titlesFile = join(dir, "titles");
writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$2" in
  */jobs*) [ "$FAKE_JOBS" = fail ] && exit 1; printf '%s\\n' $FAKE_JOBS ;;
  */annotations*) [ "$(head -c 4 "${titlesFile}")" = fail ] && exit 1; cat "${titlesFile}" ;;
esac
`, { mode: 0o755 });

async function probe(run: Record<string, string>, fake: { jobs?: string; titles?: string } = {}): Promise<string> {
  writeFileSync(titlesFile, `${fake.titles ?? "Flaky browser script"}\n`);
  const child = Bun.spawn(["bash", PROBE], {
    env: {
      PATH: `${dir}:${process.env["PATH"]}`, REPO: "o/r", RUN_ID: "7", RUN_ATTEMPT: "1", RUN_EVENT: "pull_request", RUN_CONCLUSION: "success", RUN_NAME: "CI",
      FAKE_JOBS: fake.jobs ?? "11 12", ...run,
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code).toBe(0);
  return out.trim();
}

describe("the flake ledger's first look", () => {
  it("skips a green first attempt only when it read every job's warnings and none is a record", async () => {
    expect(await probe({})).toBe("found=false");
    expect(await probe({}, { titles: "Flaky test recorded" })).toBe("found=true");
    expect(await probe({}, { titles: "Flaky test in the merge queue" })).toBe("found=true");
    expect(await probe({}, { titles: ["Flaky test recorded", ...Array.from({ length: 20_000 }, (_, n) => `other warning ${n}`)].join("\n") })).toBe("found=true");
  });

  it("records when it cannot tell: the jobs or a job's warnings could not be read, or a job id is not a number", async () => {
    expect(await probe({}, { jobs: "fail" })).toBe("found=true");
    expect(await probe({}, { titles: "fail" })).toBe("found=true");
    expect(await probe({}, { jobs: "11 x" })).toBe("found=true");
  });

  it("always records a merge queue run, a failed run, a rerun and a soak run", async () => {
    const runs: Record<string, string>[] = [{ RUN_EVENT: "merge_group" }, { RUN_CONCLUSION: "failure" }, { RUN_ATTEMPT: "2" }, { RUN_NAME: "Soak" }];
    for (const run of runs) expect(await probe(run)).toBe("found=true");
  });
});
