import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, type PlatformPath, relative as relativePath, resolve, sep } from "node:path";

import type { FileInfo, FileKind } from "../../../../packages/protocol/protocol.ts";
import { pagePolicy } from "../../../../packages/protocol/web-policy.ts";
import { fileTask, type FileOperation } from "../../platform/file-pool.ts";
import { filesNamed } from "./files.ts";
import { jsonResponse } from "../../platform/http.ts";
import { otherHostsShare } from "../../platform/windows-share.ts";
import { descriptorBody, EMBED_PAGE_BYTES, keepPageMedia, mimeOf, openAuthorized, pageFileHooks, release, watchPageMedia } from "./file-page.ts";

export { pagePolicy };

/**
 * A file is served with Range answered (`byteRange`) and its content-length: a body of at most
 * one read (`STREAM_CHUNK_BYTES`) is read whole before its headers are sent; a larger one is sent
 * as a file, which Bun reads from disk as the client takes it, so a video plays and seeks without
 * the server holding more than its socket buffers. A rendered page's own files and the videos it
 * plays are read only from a descriptor `openAuthorized` let through: its opened file lies where the
 * page may reach as far as the platform can show it (on Windows, only by samples of its path).
 *
 * It opens what this server's user can read, which is no more than the terminal the same
 * browser can already type into.
 */

/**
 * A path as agents and people write it: absolute, `~/…`, or relative to the pane's folder. Every path the page
 * asks for comes through here, whoever wrote it (a Markdown link, a tool call's row, the address's `?file=`, the
 * reader's `?read=`), so this is where a network share is refused on a Windows PC (windows-share.ts): never one
 * of another host, however it is written. `rules` and `home`: this system's; a test passes Windows' own.
 */
export function resolveFilePath(input: string, cwd: string | null, rules: Pick<PlatformPath, "resolve" | "isAbsolute" | "sep"> = { resolve, isAbsolute, sep }, home = homedir()): string | null {
  const path = input.trim();
  if (path === "") return null;
  const resolved = path === "~" ? home : path.startsWith("~/") ? rules.resolve(home, path.slice(2)) : rules.isAbsolute(path) ? rules.resolve(path) : cwd === null ? null : rules.resolve(cwd, path);
  if (resolved === null) return null;
  // read after it is resolved, as Windows will read it: `~///host/share` and `/\\host/share` are shares only then
  return rules.sep === "\\" && otherHostsShare(resolved, [cwd === null ? null : rules.resolve(cwd), rules.resolve(home), rules.resolve(".")]) ? null : resolved;
}

const TEXT_TYPES = /^(?:text\/|application\/(?:json|javascript|typescript|xml|x-sh|toml|yaml|x-yaml|sql)|image\/svg\+xml)/;
const SNIFF_BYTES = 8192;

/** The kind its type names; an untyped file is text unless its first `SNIFF_BYTES` (`head`, null when unread) hold a NUL. */
export function kindFrom(mime: string, head: () => Uint8Array | null): FileKind {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (TEXT_TYPES.test(mime)) return "text";
  const bytes = head();
  return bytes === null || bytes.includes(0) ? "binary" : "text";
}

