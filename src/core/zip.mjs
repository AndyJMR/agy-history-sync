import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { safeResolveInside } from "./paths.mjs";
import { t } from "./i18n.mjs";

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dateToDosTimeDate(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  const dosTime =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function normalizeZipEntryName(name) {
  const cleaned = String(name).replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error(t("core.zipInvalidEntryName", { name }));
  }
  for (const seg of cleaned.split("/")) {
    if (seg === "..") {
      throw new Error(t("core.zipInvalidEntryTraversal", { name }));
    }
  }
  return cleaned;
}

/**
 * Build a standard ZIP Buffer (UTF-8 Flag bit 11 + DEFLATE/STORE + CRC32)
 * entries: Array<{ name: string, data?: Buffer|Uint8Array|string, filePath?: string, mtime?: Date, compress?: boolean }>
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const entryName = normalizeZipEntryName(item.name);
    const nameBuf = Buffer.from(entryName, "utf8");

    let rawData;
    let mtime = item.mtime;
    if (item.filePath) {
      rawData = fs.readFileSync(item.filePath);
      if (!mtime) {
        mtime = fs.statSync(item.filePath).mtime;
      }
    } else if (Buffer.isBuffer(item.data)) {
      rawData = item.data;
    } else if (item.data instanceof Uint8Array) {
      rawData = Buffer.from(item.data);
    } else if (typeof item.data === "string") {
      rawData = Buffer.from(item.data, "utf8");
    } else {
      rawData = Buffer.alloc(0);
    }

    const uncompressedSize = rawData.length;
    const crc = crc32(rawData);
    const shouldCompress = item.compress !== false && uncompressedSize > 64;
    let method = 0;
    let payload = rawData;

    if (shouldCompress) {
      const deflated = zlib.deflateRawSync(rawData, { level: 6 });
      if (deflated.length < rawData.length) {
        method = 8;
        payload = deflated;
      }
    }

    const compressedSize = payload.length;
    const { dosTime, dosDate } = dateToDosTimeDate(mtime || new Date());
    const flags = 0x0800; // UTF-8 filename encoding

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedSize, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedSize, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42); // local header offset

    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with CD
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function deflateRawAsync(buf) {
  return new Promise((resolve, reject) => {
    zlib.deflateRaw(buf, { level: 6 }, (err, out) => {
      if (err) reject(err);
      else resolve(out);
    });
  });
}

function writeChunk(stream, buf) {
  return new Promise((resolve, reject) => {
    if (stream.write(buf)) {
      resolve();
    } else {
      const onDrain = () => {
        stream.off("error", onError);
        resolve();
      };
      const onError = (err) => {
        stream.off("drain", onDrain);
        reject(err);
      };
      stream.once("drain", onDrain);
      stream.once("error", onError);
    }
  });
}

/**
 * Asynchronously stream-write a standard ZIP file to disk (avoids blocking the event loop and high memory usage on large exports)
 */
