export const CHUNK = 256 * 1024;
// Chunk indexes are unsigned 32-bit integers. Index zero counts as a chunk.
export const MAX_FILE = CHUNK * 2 ** 32;
export const RESUME_MS = 60000;
