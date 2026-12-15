import fs from 'node:fs';
import { once } from 'node:events';

// Minimal streaming ZIP writer (stored entries, no compression). Keeps the
// project dependency-free while still producing a valid archive for browsers.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf, previous = 0) {
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time =
    ((date.getHours() & 31) << 11) |
    ((date.getMinutes() & 63) << 5) |
    (Math.floor(date.getSeconds() / 2) & 31);
  const day =
    (((date.getFullYear() - 1980) & 127) << 9) |
    (((date.getMonth() + 1) & 15) << 5) |
    (date.getDate() & 31);
  return { time, day };
}

function uniqueName(name, used) {
  const cleaned = String(name || 'file')
    .replace(/[\\/]+/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .slice(0, 180) || 'file';

  if (!used.has(cleaned.toLowerCase())) {
    used.add(cleaned.toLowerCase());
    return cleaned;
  }

  const dot = cleaned.lastIndexOf('.');
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  const ext = dot > 0 ? cleaned.slice(dot) : '';
  let n = 2;
  let candidate = `${stem} (${n})${ext}`;
  while (used.has(candidate.toLowerCase())) {
    n += 1;
    candidate = `${stem} (${n})${ext}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Stream a zip of `entries` ([{ name, path, size }]) to an HTTP response.
 * Uses data descriptors so we do not need to know CRC/size before streaming.
 */
export async function sendZip(res, entries) {
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="dropzone-files.zip"');
  res.setHeader('Cache-Control', 'no-store');

  const { time, day } = dosDateTime();
  const flags = 0x0808; // bit 3 (data descriptor) + bit 11 (UTF-8 names)
  let offset = 0;
  const central = [];
  const usedNames = new Set();

  const write = async (buf) => {
    offset += buf.length;
    if (!res.write(buf)) await once(res, 'drain');
  };

  for (const entry of entries) {
    const name = uniqueName(entry.name, usedNames);
    const nameBuf = Buffer.from(name, 'utf8');
    const localOffset = offset;

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); // local file header
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(0, 8); // store
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(day, 12);
    header.writeUInt32LE(0, 14); // crc (in descriptor)
    header.writeUInt32LE(0, 18); // compressed size
    header.writeUInt32LE(0, 22); // uncompressed size
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(0, 28); // extra length
    await write(header);
    await write(nameBuf);

    let crc = 0;
    let size = 0;
    for await (const chunk of fs.createReadStream(entry.path)) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      if (size > 0xffffffff) throw new Error('File too large for zip32.');
      await write(chunk);
    }

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(size, 8);
    descriptor.writeUInt32LE(size, 12);
    await write(descriptor);

    central.push({ nameBuf, crc, size, localOffset });
  }

  const centralStart = offset;
  for (const entry of central) {
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); // central directory header
    record.writeUInt16LE(20, 4); // version made by
    record.writeUInt16LE(20, 6); // version needed
    record.writeUInt16LE(flags, 8);
    record.writeUInt16LE(0, 10); // store
    record.writeUInt16LE(time, 12);
    record.writeUInt16LE(day, 14);
    record.writeUInt32LE(entry.crc, 16);
    record.writeUInt32LE(entry.size, 20);
    record.writeUInt32LE(entry.size, 24);
    record.writeUInt16LE(entry.nameBuf.length, 28);
    record.writeUInt16LE(0, 30); // extra
    record.writeUInt16LE(0, 32); // comment
    record.writeUInt16LE(0, 34); // disk start
    record.writeUInt16LE(0, 36); // internal attrs
    record.writeUInt32LE(0, 38); // external attrs
    record.writeUInt32LE(entry.localOffset, 42);
    await write(record);
    await write(entry.nameBuf);
  }

  const centralSize = offset - centralStart;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  await write(end);

  res.end();
}
