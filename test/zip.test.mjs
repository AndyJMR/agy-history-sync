import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createZipBuffer, readZipEntries, extractZipToDir } from "../src/core/zip.mjs";

test("ZIP 编解码：支持中文 UTF-8 文件名、嵌套目录、空文件与 CRC32 校验", () => {
  const buf = createZipBuffer([
    { name: "中文目录/笔记.txt", data: "你好 Antigravity！这是一段测试文本。".repeat(20) },
    { name: "nested/dir/empty.txt", data: "" },
    { name: "binary.bin", data: Buffer.from([0, 1, 2, 255, 128, 64]) },
  ]);

  const entries = readZipEntries(buf);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].name, "中文目录/笔记.txt");
  assert.equal(entries[0].readData().toString("utf8"), "你好 Antigravity！这是一段测试文本。".repeat(20));
  assert.equal(entries[1].name, "nested/dir/empty.txt");
  assert.equal(entries[1].readData().length, 0);
  assert.deepEqual(entries[2].readData(), Buffer.from([0, 1, 2, 255, 128, 64]));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_zip_test_"));
  try {
    const res = extractZipToDir(buf, tmpDir);
    assert.equal(res.files, 3);
    assert.equal(
      fs.readFileSync(path.join(tmpDir, "中文目录", "笔记.txt"), "utf8"),
      "你好 Antigravity！这是一段测试文本。".repeat(20)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ZIP 安全性：拦截路径穿越条目 (../evil.txt)", () => {
  assert.throws(() => {
    createZipBuffer([{ name: "../evil.txt", data: "boom" }]);
  }, /路径穿越/);

  // Craft a malicious Central Directory to bypass packing validation and verify readZipEntries blocks it
  const legit = createZipBuffer([{ name: "aaa/bbb.txt", data: "hello" }]);
  const evilBuf = Buffer.from(legit);
  const idx = evilBuf.lastIndexOf(Buffer.from("aaa/bbb.txt"));
  assert.ok(idx > 0);
  evilBuf.write("../evil.txt", idx, "utf8");

  assert.throws(() => {
    readZipEntries(evilBuf);
  }, /路径穿越/);
});
