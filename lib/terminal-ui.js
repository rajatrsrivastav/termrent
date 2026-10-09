import { emitKeypressEvents } from 'node:readline';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function supportsTerminal(input = process.stdin, output = process.stdout) {
  return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === 'function' && process.env.TERM !== 'dumb');
}
// eslint-disable-next-line no-control-regex
const clean = value => String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
export function startTerminalUI(client, { input = process.stdin, output = process.stdout, shutdown, discovery, join, shareUrl = '', cwd = process.cwd() }) {
  const wasRaw = Boolean(input.isRaw);
  const wasPaused = input.isPaused();
  let text = '', mode = 'home', disposed = false, busy = false;
  let directory = cwd, entries = [], selected = 0, chosenRoom;
  let generation = 0;
  const logs = [], transfers = new Map();
  const render = () => {
    if (disposed) return;
    const width = Math.max(20, (output.columns || 80) - 1);
    const height = Math.max(8, output.rows || 24);
    const lines = [ 'termrent — encrypted file exchange', `${client.devices || 0} device(s) | Receive: ${client.directory}`, '[f] Browse files  [s] File path  [d] Nearby rooms  [j] Join link', '[p] Devices  [l] Pairing link  [?] Help  [q] Quit', '' ];
    for (const item of [...transfers.values()].slice(-3)) {
      const pct = item.total ? Math.floor(item.bytes / item.total * 100) : 100;
      const filled = Math.floor(pct / 10);
      lines.push(`${item.direction === 'send' ? '↑' : '↓'} ${item.name} [${'#'.repeat(filled)}${'-'.repeat(10 - filled)}] ${pct}% ${item.bytes}/${item.total} B`);
    }
    if (mode === 'files' || mode === 'nearby') {
      lines.push(mode === 'files' ? `Select file: ${directory}` : 'Nearby rooms (mDNS) — Enter to pair; r to refresh');
      const list = mode === 'files' ? entries : discovery?.list || [];
      selected = Math.max(0, Math.min(selected, list.length - 1));
      const visible = Math.max(1, height - lines.length - 5);
      const start = Math.max(0, selected - visible + 1);
      for (let i = start; i < Math.min(list.length, start + visible); i++) {
        const item = list[i];
        lines.push(`${i === selected ? '>' : ' '} ${mode === 'files' ? `${item.directory ? '[dir] ' : ''}${item.name}` : `${item.name} — room ${item.room} (${item.url})`}`);
      }
      if (!list.length) lines.push(mode === 'files' ? 'No regular files or directories.' : 'Searching… Shared links also work if discovery is unavailable.');
      lines.push('↑/↓: select  Enter: open/send/pair  Esc: cancel');
    } else if (['path', 'link', 'key'].includes(mode)) {
      lines.push(mode === 'key' ? `Pair with room ${chosenRoom.room}. Key from its shared link:` : mode === 'link' ? 'Paste the full shared room link:' : 'File path (Enter to send; Esc to cancel):');
      lines.push(mode === 'key' ? '*'.repeat(text.length) : mode === 'link' ? '[link hidden]' : text);
    } else if (mode === 'pairing') {
      lines.push('Shared link (contains the secret key):', ...shareUrl.match(/.{1,60}/g) || ['Unavailable'], 'Esc: return');
    }
    lines.push('', ...logs.slice(-Math.max(1, height - lines.length - 2)));
    output.write('\x1b[H\x1b[2J' + lines.slice(0, height - 1).map(line => clean(line).slice(0, width)).join('\n'));
  };
  const status = message => { if (disposed) return; logs.push(clean(message)); if (logs.length > 20) logs.shift(); render(); };
  const progress = item => { transfers.set(item.id, item); if (transfers.size > 8) transfers.delete(transfers.keys().next().value); render(); };
  const send = filename => { mode = 'home'; client.sendFile(filename).catch(err => status(`Send failed: ${err.message}`)); render(); };
  const loadFiles = async target => {
    const request = ++generation;
    busy = true;
    try {
      const items = await readdir(target, { withFileTypes: true });
      if (disposed || request !== generation || mode !== 'files') return;
      directory = target;
      entries = [{ name: '..', directory: true, path: path.dirname(target) }, ...items.filter(item => item.isDirectory() || item.isFile()).map(item => ({ name: item.name, directory: item.isDirectory(), path: path.join(target, item.name) })).sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))];
      selected = 0;
    } catch (err) { status(`Cannot browse directory: ${err.message}`); }
    finally { if (request === generation) { busy = false; render(); } }
  };
  const connect = async url => {
    if (!join) { status('Joining unavailable; restart with --join.'); return; }
    busy = true;
    try {
      const next = await join(url);
      if (disposed) { await next.close(); return; }
      client.removeListener('status', status); client.removeListener('progress', progress);
      client = next; shareUrl = url; transfers.clear();
      client.on('status', status); client.on('progress', progress);
      mode = 'home'; status('Joined room. Waiting for other connections.');
    } catch (err) { status(`Could not join: ${err.message}`); }
    finally { busy = false; render(); }
  };
  const keypress = (character, key = {}) => {
    if ((key.ctrl && key.name === 'c') || (key.ctrl && key.name === 'd')) { shutdown(); return; }
    if (key.name === 'escape') { mode = 'home'; text = ''; generation++; busy = false; render(); return; }
    if (busy) return;
    if (['path', 'link', 'key'].includes(mode)) {
      if (key.name === 'return') {
        const value = text.trim().replace(/^(['"])(.*)\1$/, '$2');
        const previous = mode; text = '';
        if (value) {
          if (previous === 'path') send(value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
          else void connect(previous === 'key' ? `${chosenRoom.url}#key=${value}` : value);
        }
      } else if (key.name === 'backspace') text = Array.from(text).slice(0, -1).join('');
      else if (key.ctrl && key.name === 'u') text = '';
      else if (character && !key.ctrl && !key.meta) text += clean(character);
    } else if (mode === 'files' || mode === 'nearby') {
      const list = mode === 'files' ? entries : discovery?.list || [];
      if (key.name === 'up') selected = Math.max(0, selected - 1);
      else if (key.name === 'down') selected = Math.min(list.length - 1, selected + 1);
      else if (key.name === 'return' && list[selected]) {
        const item = list[selected];
        if (mode === 'files') { if (item.directory) void loadFiles(item.path); else send(item.path); }
        else { chosenRoom = item; text = ''; mode = 'key'; }
      } else if (key.name === 'r' && mode === 'nearby') discovery?.refresh();
    } else if (mode === 'home') {
      if (key.name === 'q') shutdown();
      else if (key.name === 's') { mode = 'path'; text = ''; }
      else if (key.name === 'f') { mode = 'files'; void loadFiles(directory); }
      else if (key.name === 'd') { mode = 'nearby'; selected = 0; discovery?.refresh(); }
      else if (key.name === 'j') { mode = 'link'; text = ''; }
      else if (key.name === 'l') mode = 'pairing';
      else if (key.name === 'p') status(`${client.devices} device(s) in room (including this device)`);
      else if (character === '?') status('f: browse, s: path, d: discovery, j: join, l: pairing link, p: devices. Enter: select, Esc: cancel, Ctrl+U: clear. q/Ctrl+C/Ctrl+D: quit. Incoming files save automatically.');
    }
    render();
  };
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  input.on('keypress', keypress);
  client.on('status', status); client.on('progress', progress);
  discovery?.on('change', render); discovery?.on('status', status);
  output.on?.('resize', render);
  output.write('\x1b[?1049h\x1b[?25l');
  render();
  return () => {
    if (disposed) return;
    disposed = true; generation++;
    input.removeListener('keypress', keypress);
    client.removeListener('status', status); client.removeListener('progress', progress);
    discovery?.removeListener('change', render); discovery?.removeListener('status', status);
    output.removeListener?.('resize', render);
    input.setRawMode(wasRaw);
    if (wasPaused) input.pause();
    output.write('\x1b[0m\x1b[?25h\x1b[?1049l');
  };
}
