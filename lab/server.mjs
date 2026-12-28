// The update server of the lab. Like the releases of a GitHub project, it sends
// every request on to another address first. It can also fail on purpose:
//
//   node server.mjs FOLDER PORT
//
// FOLDER/.fault holds "stall|cut NAME PERCENT": the file NAME stops after that
// part of it, or the connection ends there. The server prints what it serves.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, normalize } from 'node:path';
import { Transform } from 'node:stream';

const [folder, port] = process.argv.slice(2);
if (!port) throw new Error('Usage: server.mjs FOLDER PORT');
const fault = () => {
  try { return readFileSync(join(folder, '.fault'), 'utf8').trim().split(' '); } catch { return []; }
};

createServer((request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url, 'http://lab').pathname));
  if (!path.startsWith('/file/')) return response.writeHead(302, { location: `/file${path}` }).end();
  const name = path.slice('/file/'.length);
  const file = join(folder, name);
  const size = statSync(file, { throwIfNoEntry: false })?.isFile() ? statSync(file).size : null;
  if (size === null || /(?:^|\/)\./.test(name)) {
    console.log(`missing ${name}`);
    return response.writeHead(404).end();
  }
  console.log(`start ${name}`);
  response.writeHead(200, { 'content-length': size });
  const [kind, target, percent] = fault();
  if (!target || !name.endsWith(target)) {
    response.on('finish', () => console.log(`done ${name}`));
    return createReadStream(file).pipe(response);
  }
  let left = Math.floor(size * percent / 100);
  createReadStream(file, { end: Math.max(left - 1, 0) }).pipe(new Transform({
    transform(block, _, next) { left -= block.length; next(null, block); },
    // The rest never comes. The connection stays open, or it ends.
    flush() {
      console.log(`${kind} ${name}`);
      if (kind === 'cut') setTimeout(() => response.destroy(), 200);
    },
  })).pipe(response, { end: false });
}).listen(Number(port), '127.0.0.1');
