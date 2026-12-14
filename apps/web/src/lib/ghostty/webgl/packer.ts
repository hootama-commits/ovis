/** A rectangle placed on an atlas page, in pixels. */
export interface Slot { readonly page: number; readonly x: number; readonly y: number; readonly w: number; readonly h: number }

/**
 * Packs rectangles into square pages in shelves: rows as tall as their tallest piece, filled left to right. Glyphs of one
 * font are nearly the same height, so shelves waste little. A page is opened when a piece fits on none; past `maxPages`
 * the packer is full and says so (the atlas then starts over).
 */
export class ShelfPacker {
  private readonly shelves: { page: number; y: number; h: number; x: number }[] = [];
  private pageTops: number[] = [];

  constructor(readonly size: number, readonly maxPages: number, private readonly gap = 1) {}

  get pages(): number { return this.pageTops.length; }

  /** a slot for a `w` by `h` piece, or null when it fits nowhere and no page is left */
  place(w: number, h: number): Slot | null {
    const width = w + this.gap, height = h + this.gap;
    if (width > this.size || height > this.size) return null;
    for (const shelf of this.shelves) {
      if (shelf.h >= height && shelf.h <= height * 1.5 && shelf.x + width <= this.size) {
        const slot = { page: shelf.page, x: shelf.x, y: shelf.y, w, h };
        shelf.x += width;
        return slot;
      }
    }
    for (let page = 0; page <= this.pageTops.length; page++) {
      if (page === this.pageTops.length) {
        if (page >= this.maxPages) return null;
        this.pageTops.push(0);
      }
      const top = this.pageTops[page]!;
      if (top + height > this.size) continue;
      this.pageTops[page] = top + height;
      this.shelves.push({ page, y: top, h: height, x: width });
      return { page, x: 0, y: top, w, h };
    }
    return null;
  }

  clear(): void {
    this.shelves.length = 0;
    this.pageTops = [];
  }
}
