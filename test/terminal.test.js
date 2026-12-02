import test from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, readdir, open, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../lib/server.js';
import { generateKey, keyToBase64Url, encryptChunk } from '../lib/crypto-utils.js';
import { TerminalClient, parseShareUrl } from '../lib/terminal-client.js';
import { supportsTerminal, startTerminalUI } from '../lib/terminal-ui.js';
import { terminal, until } from './ui-helpers.js';

test('native clients transfer multi-chunk and empty files without overwriting existing files', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-'));
  const server = await createServer({ host: '127.0.0.1' });
  const key = generateKey();
  const url = `ws://127.0.0.1:${server.address.port}/ws/native`;
  const a = new TerminalClient({ url, key, directory });
  const b = new TerminalClient({ url, key, directory });
  t.after(async () => { await a.close(); await b.close(); await server.close(); await rm(directory, { recursive: true }); });
  await Promise.all([once(a.ws, 'open'), once(b.ws, 'open')]);
  while (a.peers !== 2) await once(a, 'status');
  for (const bytes of [Buffer.alloc(600000, 123), Buffer.alloc(0)]) {
    const source = path.join(directory, 'example');
    await writeFile(source, bytes);
    const saved = once(b, 'saved');
    await a.sendFile(source);
    const [target] = await saved;
    assert.notEqual(target, source);
    assert.deepEqual(await readFile(target), bytes);
    assert.deepEqual(await readFile(source), bytes);
  }
  const malicious = Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ type: 'file_offer', transferId: 'a'.repeat(16), fileName: '../../escape', fileSize: 0, totalChunks: 0 }))]);
  await b.receive(encryptChunk(malicious, key), true);
  const saved = once(b, 'saved');
  await b.receive(encryptChunk(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify({ type: 'file_done', transferId: 'a'.repeat(16) }))]), key), true);
  assert.equal(path.dirname((await saved)[0]), directory);
  const tampered = encryptChunk(Buffer.from([0]), key); tampered[12] ^= 1;
  await assert.rejects(b.receive(tampered, true));
});

test('native clients stream beyond 64 MiB and preserve file contents', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-large-'));
  const server = await createServer({ host: '127.0.0.1' });
  const options = { url: `ws://127.0.0.1:${server.address.port}/ws/large`, key: generateKey(), directory };
  const a = new TerminalClient(options), b = new TerminalClient(options);
  t.after(async () => { await a.close(); await b.close(); await server.close(); await rm(directory, { recursive: true }); });
  await until(() => a.peers === 2);
  const source = path.join(directory, 'large.bin');
  const file = await open(source, 'wx');
  try {
    await file.write(Buffer.from('first'));
    await file.write(Buffer.from('last'), 0, 4, 64 * 1024 * 1024);
  } finally { await file.close(); }
  const saved = once(b, 'saved');
  await a.sendFile(source);
  const [target] = await saved;
  async function digest(filename) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(filename)) hash.update(chunk);
    return hash.digest('hex');
  }
  assert.equal(await digest(target), await digest(source));
  assert.deepEqual((await readdir(directory)).sort(), ['large.bin', 'large.bin.1']);
});

test('partial receives stay private and are removed on failure or shutdown', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-partial-'));
  const server = await createServer({ host: '127.0.0.1' });
  const key = generateKey();
  const client = new TerminalClient({ url: `ws://127.0.0.1:${server.address.port}/ws/partial`, key, directory });
  t.after(async () => { await client.close(); await server.close(); await rm(directory, { recursive: true }); });
  await until(() => client.peers === 1);
  const transferId = 'a'.repeat(16);
  const receive = msg => client.receive(encryptChunk(Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(msg))]), key), true);
  const offer = { type: 'file_offer', transferId, fileName: 'file.bin', fileSize: 12, totalChunks: 1 };
  await receive(offer);
  assert.match((await readdir(directory))[0], /^\.termrent-.*\.part$/);
  await assert.rejects(receive({ type: 'file_done', transferId }), /Incomplete file/);
  assert.deepEqual(await readdir(directory), []);
  await receive(offer);
  await client.close();
  assert.deepEqual(await readdir(directory), []);
});