function kindOf(mime: string, path: string, opened: number | null = null): FileKind {
  return kindFrom(mime, () => {
    let fd: number | null = null;
    try {
      if (opened === null) fd = openSync(path, "r");
      const buffer = Buffer.alloc(SNIFF_BYTES);
      return buffer.subarray(0, readSync(opened ?? fd!, buffer, 0, SNIFF_BYTES, 0));
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  });
}

const MAX_NAME_MATCHES = 10;

/** The same visible name may be stored composed or decomposed, one folder at a time. */
export function pathsByName(path: string): string[] {
  if (!/[^\x00-\x7f]/.test(path)) return [];
  const root = parse(path).root;
  let paths = [root];
  for (const part of path.slice(root.length).split(sep).filter(Boolean)) {
    const next: string[] = [];
    for (const dir of paths) {
      const exact = join(dir, part);
      if (existsSync(exact)) {
        next.push(exact);
        continue;
      }
      if (!/[^\x00-\x7f]/.test(part)) continue;
      try {
        for (const name of readdirSync(dir)) {
          if (name.normalize("NFC") === part.normalize("NFC")) next.push(join(dir, name));
        }
      } catch { }
    }
    paths = next.sort().slice(0, MAX_NAME_MATCHES);
    if (paths.length === 0) return [];
  }
  return paths;
}

export async function locateFile(input: string, cwd: string | null, anyForm = false): Promise<{ info: FileInfo } | { candidates: string[] } | null> {
  const path = resolveFilePath(input, cwd);
  const info = anyForm || path === null ? null : await fileTask({ op: "info", path });
  if (info !== null) return { info };
  if (anyForm && path !== null) {
    const matches = await fileTask({ op: "named", path });
    if (matches.length === 1) return { info: matches[0]! };
    if (matches.length > 1) return { candidates: matches.map((match) => match.path) };
  }
  const relative = input.trim();
  if (cwd === null || relative === "" || isAbsolute(relative) || relative.startsWith("~") || relative.startsWith("../")) return null;
  if (anyForm && !/[^\x00-\x7f]/.test(relative)) return null;
  const found = (await filesNamed(cwd, relative, 10, anyForm)).map((match) => resolve(cwd, match));
  if (found.length === 1) {
    const only = await fileTask({ op: "info", path: found[0]! });
    return only === null ? null : { info: only };
  }
  return found.length > 1 ? { candidates: found } : null;
}

/** A file found, with the folder it must be served from when it was found as one that stays in it (`locateFileInFolder`); or the candidates; or nothing. */
export type LocatedFile = { info: FileInfo; within?: string } | { candidates: string[] } | null;

/**
 * A relative fallback stays in its own folder, including after following symlinks. Checking a
 * path and then following it again could meet a link put there in between, so the file is
 * described from a descriptor shown to lie in the folder (`describeWithin`, on a file thread), and
 * comes back with that folder (`within`), in which `fileResponse` opens it again the same way.
 * Candidates are only names to choose from. Without `walk`, only the place `input` names is
 * looked at (in another form of the name too, with `anyForm`), never a file deeper in the folder
 * whose path ends in it: a path given in full that is not there is not found, as anywhere else.
 */
export async function locateFileInFolder(input: string, folder: string, anyForm = false, walk = true): Promise<LocatedFile> {
  const relative = input.trim();
  if (isAbsolute(relative) || relative.startsWith("~") || !resolve(folder, relative).startsWith(resolve(folder) + sep)) return null;
  const found = walk ? await locateFile(relative, folder, anyForm) : await locateFile(resolve(folder, relative), null, anyForm);
  if (found === null) return null;
  if ("candidates" in found) return await fileTask({ op: "within", paths: found.candidates, folder }) ? found : null;
  return await fileTask({ op: "describe", path: found.info.path, folder });
}

/**
 * The file at `path` described from a descriptor shown to lie in `folder` (`openAuthorized`), with
 * the folder as it resolves; null for anything else.
 */
export function describeWithin(path: string, folder: string, cell?: Int32Array<SharedArrayBuffer>): { info: FileInfo; within: string } | null {
  let within: string;
  try { within = realpathSync(folder); } catch { return null; }
  const file = openAuthorized(path, [within], true, cell);
  if (file === null) return null;
  // nothing here opens the path again: the type comes from its name, the rest from the descriptor
  try {
    const mime = mimeOf(path);
    const modified = fstatSync(file.fd).mtime.toISOString();
    return { info: { path, name: basename(path), size: file.size, modified, mime, kind: kindOf(mime, path, file.fd) }, within };
  } catch { return null; } finally {
    if (cell === undefined || Atomics.compareExchange(cell, 0, file.fd, -1) === file.fd) release(file.fd);
  }
}

export type InfoOperation = FileOperation<"info", { readonly path: string }, FileInfo | null>;
export type NamedOperation = FileOperation<"named", { readonly path: string }, FileInfo[]>;
export type WithinOperation = FileOperation<"within", { readonly paths: string[]; readonly folder: string }, boolean>;
/** a file the scratch fallback found, described from what was opened in `folder` (`describeWithin`); `opened` as for `open` */
export type DescribeOperation = FileOperation<"describe", { readonly path: string; readonly folder: string; readonly opened?: Int32Array<SharedArrayBuffer> }, { info: FileInfo; within: string } | null>;

/**
 * Try every exact place before opening a name stored in another form. A file named by a path in
 * the scratch folder (the viewer opens what it found there by the path it was given, and a choice
 * among candidates by its own) is still that folder's: found only there, in any form, as
 * `locateFileInFolder` finds it, and never by a lookup that is not held to the folder.
 * `mayBeScratch` tells, without asking for the folder, whether a path can lie in one.
 */
export async function findFile(input: string, cwd: string | null, scratchFolder: () => Promise<string | null>, mayBeScratch: (path: string) => boolean = () => false): Promise<LocatedFile> {
  let asked: Promise<string | null> | undefined;
  const scratchOnce = () => asked ??= scratchFolder();
  const inScratch = async (path: string | null): Promise<{ folder: string; relative: string } | null> => {
    if (path === null || !mayBeScratch(path)) return null;
    const folder = await scratchOnce();
    return folder !== null && path.startsWith(resolve(folder) + sep) ? { folder, relative: relativePath(resolve(folder), path) } : null;
  };
  const named = await inScratch(resolveFilePath(input, cwd));
  if (named !== null) {
    const walk = !isAbsolute(input.trim()) && !input.trim().startsWith("~");
    return await locateFileInFolder(named.relative, named.folder, false, walk) ?? locateFileInFolder(named.relative, named.folder, true, walk);
  }
  const exact = await locateFile(input, cwd);
  const walked = exact !== null && "info" in exact ? await inScratch(exact.info.path) : null;
  if (walked !== null) return locateFileInFolder(walked.relative, walked.folder);
  if (exact !== null) return exact;
  let folder: string | null = null;
  if (cwd !== null && !isAbsolute(input.trim()) && !input.trim().startsWith("~")) {
    folder = await scratchOnce();
    if (folder !== null) {
      const scratch = await locateFileInFolder(input, folder);
      if (scratch !== null) return scratch;
    }
  }
  const found = await locateFile(input, cwd, true);
  if (found !== null) return found;
  return folder === null ? null : locateFileInFolder(input, folder, true);
}

export function fileInfo(path: string): FileInfo | null {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const mime = Bun.file(path).type.split(";")[0] || "application/octet-stream";
  return { path, name: basename(path), size: stat.size, modified: stat.mtime.toISOString(), mime, kind: kindOf(mime, path) };
}

/**
 * Where a rendered page plays a video or sound too large to put into it: a random address per
 * file and render, handed out only by `pageWithLocalFiles` for a file that page names. The page
 * never holds the file (its script cannot read media served to another origin), but its script
 * can read the address from its own `<video src>` and pass it on. So an address plays only for
 * the client address (`authClient`) that rendered the page, only for `PAGE_MEDIA_LIFETIME_MS`
 * from the render, and no longer once that device is revoked or signs out (`forgetPageMedia`).
 * The page's request carries no cookie (it has no origin, and the cookies are SameSite=Strict),
 * so the client address is the one identity the render and the playing share: another device
 * behind the same address (one NAT, one proxy that hides its visitors) shares it too, and a phone
 * whose address changes must reload the page. The shared token is read once at startup, and
 * these addresses live in memory only: the restart that changes the token drops them all.
 */
export const PAGE_MEDIA_PATH = "/api/fs/page-media/";
/** A page media address and nothing else: the one shape `requiresAuth` lets through without a cookie. */
export const PAGE_MEDIA_ROUTE = /^\/api\/fs\/page-media\/[A-Za-z0-9_-]{32}$/;
/** Who rendered a page: the client address its media must come from, and the paired device (if any) whose revocation ends it. */
export interface PageMediaOwner { client: string | null; device: string | null }
/** What a page may play from here: the policy's media source and who rendered it. */
export interface PageMedia extends PageMediaOwner { source: string }
/** What an address serves: the path its render asked for, under the folders it was allowed then, which file that led to and in what state, and for whom. */
export interface PageMediaEntry extends PageMediaOwner { requested: string; roots: readonly string[]; mime: string; expires: number; dev: bigint; ino: bigint; size: number; mtimeNs: bigint }

export type PageMediaGrant = [token: string, entry: PageMediaEntry];

/**
 * The media source a page's policy allows, for the address the browser asked this server by;
 * null for a Host that is not a plain host[:port]. Behind a proxy (`cameThroughProxy`) that is
 * the X-Forwarded-Host it passes on, as the scheme is its X-Forwarded-Proto: a proxy that rewrites
 * Host would otherwise write a source the page's relative `<video src>` never matches.
 */
export function pageMediaSource(host: string | null, secure: boolean, forwardedHost: string | null = null): string | null {
  const asked = forwardedHost?.split(",")[0]?.trim() || host;
  if (asked === null || !/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i.test(asked)) return null;
  return `${secure ? "https" : "http"}://${asked}${PAGE_MEDIA_PATH}`;
}

/**
 * A file read asked for by another site's page as a picture, script or fetch, not a navigation:
 * a rendered page (which has no origin) naming this server's files to learn which exist, or any
 * other site doing the same where the server lets a request in without a cookie. A navigation (a
 * new tab, a download, Android's PDF "Open" button) and a browser that sends no Fetch Metadata
 * still pass.
 */
export function crossSiteFileRead(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site === null || site === "same-origin" || site === "none") return false;
  return request.headers.get("sec-fetch-mode") !== "navigate";
}

