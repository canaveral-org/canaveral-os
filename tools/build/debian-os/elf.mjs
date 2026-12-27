// Reads what a 64-bit little-endian ELF file asks the dynamic loader for.
// The build host may have another architecture than the image, so this never
// runs or loads the file.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';

const loadSegment = 1;
const dynamicSegment = 2;
const interpreterSegment = 3;
const noteSegment = 4;
const neededTag = 1n;
const stringTableTag = 5n;
// https://systemd.io/ELF_DLOPEN_METADATA/
const dlopenNote = 0x407c0c0a;

export function isElf(path) {
  const fd = openSync(path, 'r');
  try {
    const magic = Buffer.alloc(4);
    return fstatSync(fd).size >= 64 && readSync(fd, magic, 0, 4, 0) === 4 && magic.toString('latin1') === '\x7fELF';
  } finally {
    closeSync(fd);
  }
}

// needed:   libraries the file cannot start without
// optional: libraries the program loads by itself, in the groups and with the
//           priority its developers recorded
export function readElf(path) {
  const file = readFileSync(path);
  if (file.toString('latin1', 0, 4) !== '\x7fELF' || file[4] !== 2 || file[5] !== 1) {
    throw new Error(`Expected a 64-bit little-endian ELF file: ${path}`);
  }
  const start = Number(file.readBigUInt64LE(32));
  const size = file.readUInt16LE(54);
  const segments = Array.from({ length: file.readUInt16LE(56) }, (_, index) => {
    const at = start + index * size;
    return { type: file.readUInt32LE(at), offset: Number(file.readBigUInt64LE(at + 8)),
      address: file.readBigUInt64LE(at + 16), bytes: Number(file.readBigUInt64LE(at + 32)) };
  });
  const text = offset => file.toString('utf8', offset, file.indexOf(0, offset));
  const fileOffset = address => {
    const segment = segments.find(({ type, address: from, bytes }) =>
      type === loadSegment && address >= from && address < from + BigInt(bytes));
    if (!segment) throw new Error(`Address outside the ELF file: ${path}`);
    return segment.offset + Number(address - segment.address);
  };

  const names = [];
  let strings;
  const dynamic = segments.find(({ type }) => type === dynamicSegment);
  for (let at = dynamic?.offset; dynamic && at < dynamic.offset + dynamic.bytes; at += 16) {
    const tag = file.readBigInt64LE(at);
    const value = file.readBigUInt64LE(at + 8);
    if (tag === 0n) break;
    if (tag === neededTag) names.push(Number(value));
    if (tag === stringTableTag) strings = fileOffset(value);
  }
  if (names.length && strings === undefined) throw new Error(`No dynamic string table: ${path}`);

  const optional = [];
  for (const { type, offset, bytes } of segments) {
    for (let at = offset; type === noteSegment && at + 12 <= offset + bytes;) {
      const [nameBytes, dataBytes, kind] = [0, 4, 8].map(field => file.readUInt32LE(at + field));
      const data = at + 12 + Math.ceil(nameBytes / 4) * 4;
      if (kind === dlopenNote) {
        for (const { soname, priority = 'recommended' } of JSON.parse(text(data))) optional.push({ soname, priority });
      }
      at = data + Math.ceil(dataBytes / 4) * 4;
    }
  }
  const interpreter = segments.find(({ type }) => type === interpreterSegment);
  return { needed: names.map(name => text(strings + name)), optional,
    interpreter: interpreter && text(interpreter.offset) };
}
