import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../lib/server.js';
import { generateKey, keyToBase64Url } from '../lib/crypto-utils.js';
import { TerminalClient, parseShareUrl } from '../lib/terminal-client.js';

const run = promisify(execFile);

test('one-shot CLI requires a receiver, sends exact bytes and exits without a TTY', { timeout: 20000 }, async t => {
  const server = await createServer({ host: '127.0.0.1' });
  t.after(() => server.close());
  const directory = await mkdtemp(path.join(os.tmpdir(), 'termrent-script-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = `http://127.0.0.1:${server.address.port}/r/script#key=${keyToBase64Url(generateKey())}`;
  const file = path.join(directory, 'two words.bin');
  const contents = Buffer.alloc(300000, 42);
  await writeFile(file, contents);
  const send = () => run(process.execPath, ['bin/termrent.js', '--join', url, '--send', file]);
  await assert.rejects(send(), error => error.code === 1 && error.stderr.includes('receiving device'));
  const receiver = new TerminalClient({ ...parseShareUrl(url), directory });
  t.after(() => receiver.close());
  await once(receiver.ws, 'open');
  const [result, [destination]] = await Promise.all([send(), once(receiver, 'saved')]);
  assert.match(result.stdout, /Sent to relay/);
  assert.deepEqual(await readFile(destination), contents);
});
