import dgram from 'node:dgram';
import { readFileSync, readlinkSync, readdirSync } from 'node:fs';

const REBIND_NAME = 'rebind.ssrf.test';
const SAFE_ADDRESS = '192.0.2.1';
const BLOCKED_ADDRESS = '127.0.0.1';

function question(msg) {
  let offset = 12;
  const labels = [];
  while (offset < msg.length && msg[offset] !== 0) {
    const length = msg[offset];
    if ((length & 0xc0) !== 0) {
      return null;
    }
    offset += 1;
    labels.push(msg.subarray(offset, offset + length).toString('utf8'));
    offset += length;
  }
  if (offset >= msg.length) {
    return null;
  }
  offset += 1;
  if (offset + 4 > msg.length) {
    return null;
  }
  return {
    name: labels.join('.').toLowerCase().replace(/\.$/, ''),
    type: msg.readUInt16BE(offset),
    end: offset + 4,
  };
}

function emptyResponse(query, end) {
  const response = Buffer.alloc(end);
  query.copy(response, 0, 0, end);
  response.writeUInt16BE(0x8180, 2);
  response.writeUInt16BE(1, 4);
  response.writeUInt16BE(0, 6);
  response.writeUInt16BE(0, 8);
  response.writeUInt16BE(0, 10);
  return response;
}

function answerA(query, end, address) {
  const response = Buffer.alloc(end + 16);
  query.copy(response, 0, 0, end);
  response.writeUInt16BE(0x8180, 2);
  response.writeUInt16BE(1, 4);
  response.writeUInt16BE(1, 6);
  response.writeUInt16BE(0, 8);
  response.writeUInt16BE(0, 10);
  let offset = end;
  response.writeUInt16BE(0xc00c, offset);
  offset += 2;
  response.writeUInt16BE(1, offset);
  offset += 2;
  response.writeUInt16BE(1, offset);
  offset += 2;
  response.writeUInt32BE(0, offset);
  offset += 4;
  response.writeUInt16BE(4, offset);
  offset += 2;
  for (const part of address.split('.')) {
    response.writeUInt8(Number(part), offset);
    offset += 1;
  }
  return response.subarray(0, offset);
}

function commForUdpPort(port) {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  let inode = null;
  for (const file of ['/proc/net/udp', '/proc/net/udp6']) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 10) {
        continue;
      }
      if (parts[1].endsWith(':' + hex)) {
        inode = parts[9];
        break;
      }
    }
    if (inode) {
      break;
    }
  }
  if (!inode) {
    return '';
  }
  let pids = [];
  try {
    pids = readdirSync('/proc');
  } catch {
    return '';
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) {
      continue;
    }
    let fds = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let link = '';
      try {
        link = readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      if (link === `socket:[${inode}]`) {
        try {
          return readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
        } catch {
          return '';
        }
      }
    }
  }
  return '';
}

const socket = dgram.createSocket('udp4');
socket.on('message', (msg, rinfo) => {
  const parsed = question(msg);
  if (!parsed) {
    return;
  }
  let response;
  if (parsed.name === REBIND_NAME && parsed.type === 1) {
    const comm = commForUdpPort(rinfo.port);
    const address = comm === 'node' ? SAFE_ADDRESS : BLOCKED_ADDRESS;
    response = answerA(msg, parsed.end, address);
  } else {
    response = emptyResponse(msg, parsed.end);
  }
  socket.send(response, rinfo.port, rinfo.address);
});
socket.bind(53, '127.0.0.1', () => {
  process.stdout.write(`ready ${process.pid}\n`);
});
process.stdin.resume();
process.stdin.on('end', () => {
  socket.close();
  process.exit(0);
});
