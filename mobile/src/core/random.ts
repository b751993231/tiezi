// Randomness from the platform CSPRNG via expo-crypto. Core modules take a
// RandomSource so tests can inject fixed nonces.
import { getRandomBytes } from 'expo-crypto';
import type { RandomSource } from './e2e';

export const platformRandom: RandomSource = (length: number) => getRandomBytes(length);

export function randomBytes(length: number): Uint8Array {
  return getRandomBytes(length);
}
