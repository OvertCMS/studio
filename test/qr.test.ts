/**
 * The QR encoder (src/lib/qr.ts). The fixed answers below were decoded by a phone-grade reader
 * (macOS Vision) when they were written: "hello" and an authenticator setup link read back exactly.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { qrMatrix, qrPath } from "../src/lib/qr";

const rows = (g: boolean[][]) => g.map((r) => r.map((b) => (b ? "#" : ".")).join(""));
const OTPAUTH = "otpauth://totp/OvertCMS:alex%40example.com?secret=HLMHAKNSPZM4QDMGTHQOBDQDBJEZRTWW&issuer=OvertCMS&algorithm=SHA1&digits=6&period=30";

describe("QR codes", () => {
  it("encodes a short text as version 1, exactly as a reader decodes it", () => {
    expect(rows(qrMatrix("hello"))).toEqual([
      "#######..##...#######",
      "#.....#..##...#.....#",
      "#.###.#..#..#.#.###.#",
      "#.###.#...##..#.###.#",
      "#.###.#..##.#.#.###.#",
      "#.....#.#..##.#.....#",
      "#######.#.#.#.#######",
      "...........##........",
      "#..#.##.##...#.#.....",
      "..#.##....#...#....##",
      "...##.####..##...##.#",
      "###.##..#..#.....#.##",
      ".##.#.##..#.#.#.#....",
      "........##.#...##.#.#",
      "#######...#..#.#.###.",
      "#.....#.#.####.##....",
      "#.###.#....#..###...#",
      "#.###.#.##.#...#.####",
      "#.###.#..##.#...#.#.#",
      "#.....#..##..##......",
      "#######.#####..#.#.#.",
    ]);
  });

  it("encodes an authenticator setup link as version 8, unchanged", () => {
    const g = qrMatrix(OTPAUTH);
    expect(g.length).toBe(49);
    const hash = createHash("sha256")
      .update(g.map((r) => r.map((b) => (b ? 1 : 0)).join("")).join("\n"))
      .digest("hex");
    expect(hash).toBe("1cd8911fddf710c9cd52105a72e3db1cc936ad4488963c927689e7d2bd13b55e");
  });

  it("grows with the text, keeps the finder patterns in three corners, and refuses what does not fit", () => {
    for (const [text, side] of [["x".repeat(14), 21], ["x".repeat(15), 25], ["x".repeat(213), 57], ["x".repeat(214), 61]] as const) {
      const g = qrMatrix(text);
      expect(g.length).toBe(side);
      const n = g.length;
      for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]] as const) {
        expect(g[y]!.slice(x, x + 7).every(Boolean)).toBe(true);
        expect(g[y + 2]![x + 2] && g[y + 3]![x + 3] && !g[y + 1]![x + 1]).toBe(true);
      }
    }
    expect(() => qrMatrix("x".repeat(2400))).toThrow();
  });

  it("draws the dark modules as one path, inside a quiet zone", () => {
    const { d, side } = qrPath("hello");
    expect(side).toBe(29);
    expect(d.startsWith("M4 4h1v1h-1z")).toBe(true);
    expect(d.match(/z/g)!.length).toBe(rows(qrMatrix("hello")).join("").split("#").length - 1);
  });
});
