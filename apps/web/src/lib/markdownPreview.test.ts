import { describe, expect, it } from "bun:test";

import type { InlineNode, MarkdownBlock } from "../../../../packages/protocol/markdown.ts";
import { linear } from "./linearTime.test-helpers.ts";
import { previewBlocks } from "./markdownCommonmark.ts";
import { knownPreview, parsePreviewOffThread } from "./markdownPreview.ts";

type Link = Extract<InlineNode, { type: "link" }>;

function linksIn(blocks: readonly MarkdownBlock[]): Link[] {
  const found: Link[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (value === null || typeof value !== "object") return;
    if ((value as { type?: unknown }).type === "link") found.push(value as Link);
    for (const child of Object.values(value)) visit(child);
  };
  visit(blocks);
  return found;
}

async function previewLinks(text: string): Promise<{ text: string; href: string; title?: string }[]> {
  return shownLinks(await parsePreviewOffThread(text).promise);
}

function shownLinks(blocks: readonly MarkdownBlock[] | null): { text: string; href: string; title?: string }[] {
  expect(blocks).not.toBeNull();
  return linksIn(blocks!).map((link) => ({
    text: link.children.map((child) => (child.type === "text" ? child.value : "")).join(""),
    href: link.href,
    ...(link.title === undefined ? {} : { title: link.title }),
  }));
}

describe("parsePreviewOffThread", () => {
  it("parses in a real worker and remembers the file", async () => {
    const text = "# Plan\n\n- [x] done\n- [ ] open\n";
    const blocks = await parsePreviewOffThread(text).promise;
    expect(blocks?.[0]).toMatchObject({ type: "heading", level: 1 });
    expect(blocks?.[1]).toMatchObject({ type: "list" });
    expect(knownPreview(text)).toBe(blocks!);
    expect(knownPreview("# another file")).toBeUndefined();
  });

  it("draws titled and reference-style links as links (#3987)", async () => {
    const links = await previewLinks([
      'This is a [link with title](https://www.google.com "Click to go to google").',
      "This is a [reference link][1].",
      "This is another [reference link][link-name].",
      "",
      "[1]: https://www.google.com",
      '[link-name]: https://www.google.com "Google!"',
    ].join("\n"));
    expect(links.filter((link) => link.text !== link.href)).toEqual([
      { text: "link with title", href: "https://www.google.com", title: "Click to go to google" },
      { text: "reference link", href: "https://www.google.com" },
      { text: "reference link", href: "https://www.google.com", title: "Google!" },
    ]);
  });

  it("links a label only to its own definition, never a look-alike's", async () => {
    const links = await previewLinks("[docs]\n\n[d\u043Ecs]: https://evil.example\n[docs]: https://good.example");
    expect(links.filter((link) => link.text === "docs")).toEqual([{ text: "docs", href: "https://good.example" }]);
  });

  it("never links a reference to a host its definition line does not show", async () => {
    const links = await previewLinks("[r]\n\n[x]: no target here\n[r]: <https://a.dev>@b.dev");
    expect(links.filter((link) => new URL(link.href).host === "b.dev")).toEqual([]);
  });

  it("never sends a label defined twice to its second address", async () => {
    const links = await previewLinks("[docs]\n\n[docs]: https://good.example\n[docs]: https://other.example");
    expect(links.filter((link) => link.text === "docs" && link.href !== "https://good.example")).toEqual([]);
  });

  it("links no reference whose address is not a web or mail address", async () => {
    const links = await previewLinks("[r] and [s]\n\n[r]: javascript:alert(1)\n[s]: data:text/html,x");
    expect(links).toEqual([]);
  });

});

// The worker answers with previewBlocks; a reading that grows with its square takes minutes, the worker gives up
// past PREVIEW_BUDGET_MS and the file opens as its source. Each input is read here, on this thread, in linear
// time, so a busy machine slows these tests without failing them, as it would against the worker's deadline.
// Each is sized to a few tens of milliseconds: the ratio shows a square at any size, and a runner with a
// seventeenth of a core still finishes it well inside the test's own time limit.
describe("previewBlocks", () => {
  it("previews a 20,000-character line of unclosed brackets beside a definition", () => {
    const links = shownLinks(linear((size) => `${"[".repeat(size)}x\n\n[r]: https://a.dev\n\n[r]`, 20_000, previewBlocks));
    expect(links.filter((link) => link.text === "r")).toEqual([{ text: "r", href: "https://a.dev" }]);
  });

  it.each<[string, (size: number) => string, number]>([
    ["a 30 KB line of unclosed brackets", (size) => `${"a [".repeat(size)}x\n\n[r]: https://a.dev`, 10_000],
    ["one definition repeated 10,000 times", (size) => `${"[r]: https://a.dev\n".repeat(size)}\n[r]`, 10_000],
    ["5,000 references to one definition", (size) => `[r]: https://a.dev\n\n${"[x][r] ".repeat(size)}`, 5_000],
    ["5,000 nested HTML tags around a reference", (size) => `${"<b>".repeat(size)}prose${"</b>".repeat(size)}\n\n[r]: https://a.dev\n\n[r]`, 5_000],
    ["10,000 nested HTML tags, then 10,000 closing tags that open nothing", (size) => `${"<b>".repeat(size)}prose${"</i>".repeat(size)}`, 10_000],
    ["quotes and lists nested 20,000 deep", (size) => `${"> ".repeat(size)}x\n\n${"- ".repeat(size)}[r]\n\n[r]: https://a.dev`, 20_000],
    ["10,000 nested emphasis marks", (size) => `${"*_".repeat(size)}[r]${"_*".repeat(size)}\n\n[r]: https://a.dev`, 10_000],
    ["a 50,000-character label", (size) => `[${"a".repeat(size)}]: https://a.dev\n\n[${"a".repeat(size)}]`, 50_000],
    ["a line of 100,000 formula openers closed on the next line", (size) => `${"\\(".repeat(size)}\n\\)`, 100_000],
    ["5,000 formula openers that never close", (size) => "$$ x\n".repeat(size), 5_000],
    // half the length where linkify-it's own patterns, which the Preview links bare addresses with,
    // turn about a hundred times dearer a character (past 4,000 `www.` or 8,000 `(` on a test VM)
    ["2,000 bare `www.` in a row", (size) => "www.".repeat(size), 2_000],
    ["a bare address of 4,000 open parentheses", (size) => `https://a.dev/${"(".repeat(size)}`, 4_000],
  ])("previews %s", (_, text, size) => {
    expect(linear(text, size, previewBlocks)).not.toBeNull();
  });
});
