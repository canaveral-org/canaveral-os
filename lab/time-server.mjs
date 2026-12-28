// Answers time requests (SNTP) with the clock of this computer, so that a trial
// needs no time server on the internet.
// Usage: node time-server.mjs [PORT]
import { createSocket } from 'node:dgram';

const secondsFrom1900 = 2_208_988_800;
const timestamp = () => {
  const now = Date.now();
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(Math.floor(now / 1000) + secondsFrom1900, 0);
  bytes.writeUInt32BE(Math.floor((now % 1000) / 1000 * 2 ** 32), 4);
  return bytes;
};

const server = createSocket('udp4');
server.on('message', (request, from) => {
  if (request.length < 48) return;
  const reply = Buffer.alloc(48);
  reply[0] = 4 << 3 | 4; // version 4, server
  reply[1] = 1; // has its own clock
  reply[3] = 0xec; // about a microsecond
  reply.write('LOCL', 12, 'latin1');
  timestamp().copy(reply, 16);
  request.copy(reply, 24, 40, 48); // shows which request this answers
  timestamp().copy(reply, 32);
  timestamp().copy(reply, 40);
  server.send(reply, from.port, from.address);
});
server.bind(Number(process.argv[2] ?? 123), '127.0.0.1');