export function isHtmlPage(info: FileInfo): boolean {
  return info.kind === "text" && info.mime === "text/html";
}

/**
 * The file itself. `download` asks the browser to save it. Answers are sandboxed (an HTML
 * or SVG file opened from this origin must not run script with the app's access), and
 * text is served as plain text whatever its extension says it runs as. `render` asks for an
 * HTML page as a page (`pagePolicy`); any other file ignores it. `media`
 * (`pageMediaSource` and who asked) lets that page play its videos too large to put into it.
 * `request` gives the method and Range: a HEAD sends no body, a GET a Range asks for gets that
 * range (`byteRange`). The page is rendered, and the file opened, on a file thread (`file-pool.ts`).
 * `watched`: a `watchPageMedia` the caller began before it looked for the file, so a revocation
 * meanwhile counts too (without it, one begun here). `within`: the folder a file found as one that
 * stays in it came with (`locateFileInFolder`); such a file is sent only from a descriptor shown to
 * lie in that folder (`openAuthorized`), and such a page only when the page opened lies there.
 */
/**
 * Descriptors a file body names by `/proc/self/fd` (`fileResponse`), each closed once both that body
 * and its answer are collected: Bun opens the body's path only when it sends it, so the descriptor
 * must outlive that open, or its number could name another file by then; an answer or body still
 * held may still be sent.
 */
