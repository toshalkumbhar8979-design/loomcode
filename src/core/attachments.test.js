// Attachment storage + paste-to-path detection (no clipboard/network).
import { test, expect, beforeEach, afterAll } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let cfgDir;
let att;

beforeEach(() => {
  cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-att-"));
  process.env.LOOM_CONFIG_DIR = cfgDir;
  att = require("./attachments");
});

afterAll(() => {
  delete process.env.LOOM_CONFIG_DIR;
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64",
);

test("saveImageAttachment: content-addressed file under attachments dir", () => {
  const one = att.saveImageAttachment(PNG, "image/png", "shot.png");
  expect(one.kind).toBe("image");
  expect(one.name).toBe("shot.png");
  expect(one.path.startsWith(path.join(cfgDir, "attachments"))).toBe(true);
  expect(fs.readFileSync(one.path).equals(PNG)).toBe(true);
  const two = att.saveImageAttachment(PNG, "image/png", "again.png");
  expect(two.path).toBe(one.path);
  expect(two.name).toBe("again.png");
  expect(att.imageDataUrl(one).startsWith("data:image/png;base64,")).toBe(true);
});

test("attachmentFromPath: text inlined, image copied, binary stays a reference", () => {
  const textFile = path.join(cfgDir, "note.txt");
  fs.writeFileSync(textFile, "hello attach");
  const text = att.attachmentFromPath(textFile);
  expect(text.kind).toBe("file");
  expect(text.text).toBe("hello attach");
  expect(att.fileTextBlock(text)).toContain("hello attach");

  const imgFile = path.join(cfgDir, "source.png");
  fs.writeFileSync(imgFile, PNG);
  const image = att.attachmentFromPath(imgFile);
  expect(image.kind).toBe("image");
  expect(image.sourcePath).toBe(imgFile);
  expect(image.path.startsWith(path.join(cfgDir, "attachments"))).toBe(true);

  const binFile = path.join(cfgDir, "blob.bin");
  fs.writeFileSync(binFile, Buffer.from([0, 1, 2, 3]));
  const bin = att.attachmentFromPath(binFile);
  expect(bin.kind).toBe("file");
  expect(bin.text).toBeUndefined();
  expect(att.fileTextBlock(bin)).toContain("Use the read tool");
});

test("attachmentsFromPastedText: file/URI lists only, ordinary prose untouched", () => {
  const a = path.join(cfgDir, "a.txt");
  const b = path.join(cfgDir, "b.txt");
  fs.writeFileSync(a, "A");
  fs.writeFileSync(b, "B");
  const list = att.attachmentsFromPastedText(a + "\n" + b);
  expect(list).toHaveLength(2);
  expect(list.map((x) => x.name)).toEqual(["a.txt", "b.txt"]);

  const quoted = att.attachmentsFromPastedText('"' + a + '"');
  expect(quoted).toHaveLength(1);
  const uri = att.attachmentsFromPastedText("file:///" + a.replace(/\\/g, "/"));
  expect(uri).toHaveLength(1);

  expect(att.attachmentsFromPastedText("please look at " + a)).toEqual([]);
  expect(att.attachmentsFromPastedText("not-a-real-file.txt")).toEqual([]);
});
