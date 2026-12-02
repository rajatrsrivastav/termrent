import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, truncate, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-terminal';
import { startTerminalUI } from '../lib/terminal-ui.js';
import { terminal, until } from './ui-helpers.js';

function start(t, options = {}, dimensions) {
  const ui = terminal(dimensions);
  const dispose = startTerminalUI(ui.client, { ...ui, shutdown() {}, ...options });
  t.after(dispose);
  return { ...ui, dispose };
}

async function files(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-ui-'));
  t.after(() => rm(directory, { recursive: true }));
  await writeFile(path.join(directory, 'example.txt'), 'hello');
  await mkdir(path.join(directory, 'downloads'));
  return directory;
}

test('welcome navigation, contextual help and repeated presence update only changed rows', t => {
  const ui = start(t);
  assert.match(ui.screen(), /Send files securely between your devices/);
  assert.match(ui.screen(), /Waiting - only this computer/);
  for (const label of ['Send a file', 'Receive files', 'Connect a phone', 'Nearby devices', 'Settings']) assert.ok(ui.screen().includes(label));
  assert.ok(!ui.screen().includes('[f]'));
  const writes = ui.writes.length;
  ui.client.emit('status', 'Connected');
  ui.client.emit('status', '1 device(s) in room (including this device)');
  ui.client.emit('status', 'Connected');
  assert.equal(ui.writes.length, writes);
  ui.press('down'); ui.press('return');
  assert.match(ui.screen(), /Receive folder/);
  ui.type('?'); assert.match(ui.screen(), /Help - Receive files/);
  ui.press('escape'); assert.match(ui.screen(), /Receive folder/);
  ui.press('escape'); assert.match(ui.screen(), /> 2\. Receive files/);
  ui.client.peers = 2; ui.client.devices = 1;
  ui.client.emit('status', '1 device(s) in room (including this device)');
  assert.match(ui.screen(), /possibly on this computer/);
  assert.equal(ui.writes.filter(value => value.includes('\x1b[2J')).length, 1);
  assert.equal(ui.writes.filter(value => value.includes('\x1b[?1049h')).length, 1);
  ui.output.rows = 12; ui.output.emit('resize');
  ui.press('down'); ui.press('down'); ui.press('down');
  assert.match(ui.screen(), /> 5\. Settings/);
  assert.match(ui.screen().split('\n').at(-1), /help.*quit/);
});

test('file workflow reviews metadata, guards the destination and requires confirmation', async t => {
  const directory = await files(t);
  const ui = start(t, { cwd: directory });
  let sent;
  ui.client.sendFile = async value => { sent = value; };
  ui.press('return'); assert.match(ui.screen(), /Browse files/);
  ui.press('2'); ui.type('example.txt'); ui.press('return');
  await until(() => ui.screen().includes('Review file'));
  assert.match(ui.screen(), /File: example.txt/); assert.match(ui.screen(), /Size: 5 B/);
  assert.equal(sent, undefined);
  ui.press('return'); ui.press('return');
  assert.match(ui.screen(), /No other session is connected/);
  assert.equal(sent, undefined);
  ui.press('down'); ui.press('return'); assert.match(ui.screen(), /Connect a phone/);
  ui.client.devices = 2; ui.client.peers = 2; ui.client.emit('status', '2 device(s) in room (including this device)');
  ui.press('return'); assert.match(ui.screen(), /Review file/);
  ui.press('return'); ui.press('return'); assert.match(ui.screen(), /All connected sessions/);
  ui.press('escape'); assert.match(ui.screen(), /Choose a destination/);
  assert.equal(sent, undefined);
  ui.press('return'); ui.press('return');
  assert.equal(sent, path.join(directory, 'example.txt'));
  await until(() => ui.screen().includes('File sent to relay'));
  assert.match(ui.screen(), /Check the receiving device/);
});

test('file review accepts large files and displays GiB', async t => {
  const directory = await files(t);
  const filename = path.join(directory, 'example.txt');
  await truncate(filename, 1024 ** 3);
  const ui = start(t, { cwd: directory });
  ui.press('s'); ui.type(filename); ui.press('return');
  await until(() => ui.screen().includes('Review file'));
  assert.match(ui.screen(), /Size: 1\.0 GiB/);
});