const bodyDescriptors = new FinalizationRegistry<{ fd: number; left: number }>((held) => {
  held.left -= 1;
  if (held.left > 0) return;
  bodiesHeld -= 1;
  try { release(held.fd); } catch { }
});
/**
 * Such bodies waiting to be collected; past `bodyLimits().most` (a player seeking through a long
 * video asks for many ranges before a collection) a body is streamed from its descriptor instead,
 * so descriptors held for collection stay bounded. A streamed body has no content-length (Bun
 * drops it): the cap is set above what is held at once in use, sent bodies waiting for a
 * collection included. Sent bodies that lived through a collection while they were sent wait for
 * one of Bun's own full collections, and until one runs their count grows with the downloads: with
 * no cap and a heap of a million objects, 1,942 at the most over 60,000 downloads 16 at a time,
 * 6,657 over 30,000 downloads 64 at a time, and about 270 more a second over a longer run 64 at a
 * time with no full collection. The cap stays well above that (`most`), but never past a quarter
 * of this process's open files, which the server's own sockets, terminals and file threads need
 * too. Bun raises that limit to the hard one at start: hundreds of thousands on most Linux
 * systems, the only one that sends such a body, and 1,024 on some, where the cap stays 256.
 */
let bodiesHeld = 0;
let bodyCap: { most: number; collectPast: number } | null = null;
const bodyLimits = (): { most: number; collectPast: number } => {
  if (bodyCap !== null && pageFileHooks.openFiles === undefined) return bodyCap;
  const open = pageFileHooks.openFiles ?? openFileLimit();
  const most = open === null ? 256 : Math.min(32_768, Math.floor(open / 4));
  const cap = { most, collectPast: Math.min(256, Math.floor(most / 4)) };
  if (pageFileHooks.openFiles === undefined) bodyCap = cap;
  return cap;
};
/** This process's open-file limit (`/proc/self/limits`, Linux), or null when it cannot be read. */
const openFileLimit = (): number | null => {
  try {
    const line = readFileSync("/proc/self/limits", "utf8").split("\n").find((entry) => entry.startsWith("Max open files"));
    const soft = line?.trim().split(/\s+/)[3];
    if (soft === "unlimited") return Infinity;
    const limit = Number(soft);
    return Number.isFinite(limit) && limit > 0 ? limit : null;
  } catch { return null; }
};
const COLLECTION_MS = 250;
let collectionAsked = -Infinity;
/**
 * Past `collectPast` bodies held, most were sent long ago and only wait for a collection: one is
 * asked for on the collector's own threads (`Bun.gc(false)`). The collector may then collect only
 * what was made since the last collection, letting go of bodies sent since then (about half the
 * peak in a burst of downloads) and leaving ones that lived through a collection while they were
 * sent until a full one. Never a
 * forced one (`Bun.gc(true)`), which would let all of them go but stops every terminal and request
 * on this thread for as long as it takes on the whole heap; and at most once per `COLLECTION_MS`,
 * so a player that really holds many does not ask on every answer.
 */
