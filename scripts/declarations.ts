// How the native TypeScript compiler runs, and the declaration build the type-aware lint rules read: typecheck.ts
// runs it first, and lint.ts runs it again in a checkout of the ratchets' base to lint the base as it was.
import { availableParallelism } from "node:os";

/**
 * Native TypeScript uses Go's GC. Trade RAM for CPU: no proportional collection, only a memory limit (a check peaks
 * near 1.7 GiB, so it rarely collects; 12 runs measured 14% less CPU than GOGC=400). Bound its scheduler width on large
 * hosts. Caller settings stay in force.
 */
export const tscEnv = (env: Record<string, string | undefined> = process.env): Record<string, string | undefined> => ({
  ...env,
  GOGC: env["GOGC"] ?? "off",
  GOMEMLIMIT: env["GOMEMLIMIT"] ?? "8GiB",
  GOMAXPROCS: env["GOMAXPROCS"] ?? String(Math.min(32, availableParallelism())),
});

export const TSC = [process.execPath, "--bun", "tsc"];

/** Each environment's composite project, built with `tsc -b` into .tsbuild/: declarations only. */
export const DECLARATION_BUILD = ["-b", "tsconfig.build.json", "--emitDeclarationOnly"];

/** The projects typecheck.ts checks with `tsc -p` after the declaration build, each with its .tsbuild/ info name. */
export const TYPECHECK_PROJECTS = [["tsconfig.json", "base"], ["tsconfig.tools.json", "tools"]] as const;