export async function writeZipToFile(entries, outFilePath) {
  fs.mkdirSync(path.dirname(outFilePath), { recursive: true });
  const ws = fs.createWriteStream(outFilePath);
  const centralParts = [];
  let offset = 0;
  let actualCount = 0;

  try {
    for (const item of entries) {
      const entryName = normalizeZipEntryName(item.name);
      const nameBuf = Buffer.from(entryName, "utf8");

      let rawData;
      let mtime = item.mtime;
      if (item.filePath) {
        try {
          rawData = await fs.promises.readFile(item.filePath);
          if (!mtime) {
            mtime = (await fs.promises.stat(item.filePath)).mtime;
          }
        } catch (err) {
          if (err.code === "ENOENT") continue; // Ignore transient files that disappeared after scanning
          throw err;
        }
      } else if (Buffer.isBuffer(item.data)) {
        rawData = item.data;
      } else if (item.data instanceof Uint8Array) {
        rawData = Buffer.from(item.data);
      } else if (typeof item.data === "string") {
        rawData = Buffer.from(item.data, "utf8");
      } else {
        rawData = Buffer.alloc(0);
      }

      const uncompressedSize = rawData.length;
      const crc = crc32(rawData);
      const shouldCompress = item.compress !== false && uncompressedSize > 64;
      let method = 0;
      let payload = rawData;

      if (shouldCompress) {
        const deflated = await deflateRawAsync(rawData);
        if (deflated.length < rawData.length) {
          method = 8;
          payload = deflated;
        }
      }

      const compressedSize = payload.length;
      const { dosTime, dosDate } = dateToDosTimeDate(mtime || new Date());
      const flags = 0x0800;

      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(flags, 6);
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt16LE(dosTime, 10);
      lfh.writeUInt16LE(dosDate, 12);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(compressedSize, 18);
      lfh.writeUInt32LE(uncompressedSize, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);

      await writeChunk(ws, lfh);
      await writeChunk(ws, nameBuf);
      if (payload.length > 0) {
        await writeChunk(ws, payload);
      }

      const cdh = Buffer.alloc(46);
      cdh.writeUInt32LE(0x02014b50, 0);
      cdh.writeUInt16LE(20, 4);
      cdh.writeUInt16LE(20, 6);
      cdh.writeUInt16LE(flags, 8);
      cdh.writeUInt16LE(method, 10);
      cdh.writeUInt16LE(dosTime, 12);
      cdh.writeUInt16LE(dosDate, 14);
      cdh.writeUInt32LE(crc, 16);
      cdh.writeUInt32LE(compressedSize, 20);
      cdh.writeUInt32LE(uncompressedSize, 24);
      cdh.writeUInt16LE(nameBuf.length, 28);
      cdh.writeUInt16LE(0, 30);
      cdh.writeUInt16LE(0, 32);
      cdh.writeUInt16LE(0, 34);
      cdh.writeUInt16LE(0, 36);
      cdh.writeUInt32LE(0, 38);
      cdh.writeUInt32LE(offset, 42);

      centralParts.push(cdh, nameBuf);
      offset += lfh.length + nameBuf.length + payload.length;
      actualCount += 1;
    }

    const centralDirBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(actualCount, 8);
    eocd.writeUInt16LE(actualCount, 10);
    eocd.writeUInt32LE(centralDirBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    await writeChunk(ws, centralDirBuf);
    await writeChunk(ws, eocd);

    await new Promise((resolve, reject) => {
      ws.end((err) => (err ? reject(err) : resolve()));
    });

    const stat = fs.statSync(outFilePath);
    return { sizeBytes: stat.size, entryCount: actualCount };
  } catch (err) {
    ws.destroy();
    if (fs.existsSync(outFilePath)) {
      try {
        fs.unlinkSync(outFilePath);
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return i;
    }
  }
  return -1;
}

/**
 * Parse a ZIP Buffer or file path
 */
export function readZipEntries(input, options = {}) {
  const { maxEntries = 50000, maxTotalBytes = 1024 * 1024 * 1024 } = options;
  const buf = typeof input === "string" ? fs.readFileSync(input) : Buffer.from(input);
  if (buf.length < 22) {
    throw new Error(t("core.zipTooSmall"));
  }
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new Error(t("core.zipMissingEocd"));
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxEntries) {
    throw new Error(t("core.zipTooManyEntries", { count: entryCount, max: maxEntries }));
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error(t("core.zipCdOutOfBounds"));
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(t("core.zipCdHeaderCorrupt"));
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    const isDirectory = rawName.endsWith("/");
    // Validate against path traversal
    if (rawName.includes("\0") || rawName.startsWith("/") || /^[a-zA-Z]:/.test(rawName)) {
      throw new Error(t("core.zipIllegalPath", { name: rawName }));
    }
    for (const seg of rawName.replace(/\\/g, "/").split("/")) {
      if (seg === "..") {
        throw new Error(t("core.zipPathTraversal", { name: rawName }));
      }
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(t("core.zipTotalSizeExceeded", { max: maxTotalBytes }));
    }

    entries.push({
      name: rawName.replace(/\\/g, "/"),
      isDirectory,
      method,
      crc32: expectedCrc,
      compressedSize,
      uncompressedSize,
      readData() {
        if (isDirectory) return Buffer.alloc(0);
        if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
          throw new Error(t("core.zipLocalHeaderCorrupt", { name: rawName }));
        }
        const lfNameLen = buf.readUInt16LE(localHeaderOffset + 26);
        const lfExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + lfNameLen + lfExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > buf.length) {
          throw new Error(t("core.zipEntryDataOutOfBounds", { name: rawName }));
        }
        const compressed = buf.subarray(dataStart, dataEnd);
        let data;
        if (method === 0) {
          data = Buffer.from(compressed);
        } else if (method === 8) {
          data = zlib.inflateRawSync(compressed);
        } else {
          throw new Error(t("core.zipUnsupportedMethod", { method, name: rawName }));
        }
        if (data.length !== uncompressedSize) {
          throw new Error(t("core.zipLengthMismatch", { name: rawName }));
        }
        const actualCrc = crc32(data);
        if (actualCrc !== expectedCrc) {
          throw new Error(t("core.zipCrcMismatch", { name: rawName }));
        }
        return data;
      },
    });

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

/**
 * Safely extract a ZIP archive to the target directory
 */
export function extractZipToDir(input, destDir, options = {}) {
  const entries = readZipEntries(input, options);
  fs.mkdirSync(destDir, { recursive: true });
  let files = 0;
  let bytes = 0;

  for (const entry of entries) {
    if (entry.isDirectory) {
      const targetDir = safeResolveInside(destDir, entry.name.replace(/\/+$/, ""));
      fs.mkdirSync(targetDir, { recursive: true });
      continue;
    }
    const targetFile = safeResolveInside(destDir, entry.name);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const data = entry.readData();
    fs.writeFileSync(targetFile, data);
    files += 1;
    bytes += data.length;
  }

  return { files, bytes, entryCount: entries.length };
}