const askCollection = () => {
  const now = performance.now();
  if (now - collectionAsked < COLLECTION_MS) return;
  collectionAsked = now;
  Bun.gc(false);
};

/** A file that is not a page or a PDF: a document with no origin, no script and nothing from elsewhere. */
export const FILE_POLICY = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

/**
 * What every answer with a file carries, and its content type: `pageCsp` is the policy of an HTML page
 * served as a page (`pagePolicy`); any other file is sandboxed, and text is sent as plain text.
 */
export function fileHeaders(info: FileInfo, download: boolean, pageCsp: string | null = null): { headers: Headers; type: string } {
  const name = encodeURIComponent(info.name);
  const headers = new Headers({
    "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${name}`,
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  });
  // a PDF is drawn by the browser's own viewer, which refuses a sandboxed document; its
  // scripts stay inside that viewer, never on this origin
  if (pageCsp !== null) headers.set("content-security-policy", pageCsp);
  else if (info.kind !== "pdf") headers.set("content-security-policy", FILE_POLICY);
  // text shows as text, whatever its extension says it runs as
  const type = pageCsp !== null ? "text/html; charset=utf-8" : info.kind === "text" && info.mime !== "image/svg+xml" ? "text/plain; charset=utf-8" : info.mime;
  return { headers, type };
}

export interface RenderedPage { html: Uint8Array<ArrayBuffer> | null; grants: PageMediaGrant[] }
export interface OpenedFile { size: number; range: [number, number] | "unsatisfiable" | null; bytes: Uint8Array<ArrayBuffer> | null; fd: number | null; fast: boolean }

/** `within`: the folder a page found in it must have been opened in (`pageWithLocalFiles`) */
export type RenderOperation = FileOperation<"render", { readonly path: string; readonly media: PageMedia | null; readonly within?: string | null }, RenderedPage>;
/**
 * `within`: the folder the file must be opened in (`openAuthorized`), for a file the scratch
 * fallback found
 */