test('shared URL validation keeps keys out of WebSocket URLs', () => {
  const key = generateKey();
  const parsed = parseShareUrl(`https://example.test/r/room#key=${keyToBase64Url(key)}`);
  assert.equal(parsed.url, 'wss://example.test/ws/room');
  assert.deepEqual(parsed.key, key);
  for (const url of ['file:///r/room', 'http://example.test/r/room', 'http://example.test/r/../bad#key=x']) assert.throws(() => parseShareUrl(url));
});

test('raw keyboard controls and disposal restore terminal state', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-keyboard-'));
  const filename = path.join(directory, 'example');
  await writeFile(filename, 'example');
  t.after(() => rm(directory, { recursive: true }));
  const ui = terminal();
  const { input, output } = ui;
  assert.equal(supportsTerminal({ isTTY: false }, output), false);
  const client = new EventEmitter(); client.directory = '/tmp'; client.peers = 2;
  let sent, stopped = false;
  client.sendFile = async value => { sent = value; };
  const dispose = startTerminalUI(client, { input, output, shutdown: () => { stopped = true; } });
  assert.equal(input.isRaw, true);
  input.emit('keypress', 's', { name: 's' });
  input.emit('keypress', filename, {});
  input.emit('keypress', '\r', { name: 'return' });
  await until(() => ui.screen().includes('Review file'));
  assert.equal(sent, undefined);
  input.emit('keypress', '\r', { name: 'return' });
  input.emit('keypress', '\r', { name: 'return' });
  input.emit('keypress', '\r', { name: 'return' });
  assert.equal(sent, filename);
  input.emit('keypress', '', { ctrl: true, name: 'c' });
  assert.equal(stopped, true);
  dispose(); dispose();
  assert.equal(input.isRaw, false);
  assert.equal(input.paused, true);
  assert.equal(input.listenerCount('keypress'), 0);
});

test('room presence counts devices separately from compatible session counts', async () => {
  const { RoomManager } = await import('../lib/server.js');
  const rooms = new RoomManager();
  const messages = [];
  const peer = deviceId => ({ deviceId, readyState: 1, bufferedAmount: 0,
    send(data, _options, callback) { messages.push(JSON.parse(data)); callback(); } });
  const terminal = peer('local'), browser = peer('local'), mobile = peer('192.168.1.20');
  rooms.join('room', terminal);
  rooms.join('room', browser);
  assert.deepEqual(messages.at(-1), { type: 'peer_count', count: 2, deviceCount: 1 });
  rooms.join('room', mobile);
  assert.deepEqual(messages.at(-1), { type: 'peer_count', count: 3, deviceCount: 2 });
  rooms.leave('room', browser);
  assert.deepEqual(messages.at(-1), { type: 'peer_count', count: 2, deviceCount: 2 });
});

test('guided UI sends through the live client and receives into the chosen folder', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-guided-'));
  const receiver = path.join(directory, 'downloads');
  await mkdir(receiver);
  const server = await createServer({ host: '127.0.0.1' });
  const key = generateKey();
  const url = `ws://127.0.0.1:${server.address.port}/ws/guided`;
  const a = new TerminalClient({ url, key, directory });
  const b = new TerminalClient({ url, key, directory });
  const ui = terminal();
  const dispose = startTerminalUI(a, { ...ui, cwd: directory, shutdown() {} });
  t.after(async () => { dispose(); await a.close(); await b.close(); await server.close(); await rm(directory, { recursive: true }); });
  await until(() => a.peers === 2);
  const payload = Buffer.alloc(600000, 73);
  const source = path.join(directory, 'source.bin');
  await writeFile(source, payload);
  ui.press('return'); ui.press('2'); ui.type(source); ui.press('return');
  await until(() => ui.screen().includes('Review file'));
  const savedByB = once(b, 'saved');
  ui.press('return'); ui.press('return'); ui.press('return');
  assert.deepEqual(await readFile((await savedByB)[0]), payload);
  await until(() => ui.screen().includes('File sent to relay'));
  ui.press('return'); ui.press('2'); ui.press('3'); ui.type(receiver); ui.press('return');
  await until(() => ui.screen().includes('Ready to receive'));
  const savedByA = once(a, 'saved');
  await b.sendFile(source);
  const [target] = await savedByA;
  assert.equal(path.dirname(target), receiver);
  assert.deepEqual(await readFile(target), payload);
  await until(() => ui.screen().includes('Saved:'));
});
