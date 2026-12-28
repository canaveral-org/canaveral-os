// Cuts the files of a system slot down to what is in use. mkosi writes them as
// large as the slot, and a machine would download and write all of that.
//
//   node trim-slot.mjs ROOT.raw ROOT-VERITY.raw
import { closeSync, ftruncateSync, openSync, readSync, statSync } from 'node:fs';
import { measureErofs } from '../tools/build/debian-os/image.mjs';
import { verityLayout } from '../tools/build/debian-os/verity.mjs';

const [slot, verity] = process.argv.slice(2);
try {
  if (!verity) throw new Error('Usage: trim-slot.mjs ROOT.raw ROOT-VERITY.raw');
  const { dataBytes, treeBytes } = verityLayout(verity);
  // The checksums have to cover the whole file system, or part of it would be
  // read without a check.
  const { filesystemBytes } = measureErofs(slot);
  if (dataBytes < filesystemBytes) throw new Error(`The checksums cover ${dataBytes} of ${filesystemBytes} bytes`);
  cut(slot, dataBytes);
  cut(verity, treeBytes);
  console.log(`System partition: ${dataBytes} bytes, checksums: ${treeBytes} bytes`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

function cut(path, bytes) {
  if (statSync(path).size < bytes) throw new Error(`${path} is shorter than ${bytes} bytes`);
  const fd = openSync(path, 'r+');
  try {
    // Only empty space may go.
    const block = Buffer.alloc(1 << 20);
    const empty = Buffer.alloc(1 << 20);
    for (let at = bytes, read; (read = readSync(fd, block, 0, block.length, at)) > 0; at += read) {
      if (!block.subarray(0, read).equals(empty.subarray(0, read))) throw new Error(`${path} has data after ${bytes} bytes`);
    }
    ftruncateSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}
