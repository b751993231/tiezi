// Node-side RandomSource for tests (the app itself uses expo-crypto via
// src/core/random.ts, which Node cannot load).
import { randomFillSync } from 'node:crypto';

export function platformRandomNode(length: number): Uint8Array {
  return randomFillSync(new Uint8Array(length));
}
