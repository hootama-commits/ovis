/** Keep command arguments useful without persisting common inline credentials. Environment values are never serialized. */
export function sanitizeCommand(command: readonly string[]): string[] {
  const sensitive = /token|secret|password|passwd|api[-_]?key|auth|cookie|credential|bearer/i;
  let redactNext = false;
  const sanitized = command.map((argument) => {
    if (redactNext) { redactNext = false; return "[REDACTED]"; }
    if (/^(?:authorization|cookie):\s*/i.test(argument)) return argument.replace(/:.*/, ":[REDACTED]");
    if (/^--?[^=]+$/.test(argument) && sensitive.test(argument)) { redactNext = true; return argument; }
    const equals = argument.indexOf("=");
    if (equals > 0 && sensitive.test(argument.slice(0, equals))) return `${argument.slice(0, equals)}=[REDACTED]`;
    return argument.replace(/([?&][^=]*(?:token|secret|password|key|auth|credential)[^=]*=)[^&]*/gi, "$1[REDACTED]");
  });
  let remaining = 8_192;
  const bounded: string[] = [];
  for (const argument of sanitized) {
    if (remaining <= 0) { bounded.push("[ARGUMENTS TRUNCATED]"); break; }
    if (argument.length > remaining) {
      bounded.push(`${argument.slice(0, Math.max(0, remaining - 14))}[TRUNCATED]`);
      break;
    }
    bounded.push(argument);
    remaining -= argument.length;
  }
  return bounded;
}
