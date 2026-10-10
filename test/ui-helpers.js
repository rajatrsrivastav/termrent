import { EventEmitter } from 'node:events';

// Interpret the small ANSI subset used by the UI so assertions cover the actual
// visible screen, including row updates, instead of only the last write chunk.
export function terminal({ columns = 100, rows = 40 } = {}) {
  const input = new EventEmitter();
  input.isTTY = true; input.isRaw = false; input.isPaused = () => true;
  input.setRawMode = value => { input.isRaw = value; };
  input.resume = () => {}; input.pause = () => { input.paused = true; };
  const output = new EventEmitter();
  output.columns = columns; output.rows = rows;
  let cells = [], row = 0, column = 0;
  const writes = [];
  output.write = value => {
    writes.push(value);
    // eslint-disable-next-line no-control-regex
    for (const token of value.match(/\x1b\[[0-9;?]*[A-Za-z]|[^\x1b]+/g) || []) {
      if (token.startsWith('\x1b')) {
        // eslint-disable-next-line no-control-regex
        const position = token.match(/^\x1b\[(\d*);?(\d*)H$/);
        if (position) { row = Number(position[1] || 1) - 1; column = Number(position[2] || 1) - 1; }
        else if (token === '\x1b[2J') cells = [];
        else if (token === '\x1b[2K') cells[row] = [];
      } else for (const character of token) {
        if (character === '\n') { row++; column = 0; }
        else { (cells[row] ||= [])[column++] = character; }
      }
    }
  };
  const client = new EventEmitter();
  client.directory = '/tmp'; client.devices = 1; client.peers = 1;
  client.incoming = new Map();
  client.sendFile = async () => {};
  const press = name => input.emit('keypress', name, { name });
  const type = value => input.emit('keypress', value, {});
  const screen = () => cells.map(line => (line || []).join('').trimEnd()).join('\n');
  return { input, output, client, press, type, screen, writes };
}

export async function until(predicate) {
  for (let n = 0; n < 100; n++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('UI did not reach the expected state');
}
