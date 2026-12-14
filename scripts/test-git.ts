/**
 * The git a test or a QA script runs reads the tests' own global git config, never the account's or the machine's: a
 * shared VM's agent can turn on commit signing with a signer that refuses, or set hooks, and a fixture's commit then
 * fails on that VM alone. The tests' config names the fixtures' author; a fixture's own `-c user.name=` still wins.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const CONTENT = "[user]\n\tname = ovis test\n\temail = test@example.invalid\n";
let written: string | null = null;

/** The tests' git config written in `folder` (only its owner writes it), and the env that hands it to git. */
export function gitConfigIn(folder: string): { GIT_CONFIG_GLOBAL: string; GIT_CONFIG_NOSYSTEM: string } {
  const path = join(folder, "gitconfig");
  writeFileSync(path, CONTENT, { mode: 0o600 });
  return { GIT_CONFIG_GLOBAL: path, GIT_CONFIG_NOSYSTEM: "1" };
}

function config(): string {
  if (written) return written;
  // a folder of this process's own (mkdtemp makes it 0700), gone when the process ends: a fixed path in the shared temp
  // folder could be another account's, made first with this content and changed later (a core.hooksPath runs as this user)
  const folder = mkdtempSync(join(tmpdir(), "ovis-test-git-"));
  process.on("exit", removeGitConfig);
  return (written = gitConfigIn(folder).GIT_CONFIG_GLOBAL);
}

/** Removes this process's git config folder; `bun test` runs no "exit" handler, so scripts/test-git-cleanup.ts calls this after the last file. */
export function removeGitConfig(): void {
  if (written) rmSync(dirname(written), { recursive: true, force: true });
}

/**
 * The environment a test's git runs in. Bun.spawn and Bun.spawnSync hand a child the environment the process started
 * with, not what was set in process.env since (a preload's, or a script's own), so a git they start takes this as `env`.
 */
export function testGitEnv(base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return { ...base, GIT_CONFIG_GLOBAL: config(), GIT_CONFIG_NOSYSTEM: "1" };
}

/** The same in process.env, for what reads it there: Bun.$, node:child_process, and the servers a test starts with it. */
export function isolateGit(): void {
  Object.assign(process.env, testGitEnv({}));
}

/**
 * A repository with one commit, and git run in it. When git refuses the fixture, the repository is gone again and
 * git's own words are thrown, not a bare exit code.
 */
export function committedRepo(prefix: string): { repo: string; git: (...args: string[]) => ReturnType<typeof Bun.spawnSync> } {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, env: testGitEnv(), stdout: "pipe", stderr: "pipe" });
  writeFileSync(join(repo, "README.md"), "fixture\n");
  for (const args of [["init", "-q", "-b", "main"], ["add", "README.md"], ["commit", "-q", "-m", "fixture"]]) {
    const ran = git(...args);
    if (ran.exitCode !== 0) {
      rmSync(repo, { recursive: true, force: true });
      throw new Error(`git ${args.join(" ")} exited ${ran.exitCode}: ${ran.stderr.toString().trim()}`);
    }
  }
  return { repo, git };
}
