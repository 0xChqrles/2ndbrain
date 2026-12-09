// A minimal zip reader for the AI data exports (D-362): random access through the central directory, so a
// multi-gigabyte export (images, audio) is never read whole; only the entries asked for are streamed, inflated on the
// fly. Stored (0) and deflate (8) entries, Zip64 sizes and offsets. No dependency: node:fs and node:zlib.

import { open, type FileHandle } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { createInflateRaw } from 'node:zlib';

export interface ZipEntry {
  /** The entry's path inside the archive, `/`-separated. */
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  /** The local header's offset. */
  offset: number;
  encrypted: boolean;
  /** The entry's modification time (DOS time, read as UTC). */
  mtime: Date;
}

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const EOCD64 = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const U32 = 0xffffffff;
const U16 = 0xffff;

async function readAt(fh: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, offset + done);
    if (bytesRead === 0) throw new Error('zip: unexpected end of file');
    done += bytesRead;
  }
  return buf;
}

function dosTime(time: number, date: number): Date {
  const y = ((date >> 9) & 0x7f) + 1980;
  const mo = ((date >> 5) & 0x0f) - 1;
  const d = date & 0x1f;
  return new Date(Date.UTC(y, Math.max(0, mo), Math.max(1, d), (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2));
}

/** The archive's entries, from its central directory. Throws when the file is not a zip archive. */
export async function listZip(path: string): Promise<ZipEntry[]> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65_557);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD) { at = i; break; }
    }
    if (at < 0) throw new Error('zip: no end of central directory (not a zip file?)');
    let count = tail.readUInt16LE(at + 10);
    let cdSize = tail.readUInt32LE(at + 12);
    let cdOffset = tail.readUInt32LE(at + 16);
    if (count === U16 || cdSize === U32 || cdOffset === U32) {
      const locAt = size - tailLen + at - 20;
      const loc = await readAt(fh, locAt, 20);
      if (loc.readUInt32LE(0) !== EOCD64_LOCATOR) throw new Error('zip: zip64 locator missing');
      const e64 = await readAt(fh, Number(loc.readBigUInt64LE(8)), 56);
      if (e64.readUInt32LE(0) !== EOCD64) throw new Error('zip: zip64 end of central directory missing');
      count = Number(e64.readBigUInt64LE(32));
      cdSize = Number(e64.readBigUInt64LE(40));
      cdOffset = Number(e64.readBigUInt64LE(48));
    }
    const cd = await readAt(fh, cdOffset, cdSize);
    const entries: ZipEntry[] = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (cd.readUInt32LE(p) !== CENTRAL) throw new Error('zip: bad central directory entry');
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const time = cd.readUInt16LE(p + 12);
      const date = cd.readUInt16LE(p + 14);
      let compressedSize = cd.readUInt32LE(p + 20);
      let size = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let offset = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nameLen).toString((flags & 0x800) !== 0 ? 'utf8' : 'latin1');
      // Zip64 extended information: the fields that overflowed, in this order.
      let e = p + 46 + nameLen;
      const extraEnd = e + extraLen;
      while (e + 4 <= extraEnd) {
        const id = cd.readUInt16LE(e);
        const len = cd.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (size === U32) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (compressedSize === U32) { compressedSize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (offset === U32) { offset = Number(cd.readBigUInt64LE(q)); }
        }
        e += 4 + len;
      }
      entries.push({ name: name.replace(/\\/g, '/'), method, compressedSize, size, offset, encrypted: (flags & 1) !== 0,
        mtime: dosTime(time, date) });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/** A readable stream of one entry's uncompressed bytes. Throws for an encrypted entry or an unsupported method. */
export async function openZipEntry(path: string, entry: ZipEntry): Promise<Readable> {
  if (entry.encrypted) throw new Error(`zip: ${entry.name} is encrypted`);
  if (entry.method !== 0 && entry.method !== 8) throw new Error(`zip: ${entry.name} uses compression method ${entry.method}`);
  const fh = await open(path, 'r');
  let local: Buffer;
  try {
    local = await readAt(fh, entry.offset, 30);
  } finally {
    await fh.close();
  }
  if (local.readUInt32LE(0) !== LOCAL) throw new Error(`zip: bad local header for ${entry.name}`);
  const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  if (entry.compressedSize === 0) {
    const { Readable: R } = await import('node:stream');
    return R.from([]);
  }
  const raw = createReadStream(path, { start, end: start + entry.compressedSize - 1 });
  if (entry.method === 0) return raw;
  const inflate = createInflateRaw();
  raw.on('error', (err) => inflate.destroy(err));
  return raw.pipe(inflate);
}
