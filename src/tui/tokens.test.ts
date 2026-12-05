import { describe, expect, test } from "bun:test";
import { attachmentTokens, tokenAfter, tokenBefore, tokenEndAt, tokenStartAt } from "./tokens.ts";

describe("attachment tokens", () => {
  test("parses image and file tokens in order", () => {
    const text = "a [ image 1 ] b [ file 2: note.txt ] c";
    const toks = attachmentTokens(text);
    expect(toks.length).toBe(2);
    expect(toks[0]).toMatchObject({ start: 2, kind: "image", value: "1", text: "[ image 1 ]" });
    expect(toks[1]).toMatchObject({ start: 16, kind: "file", value: "2: note.txt", text: "[ file 2: note.txt ]" });
  });

  test("backspace and delete remove the whole token plus its trailing space", () => {
    const text = "before [ image 1 ] after";
    const before = tokenBefore(text, text.indexOf("] ") + 2);
    expect(before?.text).toBe("[ image 1 ]");
    expect(text.slice(0, before!.start) + text.slice(before!.end)).toBe("before after");
    const after = tokenAfter(text, 7);
    expect(after?.text).toBe("[ image 1 ]");
    expect(text.slice(0, after!.start) + text.slice(after!.end)).toBe("before after");
  });

  test("caret movement treats a token as one unit", () => {
    const text = "[ file 1: note.txt ] tail";
    expect(tokenStartAt(text, 10)).toBe(0);
    expect(tokenStartAt(text, 20)).toBe(0);
    expect(tokenEndAt(text, 0)).toBe(20);
    expect(tokenEndAt(text, 5)).toBe(20);
    expect(tokenStartAt(text, 0)).toBeNull();
    expect(tokenEndAt(text, 20)).toBeNull();
  });
});
