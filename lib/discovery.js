import { EventEmitter } from 'node:events';
import { isIP } from 'node:net';
import { Bonjour } from 'bonjour-service';

// Discovery advertises only a room and endpoint. Encryption keys are never advertised.
export function discoveredRoom(service) {
  const room = service.txt?.room;
  const port = service.port;
  if (service.txt?.app !== 'termrent' || typeof room !== 'string' || !/^[a-zA-Z0-9_-]{3,32}$/.test(room) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const addresses = service.addresses ?? [];
  const host = addresses.find(address => isIP(address) === 4) ?? addresses.find(address => isIP(address) === 6 && !address.toLowerCase().startsWith('fe80:'));
  if (!host) return null;
  return { id: service.fqdn ?? `${host}:${port}/${room}`, room, name: String(service.name ?? room), url: `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}/r/${room}` };
}
export class NearbyRooms extends EventEmitter {
  constructor({ factory = handler => new Bonjour({}, handler) } = {}) {
    super();
    this.rooms = new Map();
    this.factory = factory;
  }
  start() {
    try {
      this.bonjour = this.factory(err => this.emit('status', `Discovery unavailable: ${err.message}. Use a shared link instead.`));
      this.browser = this.bonjour.find({ type: 'http' });
      this.browser.on('up', service => this.update(service));
      this.browser.on('txt-update', service => this.update(service));
      this.browser.on('srv-update', service => this.update(service));
      this.browser.on('down', service => { this.rooms.delete(service.fqdn); this.emit('change'); });
    } catch (err) { this.emit('status', `Discovery unavailable: ${err.message}. Use a shared link instead.`); }
  }
  update(service) {
    const room = discoveredRoom(service);
    if (!room) return;
    if (this.rooms.size >= 100 && !this.rooms.has(room.id)) return;
    this.rooms.set(room.id, room);
    this.emit('change');
  }
  refresh() { this.browser?.update(); }
  get list() { return [...this.rooms.values()].sort((a, b) => a.name.localeCompare(b.name)); }
  close() { this.browser?.stop(); this.bonjour?.destroy(); this.rooms.clear(); }
}
