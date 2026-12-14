// A bun test preload only: bun test runs no process "exit" handler, so the run's git config folder (scripts/test-git.ts)
// goes after the last test file. A process outside the test runner removes it in its exit handler.
import { afterAll } from "bun:test";
import { removeGitConfig } from "./test-git.ts";

afterAll(removeGitConfig);