export type OpenOperation = FileOperation<"open", { readonly path: string; readonly get: { range: string | null; ifRange: boolean } | null; readonly opened?: Int32Array<SharedArrayBuffer>; readonly fastDiskMs?: number | undefined; readonly within?: string | null | undefined }, OpenedFile | null>;

export async function fileResponse(info: FileInfo, download: boolean, render = false, media: PageMedia | null = null, request: Request | null = null, watched?: ReturnType<typeof watchPageMedia>, within: string | null = null, stream = false): Promise<Response> {
  const page = render && !download && isHtmlPage(info);
  const { headers, type } = fileHeaders(info, download, page ? pagePolicy(media?.source ?? null) : null);
  const gone = () => jsonResponse({ error: { code: "not_found", message: "no readable file at that path" } }, 404);
  if (page && info.size <= EMBED_PAGE_BYTES) {
    const watch = media === null ? null : (watched ?? watchPageMedia());
    let rendered: RenderedPage;
    try {
      rendered = await fileTask({ op: "render", path: info.path, media, within }, request?.signal);
      if (rendered.html === null) return gone();
      if (watch !== null) keepPageMedia(rendered.grants, Date.now(), watch.since);
    } finally {
      if (watched === undefined) watch?.done();
    }
    headers.set("content-type", type);
    return new Response(rendered.html, { headers });
  }
  const head = request?.method === "HEAD";
  // RFC 9110 defines a range for GET alone: a HEAD describes the whole file
  const get = head ? null : { range: request?.method === "GET" ? request.headers.get("range") : null, ifRange: request?.headers.has("if-range") ?? false };
  // A Bun file body is sized/chunked by Bun.serve, which relay dispatch never enters. Its JS
  // reader may return the entire file at once, overflowing the mux's per-session buffer.
  // Keep the descriptor and use bounded reads for relay files, including their Content-Length.
  const opened = await fileTask({ op: "open", path: info.path, get, within, fastDiskMs: stream ? 0 : pageFileHooks.fastDiskMs }, request?.signal);
  if (opened === null) return gone();
  headers.set("content-type", type);
  headers.set("accept-ranges", "bytes");
  if (opened.range === "unsatisfiable") {
    headers.set("content-range", `bytes */${opened.size}`);
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = opened.range ?? [0, opened.size - 1];
  const length = end - start + 1;
  headers.set("content-length", String(length));
  if (opened.range !== null) headers.set("content-range", `bytes ${start}-${end}/${opened.size}`);
  const status = opened.range === null ? 200 : 206;
  if (head) return new Response(null, { status, headers });
  if (opened.bytes !== null) return new Response(opened.bytes, { status, headers });
  if (opened.fast) {
    // a file body, which Bun sizes itself (and reads on this thread: its disk just answered at once);
    // a scratch file (`within`) by its descriptor's own path, the file that descriptor holds
    headers.delete("content-length");
    const limits = bodyLimits();
    if (opened.fd !== null && bodiesHeld >= limits.collectPast) askCollection();
    if (opened.fd !== null && bodiesHeld >= limits.most) {
      headers.set("content-length", String(length));
      return new Response(descriptorBody(opened.fd, start, length, null), { status, headers });
    }
    const body = Bun.file(opened.fd === null ? info.path : `/proc/self/fd/${opened.fd}`, { type }).slice(start, end + 1, type);
    const response = new Response(body, { status, headers });
    if (opened.fd !== null) {
      const held = { fd: opened.fd, left: 2 };
      bodiesHeld += 1;
      bodyDescriptors.register(body, held);
      bodyDescriptors.register(response, held);
    }
    return response;
  }
  return new Response(descriptorBody(opened.fd!, start, length, null), { status, headers });
}

declare module "../../platform/file-pool.ts" {
  interface FileOperations {
    "info": InfoOperation;
    "named": NamedOperation;
    "within": WithinOperation;
    "describe": DescribeOperation;
    "render": RenderOperation;
    "open": OpenOperation;
  }
}
