/**
 * Tiny pure-JS zip reader/writer + tar.gz extractor.
 * Uses only Node's zlib - never shells out to unzip/tar.
 *
 * Supported: stored (0) and deflate (8) entries, UTF-8 names, directory entries.
 * Not supported: ZIP64 (>4GB archives), encryption, multi-disk archives.
 */
const zlib = require('zlib');

/* ------------------------------------------------------------------ CRC32 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------------ writer */
function dosDateTime(d = new Date()) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/**
 * Create a zip buffer from entries: [{ name, data }] (name uses forward slashes).
 */
function createZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const { time, date } = dosDateTime();

  for (const e of entries) {
    if (!e || !e.name) continue;
    const name = String(e.name).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name || name.endsWith('/')) continue;
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data == null ? '' : String(e.data));
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    let method = 8;
    let comp;
    try {
      comp = zlib.deflateRawSync(data, { level: 6 });
      if (comp.length >= data.length) { method = 0; comp = data; }
    } catch (err) {
      method = 0;
      comp = data;
    }

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, comp);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(0x031e, 4); // made by: unix, v3.0
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30); // extra
    cen.writeUInt16LE(0, 32); // comment
    cen.writeUInt16LE(0, 34); // disk
    cen.writeUInt16LE(0, 36); // internal attrs
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: regular file rw-r--r--
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/* ------------------------------------------------------------------ reader */
function findEOCD(buf) {
  const min = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

/**
 * Read a zip buffer into [{ name, data, isDirectory }].
 * Throws on malformed input or unsupported features.
 */
function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('not a zip file');
  const eocd = findEOCD(buf);
  if (eocd < 0) throw new Error('zip end-of-central-directory not found');
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || total === 0xffff) throw new Error('ZIP64 archives are not supported');
  if (cdOffset + cdSize > buf.length) throw new Error('zip central directory out of range');

  const out = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip central directory entry');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const extAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen + extraLen + commentLen > buf.length) throw new Error('bad zip entry lengths');
    const name = buf.slice(p + 46, p + 46 + nameLen).toString(flags & 0x0800 ? 'utf8' : 'utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x0001) throw new Error('encrypted zip entries are not supported');
    const isDirectory = name.endsWith('/') || ((extAttrs >>> 16) & 0o170000) === 0o040000;
    if (isDirectory) { out.push({ name, data: Buffer.alloc(0), isDirectory: true }); continue; }

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('bad zip local header for ' + name);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw new Error('zip entry data out of range for ' + name);
    const raw = buf.slice(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(raw); } catch (e) { throw new Error('failed to inflate zip entry ' + name + ': ' + e.message); }
    } else throw new Error('unsupported zip compression method ' + method + ' for ' + name);
    if (uncompSize && data.length !== uncompSize) {
      // Some writers set sizes only in the data descriptor; trust the inflated length.
      if (data.length > 512 * 1048576) throw new Error('zip entry too large: ' + name);
    }
    out.push({ name, data, isDirectory: false });
  }
  return out;
}

/* ------------------------------------------------------------------ tar.gz */
function readTarGz(buf) {
  let tar;
  try { tar = zlib.gunzipSync(buf); } catch (e) { throw new Error('not a valid gzip archive: ' + e.message); }
  const out = [];
  let p = 0;
  while (p + 512 <= tar.length) {
    const header = tar.slice(p, p + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) if (header[i] !== 0) { allZero = false; break; }
    if (allZero) break;
    let name = header.slice(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.slice(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = prefix + '/' + name;
    const sizeStr = header.slice(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = p + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) break;
    if (type === '0' || type === '\0') {
      out.push({ name, data: Buffer.from(tar.slice(dataStart, dataEnd)), isDirectory: false });
    } else if (type === '5') {
      out.push({ name: name.replace(/\/?$/, '/'), data: Buffer.alloc(0), isDirectory: true });
    }
    // skip PAX/GNU extended headers and links; advance to next 512 boundary
    p = dataStart + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** Auto-detect zip vs tar.gz and return entries. */
function readArchive(buf) {
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) return readZip(buf);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return readTarGz(buf);
  throw new Error('unsupported archive format (expected .zip or .tar.gz)');
}

module.exports = { crc32, createZip, readZip, readTarGz, readArchive };