test('receive folder selection validates folders and waits for active incoming transfers', async t => {
  const directory = await files(t);
  const ui = start(t, { cwd: directory });
  const target = path.join(directory, 'downloads');
  ui.press('2'); ui.press('3'); ui.type('example.txt'); ui.press('return');
  await until(() => ui.screen().includes('Cannot use folder'));
  assert.equal(ui.client.directory, '/tmp');
  ui.type('downloads'); ui.press('return');
  await until(() => ui.screen().includes('Ready to receive'));
  assert.equal(ui.client.directory, target);
  assert.match(ui.screen(), /Existing files are kept/);
  ui.client.incoming.set('active', {});
  ui.press('c'); ui.type(directory); ui.press('return');
  await until(() => ui.screen().includes('Wait for incoming files'));
  assert.equal(ui.client.directory, target);
  ui.client.incoming.clear(); ui.type(directory); ui.press('return');
  await until(() => ui.client.directory === directory);
  ui.press('escape'); ui.press('escape'); ui.press('escape');
  // Settings offers the same receive folder controls, without adding configuration files.
  while (!ui.screen().includes('What would you like')) ui.press('escape');
  ui.press('5'); assert.match(ui.screen(), /Folder changes apply to this session only/);
  ui.press('2'); await until(() => ui.screen().includes('Save files here'));
  ui.press('return'); await until(() => ui.screen().includes('Ready to receive'));
});

test('cancelled selection and invalid paths never send, and transfer failures remain actionable', async t => {
  const directory = await files(t);
  const ui = start(t, { cwd: directory });
  let calls = 0;
  ui.client.sendFile = async () => { calls++; throw new Error('socket closed'); };
  ui.press('s'); ui.type('missing'); ui.press('return');
  await until(() => ui.screen().includes('Cannot select file'));
  assert.equal(calls, 0);
  ui.type('example.txt'); ui.press('return'); ui.press('escape');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(!ui.screen().includes('Review file'));
  assert.equal(calls, 0);
  ui.press('s'); ui.type('example.txt'); ui.press('return');
  await until(() => ui.screen().includes('Review file'));
  ui.client.peers = 2;
  ui.press('return'); ui.press('return'); ui.press('return');
  await until(() => ui.screen().includes('Send failed'));
  assert.match(ui.screen(), /Reconnect or choose the file again/);
  assert.equal(calls, 1);
});

test('phone pairing fits a complete QR and footer into a 22-row terminal', t => {
  const shareUrl = `http://10.0.0.123:54321/r/mobile#key=${'A'.repeat(43)}`;
  let symbol;
  qrcode.generate(shareUrl, { small: true }, qr => { symbol = qr.trimEnd(); });
  const preview = t.mock.fn();
  const ui = start(t, { shareUrl, qrPreview: { open: preview } }, { columns: 80, rows: 22 });
  ui.press('3');
  assert.ok(ui.screen().includes(symbol));
  assert.equal(preview.mock.callCount(), 0);
  assert.match(ui.screen().split('\n').at(-1), /Esc: back/);
  ui.output.rows = 20;
  ui.output.emit('resize');
  assert.doesNotMatch(ui.screen(), /Resize for QR/);
  assert.match(ui.screen(), /QR preview opens in your browser/);
  ui.output.emit('resize');
  assert.equal(preview.mock.callCount(), 1);
  assert.equal(preview.mock.calls[0].arguments[0].join('\n'), symbol);
  assert.match(ui.screen(), /Shared link/);
  assert.ok(ui.screen().split('\n').map(line => line.trimEnd()).join('').includes(shareUrl));
});

