/** How the demo answers a request: JSON replies, errors, and the bodies it reads. */


export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
export const noStore = (body: unknown, status = 200) => json(body, status, { "cache-control": "no-store" });
export const noContent = () => new Response(null, { status: 204 });
export const error = (code: string, message: string, status: number) => json({ error: { code, message } }, status);
export const readOnly = () => error("read_only", "this device can only watch", 403);

export async function bodyOf(init: RequestInit | undefined, input: RequestInfo | URL): Promise<Record<string, unknown>> {
  try {
    if (init?.body) return JSON.parse(String(init.body)) as Record<string, unknown>;
    if (input instanceof Request) return (await input.clone().json()) as Record<string, unknown>;
  } catch { }
  return {};
}

export async function layoutBodyOf(method: string, init: RequestInit | undefined, input: RequestInfo | URL): Promise<Record<string, unknown> | Response> {
  if (method !== "POST") return error("method_not_allowed", "use POST", 400);
  let body: unknown;
  try { body = init?.body ? JSON.parse(String(init.body)) : input instanceof Request ? await input.clone().json() : undefined; }
  catch { return error("invalid_json", "request body must be JSON", 400); }
  if (body === undefined) return error("invalid_json", "request body must be JSON", 400);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return error("invalid_body", "request body must be a JSON object", 400);
  return body as Record<string, unknown>;
}

export const demoOk = () => json({ ok: true });
