import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { open, mkdir, link, unlink } from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { base64UrlToKey, encryptChunk, decryptChunk } from './crypto-utils.js';

const CHUNK = 256 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
export function parseShareUrl(value) {
  const url = new URL(value);
  const match = url.pathname.match(/^\/r\/([a-zA-Z0-9_-]{3,32})$/);
  if (!['http:', 'https:'].includes(url.protocol) || !match || url.username || url.password || url.search) throw new Error('Expected a shared http(s) room URL');
  const key = base64UrlToKey(url.hash.slice(5));
  if (!url.hash.startsWith('#key=')) throw new Error('Missing encryption key');
  url.hash = '';
  url.pathname = `/ws/${match[1]}`;
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return { url: url.href, key, room: match[1] };
}
export class TerminalClient extends EventEmitter {
  constructor({ url, key, directory = process.cwd() }) {
    super();
    this.key = key;
    this.directory = path.resolve(directory);
    this.incoming = new Map();
    this.peers = 0;
    this.devices = 0;
    this.queue = Promise.resolve();
    this.sendQueue = Promise.resolve();
    this.queuedBytes = 0;
    this.closed = false;
    this.ws = new WebSocket(url, { maxPayload: 4 * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: 10000 });
    this.ws.on('open', () => this.emit('status', 'Connected'));
    this.ws.on('error', err => this.emit('status', `Connection error: ${err.message}`));
    this.ws.on('close', (code, reason) => {
      this.peers = 0;
      this.devices = 0;
      this.incoming.clear();
      this.emit('status', `Disconnected (${code} ${reason}); restart or rejoin to reconnect`);
    });
    this.ws.on('message', (data, binary) => {
      if (this.queuedBytes + data.length > 8 * 1024 * 1024) { this.ws.close(4003, 'Receiver overloaded'); return; }
      this.queuedBytes += data.length;
      this.queue = this.queue.then(() => {
        if (!this.closed) return this.receive(data, binary);
      }).catch(err => {
        this.incoming.clear();
        this.emit('status', `Receive failed: ${err.message}`);
      }).finally(() => { this.queuedBytes -= data.length; });
    });
    this.timer = setInterval(() => {
      for (const [id, state] of this.incoming) if (Date.now() - state.updated > 60000) {
        this.incoming.delete(id);
        this.emit('status', `Transfer timed out: ${state.name}`);
      }
    }, 10000);
    this.timer.unref();
  }
  async receive(data, binary) {
    if (!binary) {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'peer_count') {
        if (msg.count < this.peers) this.incoming.clear();
        const devices = msg.deviceCount ?? msg.count;
        const changed = this.devices !== devices;
        this.peers = msg.count;
        this.devices = devices;
        if (changed) this.emit('status', `${this.devices} device(s) in room (including this device)`);
      }
      return;
    }
    const plain = decryptChunk(data, this.key);
    if (plain[0] === 1) {
      if (plain.length < 21) throw new Error('Malformed chunk');
      const state = this.incoming.get(plain.subarray(1, 17).toString());
      if (!state || plain.readUInt32BE(17) !== state.parts.length || state.parts.length >= state.chunks || plain.length - 21 !== Math.min(CHUNK, state.size - state.bytes)) throw new Error('Invalid or out-of-order chunk');
      state.parts.push(plain.subarray(21));
      state.bytes += plain.length - 21;
      state.updated = Date.now();
      this.emit('progress', { id: plain.subarray(1, 17).toString(), direction: 'receive', name: state.name, bytes: state.bytes, total: state.size });
      return;
    }
    if (plain[0] !== 0) throw new Error('Unknown packet');
    const msg = JSON.parse(plain.subarray(1).toString());
    if (msg.type === 'file_offer') {
      if (!/^[a-f0-9]{16}$/.test(msg.transferId) || typeof msg.fileName !== 'string' || !msg.fileName.length || msg.fileName.length > 255 || !Number.isSafeInteger(msg.fileSize) || msg.fileSize < 0 || msg.fileSize > MAX_FILE || msg.totalChunks !== Math.ceil(msg.fileSize / CHUNK) || this.incoming.has(msg.transferId) || this.incoming.size >= 4) throw new Error('Invalid offer or receive capacity exceeded');
      // Strip terminal control characters from untrusted names.
      // eslint-disable-next-line no-control-regex
      const name = msg.fileName.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '_');
      if (!name || name === '.' || name === '..') throw new Error('Invalid filename');
      this.incoming.set(msg.transferId, { name, size: msg.fileSize, chunks: msg.totalChunks, bytes: 0, parts: [], updated: Date.now() });
      this.emit('progress', { id: msg.transferId, direction: 'receive', name, bytes: 0, total: msg.fileSize });
      this.emit('status', `Incoming: ${name} (${msg.fileSize} bytes)`);
    } else if (msg.type === 'file_done') {
      const state = this.incoming.get(msg.transferId);
      if (!state) return;
      if (state.bytes !== state.size || state.parts.length !== state.chunks) throw new Error('Incomplete file');
      await mkdir(this.directory, { recursive: true });
      const temporary = path.join(this.directory, `.termrent-${randomBytes(16).toString('hex')}.part`);
      const file = await open(temporary, 'wx', 0o600);
      let saved;
      try {
        await file.writeFile(Buffer.concat(state.parts));
        await file.close();
        for (let n = 0; n < 10000; n++) {
          saved = path.join(this.directory, n ? `${state.name}.${n}` : state.name);
          try { await link(temporary, saved); break; } catch (err) { if (err.code !== 'EEXIST' || n === 9999) throw err; }
        }
      } finally { await file.close(); await unlink(temporary); }
      this.incoming.delete(msg.transferId);
      this.emit('progress', { id: msg.transferId, direction: 'receive', name: state.name, bytes: state.size, total: state.size });
      this.emit('saved', saved);
      this.emit('status', `Saved: ${saved}`);
    } else throw new Error('Unknown control message');
  }
  sendFile(filename) {
    const task = this.sendQueue.then(() => this.upload(filename));
    this.sendQueue = task.catch(() => {});
    return task;
  }
  async upload(filename) {
    const file = await open(filename, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('Select a regular file of at most 64 MiB');
      const name = path.basename(filename);
      if (name.length > 255) throw new Error('Filename too long');
      const id = randomBytes(8).toString('hex');
      const chunks = Math.ceil(stat.size / CHUNK);
      const send = async plain => {
        if (this.closed || this.ws.readyState !== WebSocket.OPEN || this.peers < 2) throw new Error('Connect another terminal session or browser tab before sending');
        await new Promise((resolve, reject) => this.ws.send(encryptChunk(plain, this.key), { binary: true }, err => err ? reject(err) : resolve()));
      };
      const control = msg => send(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]));
      this.emit('progress', { id, direction: 'send', name, bytes: 0, total: stat.size });
      await control({ type: 'file_offer', transferId: id, fileName: name, fileSize: stat.size, totalChunks: chunks });
      for (let i = 0; i < chunks; i++) {
        const count = Math.min(CHUNK, stat.size - i * CHUNK);
        const packet = Buffer.alloc(21 + count);
        packet[0] = 1; packet.write(id, 1); packet.writeUInt32BE(i, 17);
        let offset = 0;
        while (offset < count) {
          const { bytesRead } = await file.read(packet, 21 + offset, count - offset, i * CHUNK + offset);
          if (!bytesRead) throw new Error('File changed while sending');
          offset += bytesRead;
        }
        await send(packet);
        this.emit('progress', { id, direction: 'send', name, bytes: Math.min((i + 1) * CHUNK, stat.size), total: stat.size });
      }
      await control({ type: 'file_done', transferId: id });
      this.emit('status', `Sent to relay: ${name}`);
    } finally { await file.close(); }
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.ws.terminate();
    await this.queue;
    this.incoming.clear();
  }
}
