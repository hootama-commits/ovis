/** The one object guard of server/herdr-core/: hc's records and the app's document come from outside. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
