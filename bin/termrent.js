#!/usr/bin/env node

/**
 * termrent — CLI entry point
 *
 * Usage:
 *   termrent                     # random room, random port
 *   termrent --room myroom       # named room
 *   termrent --port 3000         # fixed port
 *   termrent --host 0.0.0.0      # bind address
 *   termrent --no-qr             # suppress QR code
 */

import os from 'node:os';
import { once } from 'node:events';
import { NearbyRooms } from '../lib/discovery.js';
import { parseArgs } from 'node:util';
import qrcode from 'qrcode-terminal';
import { Bonjour } from 'bonjour-service';

import { generateKey, keyToBase64Url, generateRoomId } from '../lib/crypto-utils.js';
import { createServer } from '../lib/server.js';
import { createQrPreview } from '../lib/qr-preview.js';
import { TerminalClient, parseShareUrl } from '../lib/terminal-client.js';
import { supportsTerminal, startTerminalUI } from '../lib/terminal-ui.js';

/* ── CLI arg parsing ────────────────────────────────────────────────────────── */

const { values: args } = parseArgs({
  options: {
    room:  { type: 'string',  short: 'r' },
    port:  { type: 'string',  short: 'p', default: '0' },
    host:  { type: 'string',  short: 'h', default: '0.0.0.0' },
    'no-qr': { type: 'boolean', default: false },
    join: { type: 'string', short: 'j' },
    send: { type: 'string' },
    web: { type: 'boolean', default: false },
    'output-dir': { type: 'string', default: process.cwd() },
    help:  { type: 'boolean',  default: false },
  },
  strict: true,
  allowPositionals: false,
});

if (args.help) {
  console.log(`
  termrent — encrypted file exchange

  Usage:
    termrent [options]

  Options:
    -r, --room <id>     Room ID (default: random 6-char)
    -p, --port <num>    Port to listen on (default: random)
    -h, --host <addr>   Bind address (default: 0.0.0.0)
    -j, --join <url>    Join a shared room from the terminal (quote the URL)
        --send <file>   With --join, send one file to connected peers and exit
        --output-dir <path>  Directory for received files (default: cwd)
        --web           Web-only relay mode; no terminal transfer session
        --no-qr         Suppress QR code output
        --help          Show this help
  `);
  process.exit(0);
}

/* ── Derive room + key ──────────────────────────────────────────────────────── */

const roomId = args.room || generateRoomId();
const aesKey = generateKey();                 // 32 bytes — never sent to server
const keyB64 = keyToBase64Url(aesKey);
const port = Number(args.port);
if (!/^[a-zA-Z0-9_-]{3,32}$/.test(roomId) || !/^\d+$/.test(args.port) || !Number.isInteger(port) || port < 0 || port > 65535 || !args.host) {
  console.error('Invalid room, port, or host. Use --help for usage.');
  process.exit(1);
}

/* ── Resolve local IP ───────────────────────────────────────────────────────── */

function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

/* ── ANSI helpers ───────────────────────────────────────────────────────────── */

const c = {
  reset:   '\x1b[0m',
  bold:    '\x1b[1m',
  dim:     '\x1b[2m',
  cyan:    '\x1b[36m',
  green:   '\x1b[32m',
  yellow:  '\x1b[33m',
  magenta: '\x1b[35m',
  white:   '\x1b[97m',
  bgGray:  '\x1b[48;5;236m',
  underline: '\x1b[4m',
};
if ('NO_COLOR' in process.env || process.env.TERM === 'dumb') {
  for (const name of Object.keys(c)) c[name] = '';
}

/* ── Boot ───────────────────────────────────────────────────────────────────── */

