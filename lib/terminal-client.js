import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { open, mkdir, link, unlink, statfs } from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { base64UrlToKey, encryptChunk, decryptChunk } from './crypto-utils.js';
import { CHUNK, MAX_FILE, RESUME_MS } from '../public/transfer-limits.js';

const PAUSE_AT = 2 * 1024 * 1024;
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
  constructor({ url, key, directory = process.cwd(), receiveFiles = true, resumeWindow = RESUME_MS }) {
    super();
    this.key = key;
    this.receiveFiles = receiveFiles;
    this.directory = path.resolve(directory);
    this.incoming = new Map();
    this.receipts = new Map();
    this.sources = new Map();
    this.resumeWindow = resumeWindow;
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
      clearInterval(this.timer);
      this.enqueue(async () => {
        this.peers = 0;
        this.devices = 0;
        this.emit('status', `Disconnected (${code} ${reason}); restart or rejoin to reconnect`);
        await this.discardAll();
      });
    });
    this.ws.on('message', (data, binary) => {
      if (binary && !receiveFiles && data.length > 2048) return;
      if (this.queuedBytes + data.length > 8 * 1024 * 1024) { this.ws.close(4003, 'Receiver overloaded'); return; }
      this.queuedBytes += data.length;
      if (this.queuedBytes >= PAUSE_AT) this.ws.pause();
      this.enqueue(async () => {
        try {
          if (!this.closed) await this.receive(data, binary);
        } finally {
          this.queuedBytes -= data.length;
          if (this.ws.isPaused && this.queuedBytes < PAUSE_AT / 2) this.ws.resume();
        }
      });
    });
    this.timer = setInterval(() => this.enqueue(async () => {
      for (const [id, receipt] of this.receipts) if (Date.now() - receipt.updated > this.resumeWindow) this.receipts.delete(id);
      for (const [id, source] of this.sources) if (Date.now() - source.updated > this.resumeWindow) this.sources.delete(id);
      for (const [id, state] of this.incoming) if (Date.now() - state.updated > this.resumeWindow) {
        await this.discard(id);
        this.emit('status', `Transfer timed out: ${state.name}`);
      }
    }), Math.min(10000, this.resumeWindow));
    this.timer.unref();
  }
  enqueue(task) {
    this.queue = this.queue.then(task).catch(err => this.emit('status', `Receive failed: ${err.message}`));
  }
  async discard(id) {
    const state = this.incoming.get(id);
    if (!state) return;
    this.incoming.delete(id);
    try { await state.file.close(); } finally { await unlink(state.temporary); }
  }
  async discardAll() {
    await Promise.all(Array.from(this.incoming.keys(), id => this.discard(id)));
  }
  async receive(data, binary) {
    if (!binary) {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'peer_count') {
        if (msg.count < 2 && (this.incoming.size || this.sources.size)) this.emit('status', 'Waiting for the other device');
        const devices = msg.deviceCount ?? msg.count;
        const changed = this.devices !== devices;
        this.peers = msg.count;
        this.devices = devices;
        this.emit('presence', this.peers);
        if (changed) this.emit('status', `${this.devices} device(s) in room (including this device)`);
      }
      return;
    }
    const plain = decryptChunk(data, this.key);
    if (plain[0] === 1) {
      if (!this.receiveFiles) return;
      if (plain.length < 21) throw new Error('Malformed chunk');
      const id = plain.subarray(1, 17).toString();
      const state = this.incoming.get(id);
      // A receiver can join mid-transfer or decline an offer for lack of space.
      if (!state) return;
      try {
        if (plain.readUInt32BE(17) !== state.next || state.next >= state.chunks || plain.length - 21 !== Math.min(CHUNK, state.size - state.bytes)) throw new Error('Invalid or out-of-order chunk');
        const bytes = plain.subarray(21);
        await state.file.writeFile(bytes);
        if (state.digest) {
          state.block.update(bytes);
          if ((state.next + 1) % 8 === 0 || state.next + 1 === state.chunks) {
            state.digest.update(state.block.digest());
            state.block = createHash('sha256');
          }
        }
      } catch (err) {
        await this.discard(id);
        throw err;
      }
      state.next++;
      state.bytes += plain.length - 21;
      state.updated = Date.now();
      this.emit('progress', { id, direction: 'receive', name: state.name, bytes: state.bytes, total: state.size });
      return;
    }
    if (plain[0] !== 0) throw new Error('Unknown packet');
    const msg = JSON.parse(plain.subarray(1).toString());
    const id = msg.transferId;
    if (msg.type === 'file_preparing') {
      if (this.receiveFiles && typeof msg.fileName === 'string' && msg.fileName.length <= 255) {
        // eslint-disable-next-line no-control-regex
        this.emit('status', 'Sender is checking ' + msg.fileName.replace(/[\x00-\x1f\x7f-\x9f]/g, '_'));
      }
      return;
    }
    if (msg.type === 'resume_upload') {
      const state = this.incoming.get(id);
      const receipt = this.receipts.get(id);
      if (receipt?.source === msg.source && Date.now() - receipt.updated <= this.resumeWindow) {
        this.control({ type: 'received', transferId: id, source: msg.source });
        return;
      }
      if (!state && this.peers > 2) return;
      const valid = state && state.source === msg.source && state.source && Date.now() - state.updated <= this.resumeWindow;
      this.control({ type: 'resume_offset', transferId: id, source: msg.source, offset: valid ? state.bytes : -1 });
      if (valid) this.emit('status', `Resuming from ${state.bytes} of ${state.size}`);
      return;
    }
    if (msg.type === 'cancel') {
      const source = this.sources.get(id);
      if (source && msg.source === source.token && this.peers <= 2) { source.cancelled = true; source.finish?.(new Error('Cancelled by receiver')); this.sources.delete(id); }
      if (msg.source && this.incoming.get(id)?.source === msg.source) await this.discard(id);
      return;
    }
    if (msg.type === 'restart_request') {
      this.emit('status', 'The receiver requested a restart. Choose Send a file and select the original file again.');
      return;
    }
    if (msg.type === 'resume_download') {
      const source = this.sources.get(id);
      if (!/^[a-f0-9]{16}$/.test(msg.stream) || !Number.isSafeInteger(msg.offset)) return;
      const reject = () => this.control({ type: 'resume_refused', transferId: id, stream: msg.stream });
      if (!source && this.peers > 2) return;
      if (!source || source.token !== msg.source || Date.now() - source.updated > this.resumeWindow ||
          msg.offset < 0 || msg.offset > source.sent || (msg.offset !== source.size && msg.offset % CHUNK)) { reject(); return; }
      const task = this.sendQueue.then(() => this.upload(source.filename, { source, id: msg.stream, offset: msg.offset }));
      this.sendQueue = task.then(() => source.finish?.(), err => {
        if (err.resumeSource) return;
        reject();
        source.finish?.(err);
      });
      return;
    }
    if (['resume_offset', 'resume_refused', 'resume_start', 'received'].includes(msg.type)) return;
    if (msg.type === 'file_offer') {
      if (!this.receiveFiles) return;
      if (this.receipts.has(id)) throw new Error('Transfer already completed');
      if (typeof msg.transferId !== 'string' || !/^[a-f0-9]{16}$/.test(msg.transferId) || typeof msg.fileName !== 'string' || !msg.fileName.length || msg.fileName.length > 255 || !Number.isSafeInteger(msg.fileSize) || msg.fileSize < 0 || msg.fileSize > MAX_FILE || msg.totalChunks !== Math.ceil(msg.fileSize / CHUNK) || this.incoming.has(msg.transferId) || this.incoming.size >= 4) throw new Error('Invalid offer or receive capacity exceeded');
      // Strip terminal control characters from untrusted names.
      // eslint-disable-next-line no-control-regex
      const name = msg.fileName.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '_');
      if (!name || name === '.' || name === '..') throw new Error('Invalid filename');
      const directory = this.directory;
      await mkdir(directory, { recursive: true });
      const space = await statfs(directory, { bigint: true });
      let required = BigInt(msg.fileSize);
      for (const state of this.incoming.values()) if (state.directory === directory) required += BigInt(state.size - state.bytes);
      if (required > space.bavail * space.bsize) throw new Error(`Insufficient disk space for ${name}`);
      const temporary = path.join(directory, `.termrent-${randomBytes(16).toString('hex')}.part`);
      const file = await open(temporary, 'wx', 0o600);
      this.incoming.set(msg.transferId, { source: msg.source, name, file, temporary, directory, size: msg.fileSize, chunks: msg.totalChunks, bytes: 0, next: 0, updated: Date.now() });
      if (/^[0-9a-f]{64}$/.test(msg.source)) {
        const state = this.incoming.get(id);
        state.digest = createHash('sha256');
        state.block = createHash('sha256');
      }
      this.emit('progress', { id: msg.transferId, direction: 'receive', name, bytes: 0, total: msg.fileSize });
      this.emit('status', `Incoming: ${name} (${msg.fileSize} bytes)`);
    } else if (msg.type === 'file_done') {
      const state = this.incoming.get(msg.transferId);
      if (!state) return;
      let saved;
      try {
        if (state.bytes !== state.size || state.next !== state.chunks) throw new Error('Incomplete file');
        if (state.digest && state.digest.digest('hex') !== state.source) throw new Error('File fingerprint changed');
        await state.file.close();
        for (let n = 0; n < 10000; n++) {
          saved = path.join(state.directory, n ? `${state.name}.${n}` : state.name);
          try { await link(state.temporary, saved); break; } catch (err) { if (err.code !== 'EEXIST' || n === 9999) throw err; }
        }
      } finally { await this.discard(msg.transferId); }
      this.emit('progress', { id: msg.transferId, direction: 'receive', name: state.name, bytes: state.size, total: state.size });
      if (state.source) {
        if (this.receipts.size >= 64) this.receipts.delete(this.receipts.keys().next().value);
        this.receipts.set(id, { source: state.source, updated: Date.now() });
        this.control({ type: 'received', transferId: id, source: state.source });
      }
      this.emit('saved', saved);
      this.emit('status', `Saved: ${saved}`);
    } else throw new Error('Unknown control message');
  }
  control(msg) {
    const packet = Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]);
    this.ws.send(encryptChunk(packet, this.key));
  }
  sendFile(filename) {
    const task = this.sendQueue.then(() => this.upload(filename));
    this.sendQueue = task.catch(() => {});
    return task.catch(err => {
      const source = err.resumeSource;
      if (!source) throw err;
      this.emit('status', 'Waiting for the other device');
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => source.finish(new Error('Resume window expired')), this.resumeWindow);
        source.finish = error => {
          clearTimeout(timer);
          delete source.finish;
          if (error) reject(error);
          else resolve();
        };
      });
    });
  }
  async upload(filename, replay) {
    const file = await open(filename, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('Select a regular file of at most 1 PiB');
      const name = path.basename(filename);
      if (name.length > 255) throw new Error('Filename too long');
      const id = replay?.id ?? randomBytes(8).toString('hex');
      const identity = [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join('/');
      if (replay && identity !== replay.source.identity) throw new Error('Source file changed');
      const source = replay?.source ?? { filename, identity, token: randomBytes(16).toString('hex'), size: stat.size, sent: 0, updated: Date.now(), id };
      if (!replay && this.sources.size >= 64) this.sources.delete(this.sources.keys().next().value);
      this.sources.set(source.id, source);
      const chunks = Math.ceil(stat.size / CHUNK);
      let offered = Boolean(replay);
      const send = async plain => {
        if (offered && !this.closed && this.ws.readyState === WebSocket.OPEN && this.peers < 2) {
          const error = new Error('Waiting for the other device');
          error.resumeSource = source;
          throw error;
        }
        if (source.cancelled) throw new Error('Cancelled by receiver');
        if (this.closed || this.ws.readyState !== WebSocket.OPEN || this.peers < 2) throw new Error('Connect another terminal session or browser tab before sending');
        await new Promise((resolve, reject) => this.ws.send(encryptChunk(plain, this.key), { binary: true }, err => err ? reject(err) : resolve()));
      };
      const control = msg => send(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]));
      this.emit('progress', { id, direction: 'send', name, bytes: 0, total: stat.size });
      if (replay) {
        await control({ type: 'resume_start', transferId: source.id, source: source.token, stream: id, offset: replay.offset });
        this.emit('status', `Resuming from ${replay.offset} of ${stat.size}`);
      } else await control({ type: 'file_offer', transferId: id, source: source.token, fileName: name, fileSize: stat.size, totalChunks: chunks });
      offered = true;
      for (let i = Math.ceil((replay?.offset ?? 0) / CHUNK); i < chunks; i++) {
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
        source.updated = Date.now();
        source.sent = Math.max(source.sent, i * CHUNK + count);
        this.emit('progress', { id, direction: 'send', name, bytes: Math.min((i + 1) * CHUNK, stat.size), total: stat.size });
      }
      if ((await file.stat()).ctimeMs !== stat.ctimeMs) throw new Error('File changed while sending');
      await control({ type: 'file_done', transferId: id });
      this.emit('status', `Sent to relay: ${name}`);
    } finally { await file.close(); }
  }
  async close() {
    this.closed = true;
    for (const source of this.sources.values()) source.finish?.(new Error('Terminal closed'));
    clearInterval(this.timer);
    this.ws.terminate();
    await this.queue;
    await this.discardAll();
  }
}
