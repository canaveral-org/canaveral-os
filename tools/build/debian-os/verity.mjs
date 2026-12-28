import { closeSync, openSync, readSync } from 'node:fs';

// Reads the header of a dm-verity checksum partition, version 1, and returns how
// many bytes it covers and how many it takes up itself.
export function verityLayout(path) {
  const header = Buffer.alloc(512);
  const fd = openSync(path, 'r');
  let read;
  try { read = readSync(fd, header, 0, header.length, 0); } finally { closeSync(fd); }
  const hash = 32;
  if (read !== header.length || header.toString('latin1', 0, 8) !== 'verity\0\0' || header.readUInt32LE(8) !== 1 ||
      header.toString('latin1', 32, 64).replace(/\0+$/, '') !== 'sha256') {
    throw new Error(`Not a SHA-256 checksum partition: ${path}`);
  }
  const dataBlock = header.readUInt32LE(64);
  const hashBlock = header.readUInt32LE(68);
  const blocks = Number(header.readBigUInt64LE(72));
  if (![dataBlock, hashBlock].every(size => size >= 512 && Number.isInteger(Math.log2(size))) || !blocks) {
    throw new Error(`Damaged checksum partition: ${path}`);
  }
  // One block for the header, then a tree in which each block holds the
  // checksums of the blocks below it.
  let tree = 1;
  for (let level = blocks; level > 1;) {
    level = Math.ceil(level / (hashBlock / hash));
    tree += level;
  }
  // A single block of data still gets a block with its checksum.
  if (blocks === 1) tree += 1;
  return { dataBytes: blocks * dataBlock, treeBytes: tree * hashBlock };
}