try {
  if (args.send !== undefined) {
    if (!args.send || !args.join || args.web) throw new Error('--send requires a file path and --join <shared-link> in terminal mode');
    const client = new TerminalClient({ ...parseShareUrl(args.join), receiveFiles: false });
    try {
      const peers = await new Promise((resolve, reject) => {
        client.once('presence', resolve);
        client.ws.once('error', reject);
        client.ws.once('close', (code, reason) => reject(new Error(`Room closed (${code} ${reason})`)));
        const timer = setTimeout(() => reject(new Error('Timed out waiting for room presence')), 15000);
        client.once('presence', () => clearTimeout(timer));
        client.ws.once('close', () => clearTimeout(timer));
      });
      if (peers < 2) throw new Error('Open the shared link on a receiving device before sending');
      await client.sendFile(args.send);
      const closed = once(client.ws, 'close');
      client.ws.close(1000);
      const [code] = await closed;
      if (code !== 1000) throw new Error(`Connection interrupted (${code}). Check the receiver before retrying.`);
      console.log('Sent to relay. Check the receiving device for the saved file.');
    } finally { await client.close(); }
    process.exit(0);
  }
  const interactive = !args.web && supportsTerminal();
  if (args.join && !interactive) throw new Error('--join requires an interactive terminal (stdin/stdout TTY)');
  const joined = args.join ? parseShareUrl(args.join) : null;
  const { close, address } = joined ? { close: async () => {}, address: { port: 0 } } : await createServer({
    port,
    host: args.host,
  });

  const advertisedHost = ['0.0.0.0', '::'].includes(args.host) ? getLocalIP() : args.host;
  const localIP = advertisedHost.includes(':') ? `[${advertisedHost}]` : advertisedHost;
  const actualPort = address.port;
  const shareUrl   = args.join || `http://${localIP}:${actualPort}/r/${roomId}#key=${keyB64}`;

  // ── Pretty terminal UI ─────────────────────────────────────────────────

  if (!interactive) {
    const line = '─'.repeat(60);

    console.log();
    console.log(`  ${c.cyan}${c.bold}⚡ termrent${c.reset}  ${c.dim}encrypted file exchange${c.reset}`);
    console.log(`  ${c.dim}${line}${c.reset}`);
    console.log();
    console.log(`  ${c.dim}Room    ${c.reset} ${c.bold}${c.white}${joined?.room || roomId}${c.reset}`);
    console.log(`  ${c.dim}Server  ${c.reset} ${c.green}${new URL(shareUrl).origin}${c.reset}`);
    console.log(`  ${c.dim}Sessions${c.reset} Terminal sessions and browser tabs can share this room.`);
    console.log();
    console.log(`  ${c.yellow}${c.bold}Share this link${c.reset} ${c.dim}(key is in the fragment — never sent to server)${c.reset}`);
    console.log();
    console.log(`  ${c.underline}${c.cyan}${shareUrl}${c.reset}`);
    console.log();

    // ── QR Code ──────────────────────────────────────────────────────────────

    if (!args['no-qr']) {
      qrcode.generate(shareUrl, { small: true }, (qr) => {
        const indented = qr
          .split('\n')
          .map((l) => `    ${l}`)
          .join('\n');
        console.log(indented);
        console.log();
        console.log(`  ${c.dim}Scan the QR code or open the link on any device on this network.${c.reset}`);
        console.log(`  ${c.dim}Press Ctrl+C to stop.${c.reset}`);
        console.log();
      });
    }
  }

  // ── mDNS advertisement ──────────────────────────────────────────────────

  let bonjourInstance;
  let client;
  try {
    if (!joined) bonjourInstance = new Bonjour({}, err => {
      const message = `Discovery unavailable: ${err.message}. Use a shared link instead.`;
      if (interactive) client?.emit('status', message);
      else console.error(`mDNS unavailable: ${err.message}`);
    });
    bonjourInstance?.publish({
      name: `termrent-${roomId}`,
      type: 'http',
      port: actualPort,
      txt: { room: roomId, app: 'termrent' },
    });
  } catch {
    // mDNS is best-effort; don't crash if unavailable
  }

  // ── Graceful shutdown ──────────────────────────────────────────────────

  let stopping = false;
  let restoreTerminal = () => {};
  let discovery;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    restoreTerminal();
    discovery?.close();
    console.log(`\n  ${c.dim}Shutting down…${c.reset}\n`);
    if (bonjourInstance) bonjourInstance.destroy();
    Promise.resolve(client?.close()).then(close).then(() => process.exit(process.exitCode || 0), () => process.exit(1));
    // Force exit after 3s if connections linger
    setTimeout(() => process.exit(process.exitCode || 0), 3000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
  process.on('exit', () => restoreTerminal());
  if (interactive) {
    const connection = joined || parseShareUrl(shareUrl);
    if (!joined) connection.url = `ws://127.0.0.1:${actualPort}/ws/${roomId}`;
    // Use the bound address when loopback is not part of the listening interface.
    if (!joined && !['0.0.0.0', '::'].includes(args.host)) connection.url = `ws://${localIP}:${actualPort}/ws/${roomId}`;
    client = new TerminalClient({ ...connection, directory: args['output-dir'] });
    discovery = new NearbyRooms();
    const joinRoom = async url => {
      const connection = parseShareUrl(url);
      const next = new TerminalClient({ ...connection, directory: client.directory });
      try {
        await once(next.ws, 'open');
        if (stopping) throw new Error('Shutting down');
        await client.close();
        client = next;
        return next;
      } catch (err) { await next.close(); throw err; }
    };
    const qrPreview = createQrPreview();
    const disposeUI = startTerminalUI(client, { shutdown, discovery, join: joinRoom, shareUrl, noQr: args['no-qr'], qrPreview });
    restoreTerminal = () => { disposeUI(); qrPreview.dispose(); };
    discovery.start();
    process.on('uncaughtException', err => { console.error(err.message); process.exitCode = 1; restoreTerminal(); shutdown(); });
    process.on('unhandledRejection', err => { console.error(String(err)); restoreTerminal(); shutdown(); });
  } else {
    console.log('  Web relay mode (non-interactive terminal or --web). Open the shared link. Ctrl+C to stop.');
  }
} catch (err) {
  console.error(`\n  ${c.bold}Error:${c.reset} ${err.message}\n`);
  process.exit(1);
}
