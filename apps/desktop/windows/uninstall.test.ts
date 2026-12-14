import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The Windows uninstaller's own part (installer.nsh customUnInstall) and the script it runs, read: both run only on Windows. */
const uninstall = /^!macro customUnInstall\n([\s\S]*?)^!macroend/m.exec(readFileSync(join(import.meta.dir, "installer.nsh"), "utf8"))?.[1] ?? "";
const SCRIPT = join(import.meta.dir, "stop-ovis-core.ps1");
const script = existsSync(SCRIPT) ? readFileSync(SCRIPT, "utf8") : "";

/** the script's steps, in the order they must run; a step that refuses (`refuses`) ends the script before the next */
const STEPS = [
  { step: "reads the session the app recorded", at: /ReadAllText\(\$file\)/, refuses: false },
  { step: "refuses a name hc would not take", at: /\$session -cnotmatch '/, refuses: true },
  { step: "refuses the shared default session", at: /\$session -ceq 'default'/, refuses: true },
  { step: "refuses while hc's config names a socket", at: /config\.toml/, refuses: true },
  { step: "lists the pipes", at: /\$pipes = \[IO\.Directory\]::GetFiles\('\\\\\.\\pipe\\'\)/, refuses: false },
  { step: "refuses a pipe that differs from the session's only in case", at: /\$_ -ieq \$pipe -and \$_ -cne \$pipe/, refuses: true },
  { step: "returns early when the session's pipe is not there", at: /\$pipes -cnotcontains \$pipe/, refuses: true },
  { step: "refuses a pipe other than the one the app recorded", at: /\$endpoint -cne \$pipe/, refuses: true },
  { step: "opens the pipe once, the connection it checks and stops on", at: /\[OvisPipePeer\]::Open\(\$pipe\)/, refuses: false },
  { step: "refuses a pipe whose server does not serve the session by its own settings", at: /if \(-not \$serves\)/, refuses: true },
  { step: "asks for the stop on that connection", at: /\$connection\.Ask\('server\.stop'/, refuses: false },
  { step: "believes only the stop's own answer that says it stopped", at: /\$answer\.result\.stopped -is \[bool\] -and \$answer\.result\.stopped\)/, refuses: false },
] as const;

describe("removing the app on Windows", () => {
  it("runs one program: stop-ovis-core.ps1, shipped with the uninstaller, with the native PowerShell and the app's data folder", () => {
    const lines = uninstall.split("\n").map((line) => line.trim());
    expect({
      runs: lines.filter((line) => /^(nsExec::|Exec|ExecWait|ExecShell)/.test(line)),
      shipped: lines.includes('File "/oname=$PLUGINSDIR\\stop-ovis-core.ps1" "${PROJECT_DIR}\\windows\\stop-ovis-core.ps1"'),
      exists: existsSync(SCRIPT),
      // the native PowerShell, as the reader of the core's memory must match its bitness: a 32-bit uninstaller's
      // $SYSDIR is SysWOW64, and Sysnative names System32 for it (a 64-bit one sees no Sysnative)
      native: lines.includes('${if} ${FileExists} "$WINDIR\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe"') && lines.includes('StrCpy $3 "$WINDIR\\Sysnative\\WindowsPowerShell\\v1.0\\powershell.exe"'),
      // the script runs with or without a record, so a removal with none says how to stop the core by hand
      guarded: lines.some((line) => line.includes("hc-session") && line.startsWith("${if}")),
    }).toEqual({
      runs: [`nsExec::ExecToLog /TIMEOUT=15000 '"$3" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\\stop-ovis-core.ps1" -Data "$APPDATA\\\${PRODUCT_NAME}"'`],
      native: true,
      guarded: false,
      shipped: true,
      exists: true,
    });
  });

  it("takes each step in order, ends at every refusal, and runs no hc", () => {
    const at = STEPS.map(({ at: pattern }) => script.search(pattern));
    const endsBeforeNext = STEPS.map(({ refuses }, index) => {
      if (!refuses || at[index]! < 0) return null;
      const next = at.slice(index + 1).find((position) => position >= 0) ?? script.length;
      return /\bexit 0\b/.test(script.slice(at[index], next));
    });
    expect({
      found: STEPS.filter((_, index) => at[index]! < 0).map(({ step }) => step),
      ordered: at.every((position, index) => index === 0 || position > at[index - 1]!),
      ends: endsBeforeNext.filter((ends) => ends === false).length,
      hcCalls: script.split("\n").filter((line) => /&\s*\$Hc\b/.test(line)).length,
    }).toEqual({ found: [], ordered: true, ends: 0, hcCalls: 0 });
  });
});
