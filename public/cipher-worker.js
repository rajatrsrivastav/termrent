import { gcm } from '/vendor/aes.js';
import { sha256 } from '/hashes/sha2.js';
let key;
self.onmessage = ({ data }) => {
  if (data.key) { key = data.key; return; }
  try {
    const bytes = new Uint8Array(data.buffer);
    if (data.operation === 'hash') {
      const digest = sha256(bytes);
      self.postMessage(digest.buffer, [digest.buffer]);
      return;
    }
    if (data.operation === 'decrypt') {
      const plain = gcm(key, bytes.subarray(0, 12)).decrypt(bytes.subarray(12));
      self.postMessage(plain.buffer, [plain.buffer]);
      return;
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const output = new Uint8Array(12 + bytes.length + 16);
    output.set(iv);
    output.set(gcm(key, iv).encrypt(bytes), 12);
    self.postMessage(output.buffer, [output.buffer]);
  } catch (error) { self.postMessage({ error: error.message }); }
};