test('QR failure and join failure keep the UI usable and redact secret keys', async t => {
  const secret = 'A'.repeat(43);
  const shareUrl = `http://192.168.1.5:3000/r/mobile#key=${secret}`;
  t.mock.method(qrcode, 'generate', () => { throw new Error(shareUrl); });
  const ui = start(t, { shareUrl, join: async () => { throw new Error(`Cannot join ${shareUrl}`); } });
  ui.press('3');
  assert.match(ui.screen(), /QR unavailable/);
  assert.match(ui.screen(), /Shared link \(keep private\)/);
  ui.press('escape'); ui.press('j'); ui.type(shareUrl);
  assert.ok(!ui.screen().includes(secret));
  ui.press('return'); await until(() => ui.screen().includes('Could not join'));
  assert.ok(!ui.screen().includes(secret));
  assert.match(ui.screen(), /Check the link and network/);
  ui.press('escape'); assert.match(ui.screen(), /What would you like/);
});

test('joining resumes the pending file workflow and disposal removes old and new listeners', async t => {
  const directory = await files(t);
  const next = new EventEmitter(); next.directory = directory; next.peers = 2; next.devices = 2;
  next.ws = new EventEmitter(); next.ws.readyState = 1; next.queue = Promise.resolve();
  const ui = start(t, { cwd: directory, join: async () => next });
  ui.client.ws = new EventEmitter();
  ui.press('s'); ui.type('example.txt'); ui.press('return');
  await until(() => ui.screen().includes('Review file'));
  ui.press('return'); ui.press('4'); ui.type('shared link'); ui.press('return');
  await until(() => ui.screen().includes('Room joined'));
  assert.match(ui.screen(), /File: example.txt/);
  assert.match(ui.screen(), /Choose a destination/);
  assert.equal(ui.client.listenerCount('status'), 0);
  assert.equal(next.listenerCount('status'), 1);
  next.emit('status', 'Disconnected (1006); restart or rejoin to reconnect');
  assert.match(ui.screen(), /Disconnected/);
  const writes = ui.writes.length;
  ui.dispose(); const disposedWrites = ui.writes.length;
  assert.equal(disposedWrites, writes + 1);
  next.emit('status', 'Connected'); ui.output.emit('resize');
  assert.equal(ui.writes.length, disposedWrites);
  assert.equal(next.listenerCount('status'), 0);
  assert.equal(next.ws.listenerCount('message'), 0);
  assert.equal(ui.input.isRaw, false);
  assert.equal(ui.input.paused, true);
});

test('peer counts refresh without a device status event and plain terminals use no colors', async t => {
  const ui = terminal();
  ui.client.ws = new EventEmitter(); ui.client.ws.readyState = 1; ui.client.queue = Promise.resolve();
  const dispose = startTerminalUI(ui.client, { ...ui, shutdown() {} }); t.after(dispose);
  ui.client.peers = 2;
  ui.client.ws.emit('message', Buffer.from('presence'), false);
  await until(() => ui.screen().includes('possibly on this computer'));
  // eslint-disable-next-line no-control-regex
  assert.ok(!ui.writes.some(value => /\x1b\[[\d;]*m/.test(value)));
  ui.client.ws.readyState = 3; ui.client.emit('status', 'Disconnected');
  assert.match(ui.screen(), /Disconnected/);
});

test('a keyboard-only receiver chooses Downloads, pairs and sees progress on a narrow screen', async t => {
  const home = await files(t);
  const target = path.join(home, 'Downloads');
  await mkdir(target, { recursive: true });
  const ui = start(t, { home, shareUrl: 'http://example.test/r/test', noQr: true }, { columns: 36, rows: 12 });
  ui.press('down'); ui.press('return');
  for (let i = 0; i < 8 && !ui.screen().match(/> \d\. Downloads/); i++) ui.press('down');
  assert.match(ui.screen(), /> \d\. Downloads/);
  ui.press('return');
  await until(() => ui.client.directory === target);
  ui.press('l');
  assert.match(ui.screen(), /Connect a phone/);
  ui.client.emit('progress', { id: '1', direction: 'receive', name: 'photo.jpg', bytes: 512, total: 1024 });
  assert.match(ui.screen(), /Receiving files/);
  assert.match(ui.screen(), /Save to:/);
  assert.match(ui.screen(), /50%/);
  assert.doesNotMatch(ui.screen(), /Browse folders/);
});
